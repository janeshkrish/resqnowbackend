import assert from "node:assert/strict";
import test from "node:test";
import { bookingContactPhone, bookingTextProblem } from "../services/bookingInput.js";
import { readContactMessage } from "../services/contactMessage.js";
import { customerBookingFields } from "../services/customerBookingFields.js";
import { readProfileChanges } from "../services/profileInput.js";
import { isInTheSea, parseServicePoint } from "../utils/coordinates.js";
import { csvCell } from "../utils/csv.js";
import { indianMobile } from "../utils/phone.js";

test("an Indian mobile number is found however it is typed", () => {
  for (const typed of ["9843122760", "+91 98431 22760", "098431-22760", "919843122760", 9843122760]) assert.equal(indianMobile(typed), "9843122760", String(typed));
  for (const typed of ["", null, undefined, "abcd", "12345", "0422 2345678", "5843122760", "98431227601", {}, ["9843122760"], "98431<b>22760"]) assert.equal(indianMobile(typed), "", String(typed));
});

test("a booking needs a number the technician can call", async () => {
  const never = async () => { throw new Error("must not be read"); };
  assert.equal(await bookingContactPhone("+91 98431 22760", never), "9843122760");
  assert.equal(await bookingContactPhone("abcd", never), "", "a wrong number is not replaced silently");
  assert.equal(await bookingContactPhone("", async () => ({ phone: "98431 22760" })), "9843122760");
  assert.equal(await bookingContactPhone(undefined, async () => ({ phone: "123", phone_e164: "+919843122760" })), "9843122760");
  assert.equal(await bookingContactPhone(null, async () => undefined), "");
});

test("text that is too long is refused with the name of the field", () => {
  assert.equal(bookingTextProblem({ address: "a".repeat(512), vehicle_model: "Swift", description: "ok" }), null);
  for (const [field, length] of [["address", 513], ["vehicle_model", 101], ["description", 2001], ["contact_name", 121], ["drop_address", 513]]) {
    const problem = bookingTextProblem({ [field]: "a".repeat(length) });
    assert.equal(problem.code, "too_long");
    assert.equal(problem.field, field);
    assert.match(problem.error, /too long\. Use at most \d+ characters/);
  }
  assert.equal(bookingTextProblem({ vehicle_model: ["x"] }).code, "invalid_text");
});

// Towns on the shore, from Kutch round to the Sundarbans, with their real positions.
const SHORE = { Mandvi: [22.83, 69.35], Koteshwar: [23.69, 68.53], Okha: [22.47, 69.07], Dwarka: [22.24, 68.96], Porbandar: [21.64, 69.6], Veraval: [20.91, 70.36], Diu: [20.71, 70.98],
  Bhavnagar: [21.77, 72.15], Hazira: [21.1, 72.62], Daman: [20.4, 72.83], Dahanu: [19.97, 72.71], Colaba: [18.9, 72.81], Alibag: [18.64, 72.87], Ratnagiri: [16.99, 73.28], Malvan: [16.06, 73.46],
  Panaji: [15.49, 73.8], Karwar: [14.8, 74.11], Bhatkal: [13.98, 74.53], Malpe: [13.35, 74.69], Mangaluru: [12.85, 74.83], Kannur: [11.87, 75.36], Kozhikode: [11.25, 75.76], Kochi: [9.96, 76.23],
  Alappuzha: [9.49, 76.32], Kollam: [8.88, 76.58], Kovalam: [8.4, 76.97], Kanyakumari: [8.08, 77.55], Tiruchendur: [8.5, 78.13], Thoothukudi: [8.76, 78.2], Dhanushkodi: [9.15, 79.45], Rameswaram: [9.28, 79.31],
  "Point Calimere": [10.29, 79.86], Nagapattinam: [10.77, 79.85], Puducherry: [11.93, 79.84], Marina: [13.05, 80.29], Sriharikota: [13.72, 80.23], Machilipatnam: [16.15, 81.2], Antarvedi: [16.33, 81.73], Kakinada: [16.96, 82.27],
  Visakhapatnam: [17.69, 83.3], Kalingapatnam: [18.34, 84.12], Gopalpur: [19.26, 84.91], Puri: [19.8, 85.83], Paradip: [20.26, 86.68], Digha: [21.62, 87.52], Sagar: [21.65, 88.08], Kavaratti: [10.57, 72.64], "Port Blair": [11.67, 92.74] };
const INLAND = { Coimbatore: [11.0168, 76.9558], Jaisalmer: [26.91, 70.92], Leh: [34.15, 77.58], Tawang: [27.59, 91.87], Tezu: [27.93, 96.17], Agartala: [23.83, 91.28], Nagpur: [21.15, 79.09], Gangtok: [27.33, 88.61] };
const SEA = { "Arabian Sea": [15, 70], "off Mumbai": [18.9, 71.8], "off Kochi": [9.9, 75.2], "Indian Ocean": [6.8, 77.5], "Bay of Bengal": [15, 85], "off Chennai": [13.05, 81.2], "off Puri": [18.5, 86.5], Colombo: [6.93, 79.85], Jaffna: [9.66, 80.02], "south-west of Dwarka": [21.2, 68.2] };

test("every coastal and inland town can book; a point in the sea can not", () => {
  for (const [town, [lat, lng]] of Object.entries({ ...SHORE, ...INLAND })) assert.ok(parseServicePoint(lat, lng), town);
  for (const [place, [lat, lng]] of Object.entries(SEA)) {
    assert.equal(isInTheSea(lat, lng), true, place);
    assert.equal(parseServicePoint(lat, lng), null, place);
  }
});

test("profile fields are checked one by one", () => {
  const today = "2026-12-23";
  const read = (body) => readProfileChanges(body, { today });
  assert.deepEqual(read({ name: " Asha ", phone: "+91 98431 22760", birthday: "2000-02-29", gender: "Female" }),
    { changes: { full_name: "Asha", phone: "9843122760", birthday: "2000-02-29", gender: "female" } });
  assert.deepEqual(read({ phone: "", birthday: null, gender: "" }), { changes: { phone: null, birthday: null, gender: null } });
  assert.deepEqual(read({}), { changes: {} });
  assert.equal(read({ birthday: "2000-02-29T00:00:00.000Z" }).changes.birthday, "2000-02-29");
  for (const [body, field] of [[{ phone: "12345" }, "phone"], [{ phone: "abc" }, "phone"], [{ phone: "9".repeat(80) }, "phone"], [{ birthday: "not a day" }, "birthday"], [{ birthday: "2001-02-29" }, "birthday"],
    [{ birthday: "2090-01-01" }, "birthday"], [{ birthday: "2026-12-24" }, "birthday"], [{ birthday: "1800-01-01" }, "birthday"], [{ name: "a".repeat(121) }, "name"], [{ name: { a: 1 } }, "name"], [{ gender: "x".repeat(50) }, "gender"]]) {
    const { problem } = read(body);
    assert.equal(problem?.field, field, JSON.stringify(body).slice(0, 60));
    assert.ok(problem.error.length > 10);
  }
});

test("the contact form takes text only, and one address to answer", () => {
  const good = { name: "Asha", email: "asha@example.com", subject: "Hello", message: "Line 1\nLine 2" };
  assert.deepEqual(readContactMessage(good), good);
  assert.equal(readContactMessage({ ...good, message: { text: "x" } }).problem.field, "message");
  assert.equal(readContactMessage({ ...good, email: "a@b.com, c@d.com" }).problem.field, "email");
  assert.equal(readContactMessage({ ...good, message: "a".repeat(5001) }).problem.field, "message");
  assert.equal(readContactMessage(undefined).problem.field, "name");
  assert.equal(readContactMessage({ ...good, subject: "Hi\r\nBcc: x@y.com" }).subject, "Hi Bcc: x@y.com");
});

test("text that starts like a formula is exported as text", () => {
  assert.equal(csvCell('=HYPERLINK("http://bad.example","Pay")'), `"'=HYPERLINK(""http://bad.example"",""Pay"")"`);
  for (const text of ["+cmd", "-1+2", "@SUM(A1)", "\t=1"]) assert.ok(csvCell(text).startsWith("'"), text);
  assert.deepEqual([-5, "-12.50", 600, "+919843122760", "Asha Garage", null].map(csvCell), ["-5", "-12.50", "600", "+919843122760", "Asha Garage", ""]);
  assert.equal(csvCell("a,b"), '"a,b"');
});

test("a customer's booking has no internal fields", () => {
  const row = { id: "1", status: "pending", address: "Here", idempotency_key: "k", booking_payload_hash: "h", booking_dispatch_pending: 1, assigned_employee_id: "e", pricing_override_json: "{}", technician_documents: "{}", technician_pricing: "{}" };
  assert.deepEqual(customerBookingFields(row), { id: "1", status: "pending", address: "Here" });
});
