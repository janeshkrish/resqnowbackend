import { randomUUID } from "node:crypto";
import { io } from "socket.io-client";
import { LOST_MS } from "./meter.mjs";

// People who use the apps the way real ones do. The calls and the times between them are those of the
// website and the technician app (resqnowfrontend/src). Of 100 people:
//   79 customers     70 only have the app open (one small question a minute), 9 look around
//   20 technicians   on duty; the app sends their place every 5 seconds, or every 2.5 seconds while driving to a job
//   1 in the office  with the live screen open (8 at most)
// Each minute 3 of 100 book (at least 6 in all), and 10 of 100 open the app again, 1 in 20 of them with the password.
// A job takes about 40 seconds here instead of an hour, so there are more bookings than with real people.

export const TECHNICIAN_SHARE = 0.2;
const OFFICE_MAX = 8;
const BOOKINGS_PER_PERSON = 0.03;
const BOOKINGS_AT_LEAST = 6;
const REOPEN_PER_PERSON = 0.1;
const SIGN_IN_SHARE = 0.05;
const MINUTE = 60_000;

const between = (low, high) => low + Math.random() * (high - low);
const chance = (share) => Math.random() < share;

class Person {
  constructor(crowd, account, server) { Object.assign(this, { crowd, account, server, open: false, timers: new Set() }); }

  ask(method, route, options) { return this.crowd.meter.ask(this.server, method, route, { token: this.account.token, ...options }); }

  later(ms, run) {
    const timer = setTimeout(() => { this.timers.delete(timer); if (this.open) run(); }, ms);
    this.timers.add(timer);
  }

  pause(low, high = low) { return new Promise((resolve) => { this.later(between(low, high), resolve); }); }

  every(ms, run) {
    const again = () => { run(); this.later(ms, again); };
    this.later(Math.random() * ms, again);
  }

  connect(room) {
    const socket = io(this.server, { transports: ["websocket"], auth: { token: this.account.token }, forceNew: true, reconnectionDelay: 1000 });
    socket.on("connect", () => { if (room) socket.emit(room, this.account.id); });
    socket.on("connect_error", () => { if (this.open) this.crowd.meter.problem("a live connection was refused"); });
    socket.on("disconnect", () => { if (this.open) this.crowd.meter.problem("a live connection was lost"); });
    this.socket = socket;
    return socket;
  }

  close() {
    this.open = false;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.socket?.disconnect();
    this.socket = null;
  }
}

class Customer extends Person {
  constructor(crowd, account, server, looksAround) { super(crowd, account, server); this.looksAround = looksAround; this.busy = false; this.visits = 0; }

  start({ signIn = false } = {}) {
    this.open = true;
    if (signIn) void this.ask("POST", "/api/users/login", { token: null, body: { email: this.account.email, password: this.crowd.accounts.password } });
    void this.home();
    void this.ask("GET", "/api/public/stats");
    void this.ask("GET", "/api/public/service-prices?vehicle=car");
    const socket = this.connect("join_user_room");
    socket.on("job:status_update", (data) => this.onStatus(data));
    socket.on("tracking:location:v1", (data) => this.onPlace(data));
    this.every(MINUTE, () => { if (!this.busy) void this.home(); });
    if (this.looksAround) void this.look();
  }

  home() { return this.ask("GET", "/api/service-requests?limit=1"); }

  search({ lat, lng }) { return this.ask("GET", `/api/technicians/nearby?lat=${lat.toFixed(5)}&lng=${lng.toFixed(5)}&service_type=car-flat-tire&vehicle_type=car`); }

  async look() {
    const visit = ++this.visits;
    while (this.open && this.visits === visit) {
      await this.pause(4000, 12_000);
      const dice = Math.random();
      if (dice < 0.45) await this.search(near(this.crowd.somePlace(), 5));
      else if (dice < 0.75) await this.ask("GET", "/api/service-requests?limit=20");
      else if (dice < 0.9 && this.account.booking) await this.ask("GET", `/api/service-requests/${this.account.booking}`);
      else await this.ask("GET", "/api/public/service-prices?vehicle=car");
    }
  }

  /** Books near `technician`, who is free and has the app open. */
  async book(technician) {
    const { crowd } = this;
    this.busy = true;
    technician.wanted = true;
    const place = near(technician.place, 1.5);
    await this.search(place);
    await this.pause(2000, 4000);
    const from = performance.now();
    const answer = await this.ask("POST", "/api/service-requests", { kind: "bookings", read: true, body: { service_type: "car-flat-tire", vehicle_type: "car", vehicle_model: "Swift",
      address: "Test Street, Coimbatore", contact_name: "Test Customer", contact_phone: "9000000001", location_lat: place.lat, location_lng: place.lng, idempotencyKey: randomUUID() } });
    const id = answer.body?.id;
    if (!answer.ok || !id) { this.busy = false; technician.wanted = false; return; }

    const booking = { id: String(id), customer: this, technician, from, sent: new Map(), statusAt: null, follows: false, accepted: false, over: false };
    this.booking = booking;
    crowd.bookings.set(booking.id, booking);
    this.socket?.emit("tracking:subscribe:v1", { requestId: booking.id }, (answered) => { booking.follows = Boolean(answered?.ok); });
    const follow = () => { if (booking.over) return; void this.ask("GET", `/api/service-requests/${booking.id}`); this.later(30_000, follow); };
    follow();
    this.later(15_000, () => {
      if (!booking.over && !crowd.offered.has(booking.id) && technician.freeSince < from && technician.isFree()) crowd.meter.problem("no technician was asked within 15 s of a booking");
    });
    this.later(45_000, async () => {
      if (booking.accepted || booking.over) return;
      await this.ask("PATCH", `/api/service-requests/${booking.id}/cancel`, { body: { reason: "Took too long" }, fine: [400, 409] });
      if (!booking.accepted) crowd.finish(booking);
    });
  }

  onStatus(data) {
    const { booking } = this;
    if (!booking || booking.over || String(data?.requestId) !== booking.id) return;
    if (booking.statusAt !== null && data.status !== "accepted") { this.crowd.meter.live(performance.now() - booking.statusAt); booking.statusAt = null; }
    void this.ask("GET", `/api/service-requests/${booking.id}`);
  }

  onPlace(data) {
    const at = this.booking?.sent.get(data?.sequenceId);
    if (at === undefined || String(data.requestId) !== this.booking.id) return;
    this.booking.sent.delete(data.sequenceId);
    this.crowd.meter.live(performance.now() - at);
  }

  async payCash(id) {
    await this.ask("POST", "/api/payments/quote", { body: { requestId: id } });
    await this.pause(1500, 2500);
    return (await this.ask("POST", "/api/payments/cash", { body: { requestId: id }, read: true })).body?.cash_intent;
  }
}

class Technician extends Person {
  constructor(crowd, account, server) {
    super(crowd, account, server);
    Object.assign(this, { place: { lat: account.lat, lng: account.lng }, job: null, thinking: null, wanted: false, stuck: false, freeSince: Infinity, sequence: 0 });
  }

  isFree() { return this.open && !this.job && !this.thinking && !this.stuck && Boolean(this.socket?.connected); }

  async start() {
    this.open = true;
    void this.ask("GET", "/api/technicians/me");
    void this.heartbeat();
    const socket = this.connect("join_technician_room");
    socket.on("JOB_ALERT", (offer) => { void this.onOffer(offer); });
    socket.on("JOB_TAKEN", (data) => { if (this.thinking === String(data?.jobId)) this.thinking = null; });
    socket.on("job:list_update", () => { if (!this.job) { void this.ask("GET", "/api/technicians/requests?limit=50"); void this.ask("GET", "/api/technicians/me/notifications"); } });
    this.every(MINUTE, () => { if (!this.job) this.dashboard(); });
    this.every(MINUTE, () => { void this.heartbeat(); });
    this.every(5000, () => { this.tellPlace(); });
    this.dashboard();
    await this.ask("PATCH", "/api/technicians/me/status", { body: { active: true } });
    const active = await this.ask("GET", "/api/technicians/me/active-job", { read: true });
    // A job left over from an earlier test: this technician gets no new one.
    if (active.body?.id) this.stuck = true;
    else this.freeSince = performance.now();
  }

  heartbeat() { return this.ask("POST", "/api/technicians/activity/heartbeat", { body: { source: "web" } }); }

  dashboard() {
    for (const part of ["me", "dashboard-stats", "requests?limit=50", "earnings-history", "me/reviews", "me/notifications", "me/financials", "me/wallet"]) void this.ask("GET", `/api/technicians/${part}`);
  }

  /** Waiting for work: the app sends the place both ways. */
  tellPlace() {
    if (this.job) return;
    const { lat, lng } = this.place;
    this.socket?.emit("technician:location_update", { technicianId: this.account.id, lat, lng });
    void this.ask("PATCH", "/api/technicians/me/location", { body: { latitude: lat, longitude: lng } });
  }

  async onOffer(offer) {
    const id = String(offer?.requestId ?? "");
    this.crowd.sawOffer(id);
    if (!id || !this.isFree()) return;
    this.thinking = id;
    void this.ask("GET", "/api/technicians/me/active-job");
    await this.pause(2000, 5000);
    if (this.thinking !== id) return;
    const booking = this.crowd.bookings.get(id);
    const answer = await this.ask("POST", "/api/jobs/accept", { body: { jobId: id, offerId: offer.offerId }, fine: [409] });
    this.thinking = null;
    if (answer.status !== 200) return;
    this.job = id;
    if (booking) booking.accepted = true;
    await this.work(id);
  }

  /** One step of the job. After a failure a person taps again. */
  async step(id, status) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const booking = this.crowd.bookings.get(id);
      if (booking?.customer.socket?.connected) booking.statusAt = performance.now();
      if ((await this.ask("PATCH", `/api/service-requests/${id}/technician-status`, { body: { status } })).ok) return true;
      if (booking) booking.statusAt = null;
      await this.pause(2000);
    }
    return false;
  }

  async work(id) {
    const done = await this.steps(id);
    const booking = this.crowd.bookings.get(id);
    if (booking) this.crowd.finish(booking);
    this.job = null;
    this.wanted = false;
    if (!done) { this.stuck = true; return; }
    this.freeSince = performance.now();
    void this.ask("GET", "/api/technicians/me/active-job");
    this.dashboard();
  }

  async steps(id) {
    await this.pause(1000, 2000);
    if (!await this.step(id, "en-route")) return false;
    this.drive(id);
    await this.pause(15_000);
    this.driving = false;
    if (!await this.step(id, "arrived")) return false;
    await this.pause(3000);
    if (!await this.step(id, "in-progress")) return false;
    await this.pause(8000);
    this.sending = false;
    if (!await this.step(id, "completed")) return false;
    const booking = this.crowd.bookings.get(id);
    if (!booking) return false;
    await this.pause(1500, 2500);
    const intent = await booking.customer.payCash(id);
    if (!intent) return false;
    await this.pause(1500, 2500);
    const { intentId, amountPaise, currency } = intent;
    if (!(await this.ask("POST", "/api/payments/cash/confirm", { body: { requestId: id, received: true, intentId, amountPaise, currency } })).ok) return false;
    if (chance(0.5)) void booking.customer.ask("POST", "/api/users/reviews", { body: { technician_id: this.account.id, request_id: id, rating: chance(0.7) ? 5 : 4, comment: "Test review" } });
    return true;
  }

  drive(id) {
    this.driving = true;
    this.sending = true;
    const tell = () => {
      if (this.job !== id || !this.sending) return;
      const booking = this.crowd.bookings.get(id);
      const sequenceId = ++this.sequence;
      if (this.driving) this.place.lat += 0.0004; // 44 m in 2.5 s: about 64 km an hour
      if (booking?.follows && booking.customer.socket?.connected) booking.sent.set(sequenceId, performance.now());
      this.socket?.emit("tracking:location:v1", { version: 1, technicianId: this.account.id, jobId: id, lat: this.place.lat, lng: this.place.lng, speed: this.driving ? 18 : 0, heading: 0, accuracy: 8,
        recordedAt: new Date().toISOString(), sequenceId }, (answer) => {
        if (answer?.ok) return;
        booking?.sent.delete(sequenceId);
        if (this.sending) this.crowd.meter.problem(`a technician's place was refused: ${answer?.code}`);
      });
      this.later(this.driving ? 2500 : 12_000, tell);
    };
    tell();
  }
}

class Office extends Person {
  start() {
    this.open = true;
    let due = false;
    const refresh = () => { void this.ask("GET", "/api/admin/monitor/live"); void this.ask("GET", "/api/admin/portal/today"); };
    this.connect(null).onAny((event) => {
      // Many events together become one refresh.
      if (due || !event.startsWith("admin:")) return;
      due = true;
      this.later(2000, () => { due = false; refresh(); void this.ask("GET", "/api/admin/portal/nav-counts"); });
    });
    refresh();
    this.every(15_000, () => { void this.ask("GET", "/api/admin/monitor/live"); });
    this.every(MINUTE, () => { void this.ask("GET", "/api/admin/portal/today"); void this.ask("GET", "/api/admin/notifications/count"); });
    this.every(40_000, () => { void this.ask("GET", "/api/admin/portal/requests?page=1&limit=25"); });
  }
}

function near({ lat, lng }, km) {
  const angle = Math.random() * 2 * Math.PI;
  const distance = Math.random() * km;
  return { lat: lat + (distance / 110.5) * Math.sin(angle), lng: lng + (distance / 108) * Math.cos(angle) };
}

export class Crowd {
  constructor({ servers, accounts, meter }) {
    Object.assign(this, { servers, accounts, meter, people: [], bookings: new Map(), offered: new Map(), skipped: 0, size: 0, owed: 0, reopen: 0 });
    this.unused = { technicians: [...accounts.technicians].reverse(), customers: [...accounts.customers].reverse() };
    this.clock = setInterval(() => this.tick(), 500);
  }

  somePlace() { return this.accounts.technicians[Math.floor(Math.random() * this.accounts.technicians.length)]; }

  kinds() {
    const count = { office: 0, technicians: 0, customers: 0 };
    for (const person of this.people) count[person instanceof Technician ? "technicians" : person instanceof Office ? "office" : "customers"] += 1;
    return count;
  }

  next(index) {
    const server = this.servers[index % this.servers.length];
    if (index % 100 === 0 && index / 100 < OFFICE_MAX) return new Office(this, this.accounts.office, server);
    const technician = index % Math.round(1 / TECHNICIAN_SHARE) === 1;
    const account = this.unused[technician ? "technicians" : "customers"].pop();
    if (!account) throw new Error("There are not enough test people in the database for this many.");
    return technician ? new Technician(this, account, server) : new Customer(this, account, server, index % 11 === 2);
  }

  /** Brings the number of people to `size`, spread over `ms`. People in the middle of a job finish it first. */
  async resize(size, ms) {
    this.size = size;
    const wait = (time) => new Promise((resolve) => { setTimeout(resolve, time); });
    if (size > this.people.length) {
      const missing = size - this.people.length;
      const started = performance.now();
      for (let added = 1; this.people.length < size; added += 1) {
        const person = this.next(this.people.length);
        this.people.push(person);
        void person.start();
        const ahead = started + (added / missing) * ms - performance.now();
        if (ahead > 5) await wait(ahead);
      }
      return;
    }
    const leaving = this.people.splice(size);
    this.leave(leaving);
    await wait(ms);
  }

  leave(people) {
    const busy = [];
    for (const person of people) {
      if (person.job || person.thinking || person.busy) { busy.push(person); continue; }
      person.close();
      if (person instanceof Technician) this.unused.technicians.push(person.account);
      else if (person instanceof Customer) this.unused.customers.push(person.account);
    }
    if (busy.length && !this.closed) setTimeout(() => this.leave(busy), 1000);
    else busy.forEach((person) => person.close());
  }

  tick() {
    const share = 500 / MINUTE;
    if (!this.size) return;
    this.owed += Math.max(BOOKINGS_AT_LEAST, this.size * BOOKINGS_PER_PERSON) * share;
    this.reopen += this.size * REOPEN_PER_PERSON * share;
    const idle = () => this.people.filter((person) => person instanceof Customer && person.open && !person.busy);
    while (this.owed >= 1) {
      this.owed -= 1;
      const free = this.people.filter((person) => person instanceof Technician && person.isFree() && !person.wanted);
      const customers = idle();
      if (!free.length || !customers.length) { this.skipped += 1; continue; }
      void customers[Math.floor(Math.random() * customers.length)].book(free[Math.floor(Math.random() * free.length)]);
    }
    while (this.reopen >= 1) {
      this.reopen -= 1;
      const customers = idle();
      if (!customers.length) continue;
      const person = customers[Math.floor(Math.random() * customers.length)];
      person.close();
      person.start({ signIn: chance(SIGN_IN_SHARE) });
    }
    const now = performance.now();
    for (const booking of this.bookings.values()) {
      for (const [sequence, at] of booking.sent) if (now - at > LOST_MS) { booking.sent.delete(sequence); this.meter.live(LOST_MS); }
      if (booking.statusAt !== null && now - booking.statusAt > LOST_MS) { booking.statusAt = null; this.meter.live(LOST_MS); }
    }
    for (const [id, at] of this.offered) if (now - at > 5 * MINUTE) this.offered.delete(id);
  }

  sawOffer(id) {
    if (this.offered.has(id)) return;
    const now = performance.now();
    this.offered.set(id, now);
    // The offer can be faster than the answer to the booking itself.
    const measure = (tries) => {
      const booking = this.bookings.get(id);
      if (booking) { if (this.meter.measuring) this.meter.offers.push(now - booking.from); }
      else if (tries) setTimeout(() => measure(tries - 1), 500);
    };
    measure(6);
  }

  finish(booking) {
    booking.over = true;
    booking.customer.busy = false;
    booking.technician.wanted = false;
    this.bookings.delete(booking.id);
  }

  /** No new bookings; running jobs get `ms` to finish. Then everybody leaves. */
  async close(ms = 0) {
    this.size = 0;
    const end = performance.now() + ms;
    while (this.bookings.size && performance.now() < end) await new Promise((resolve) => { setTimeout(resolve, 500); });
    this.closed = true;
    clearInterval(this.clock);
    for (const person of this.people.splice(0)) person.close();
  }
}
