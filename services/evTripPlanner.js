// The arithmetic of the EV trip check: how far the battery goes, which chargers on the way to
// stop at, and how long each charge takes. No network here, so every rule can be tested.
//
// Energy use comes from the car itself: the range its dashboard shows now at its charge now.
// That figure already reflects the car, the battery's health and how it has been driven, so it
// is used as is instead of a generic consumption model.

import { flatProfile } from './evEnergy.js';

const AC_ONLY_PLUGS = new Set(['Type 1', 'Type 2', 'Type 3', 'Home socket', 'Industrial socket']);
const DC_ONLY_PLUGS = new Set(['CCS2', 'CCS1', 'CHAdeMO', 'Tesla']);
const STEP_PCT = 0.5;

const round1 = (value) => Math.round(value * 10) / 10;

/** Battery % used per km, from the dashboard: e.g. 80% showing 240 km uses 1/3 % per km. */
export const pctPerKm = ({ chargePct, rangeKm }) => chargePct / rangeKm;

function currentOf(connector) {
  if (connector.current === 'AC' || connector.current === 'DC') return connector.current;
  if (DC_ONLY_PLUGS.has(connector.type)) return 'DC';
  if (AC_ONLY_PLUGS.has(connector.type)) return 'AC';
  return undefined;
}

/** The car's own power limit at `pct` on this kind of charger, or undefined when not known. */
function carLimitKw(vehicle, current, pct) {
  if (current === 'DC') {
    const curve = vehicle.curve;
    if (curve?.length >= 2) {
      if (pct <= curve[0].pct) return curve[0].kw;
      for (let i = 1; i < curve.length; i += 1) {
        const [a, b] = [curve[i - 1], curve[i]];
        if (pct <= b.pct) return a.kw + ((b.kw - a.kw) * (pct - a.pct)) / ((b.pct - a.pct) || 1);
      }
      return curve[curve.length - 1].kw;
    }
    return vehicle.maxDcKW;
  }
  if (current === 'AC') return vehicle.maxAcKW;
  return undefined;
}

/**
 * The best plug at a charger for this car: one the car takes, with a known power, giving the
 * most power the car can accept. Null when the car can't charge there.
 */
export function bestPlug(connectors, vehicle) {
  let best = null;
  for (const connector of connectors || []) {
    if (!connector?.type || !vehicle.plugs.includes(connector.type) || !(connector.kw > 0)) continue;
    const current = currentOf(connector);
    const limit = carLimitKw({ ...vehicle, curve: undefined }, current, 0);
    const kw = Math.min(connector.kw, limit ?? connector.kw);
    if (!best || kw > best.kw) best = { type: connector.type, current, ratedKw: connector.kw, kw };
  }
  return best;
}

/** Minutes to charge from `fromPct` to `toPct` on `plug`, following the car's curve when known. */
export function chargeMinutes(fromPct, toPct, plug, vehicle) {
  const start = Math.max(0, fromPct);
  if (!(toPct > start)) return 0;
  let hours = 0;
  for (let pct = start; pct < toPct; pct += STEP_PCT) {
    const step = Math.min(STEP_PCT, toPct - pct);
    const limit = carLimitKw(vehicle, plug.current, pct + step / 2);
    const kw = Math.min(plug.ratedKw, limit ?? plug.ratedKw);
    hours += (vehicle.batteryKWh * step) / 100 / kw;
  }
  return Math.round(hours * 60);
}

/**
 * Where to stop and how much to charge, for the shortest whole trip.
 *
 * Every charger found on the way is a possible stop. Each stop charges up to the driver's
 * "charge up to" level, except the last, which charges only what the rest of the trip needs.
 * Of every way through the chargers that keeps the battery above the reserve, the one taken is
 * the quickest overall: charging time (from each charger's power and the car's own limit) plus
 * the detour to each, with `stopMinutes` added per stop for parking and plugging in, so two
 * stops are preferred to four that save no time. `stopMinutes` only steers the choice; it isn't
 * added to the times shown. When the destination is out of reach, the plan goes to the charger
 * that takes the car furthest, and says where the battery reaches the reserve from there.
 *
 * `profile` gives the battery used from the start to each km of the route (with hills, from
 * TomTom); without it, the dashboard's flat rate is used. Detours off the road use the flat rate.
 */
export function planStops({ routeKm, candidates, vehicle, chargePct, rangeKm, reservePct, chargeToPct, stopMinutes = 0, profile }) {
  const use = pctPerKm({ chargePct, rangeKm });
  const P = profile || flatProfile(use, routeKm);
  const usable = (candidates || [])
    .map((candidate) => ({ ...candidate, plug: bestPlug(candidate.connectors, vehicle) }))
    .filter((candidate) => candidate.plug && candidate.offsetKm > 0 && candidate.offsetKm < routeKm)
    .sort((left, right) => left.offsetKm - right.offsetKm);

  if (chargePct - P.totalPct >= reservePct) {
    return { status: 'direct', stops: [], arrivePct: round1(chargePct - P.totalPct) };
  }

  // Battery used from leaving one place to arriving at a charger, counting half of each detour
  // on the way off the road and half on the way back.
  const offRoad = (node) => (node.detourKm || 0) / 2;
  const between = (from, to) => (offRoad(from) + offRoad(to)) * use + P.pctAt(to.offsetKm) - P.pctAt(from.offsetKm);
  const toFinish = (from) => offRoad(from) * use + P.totalPct - P.pctAt(from.offsetKm);

  // best[i]: the quickest way to arrive at charger i: { cost, arrivePct, prev, stops }, prev -1 = home.
  const best = new Array(usable.length).fill(null);
  const start = { offsetKm: 0, detourKm: 0 };
  const better = (label, current) => !current
    || label.cost < current.cost - 1e-9
    || (Math.abs(label.cost - current.cost) <= 1e-9 && (label.stops < current.stops || (label.stops === current.stops && label.arrivePct > current.arrivePct)));
  const leaveFor = (index) => (index === -1 ? chargePct : Math.max(best[index].arrivePct, chargeToPct));

  for (let j = 0; j < usable.length; j += 1) {
    for (let i = -1; i < j; i += 1) {
      if (i >= 0 && !best[i]) continue;
      const from = i === -1 ? start : usable[i];
      const leavePct = leaveFor(i);
      const arrivePct = leavePct - between(from, usable[j]);
      if (arrivePct < reservePct) continue;
      const charge = i === -1 ? 0 : chargeMinutes(best[i].arrivePct, leavePct, usable[i].plug, vehicle);
      const cost = (i === -1 ? 0 : best[i].cost + charge) + (usable[j].detourMinutes || 0) + stopMinutes;
      const label = { cost, arrivePct, prev: i, stops: (i === -1 ? 0 : best[i].stops) + 1, charge };
      if (better(label, best[j])) best[j] = label;
    }
  }

  // Finishing from charger i: charge only what the rest needs (within "charge up to").
  let finish = null;
  for (let i = 0; i < usable.length; i += 1) {
    if (!best[i]) continue;
    const need = toFinish(usable[i]) + reservePct;
    if (need > Math.max(best[i].arrivePct, chargeToPct) + 1e-9) continue;
    const leavePct = Math.max(best[i].arrivePct, need);
    const charge = chargeMinutes(best[i].arrivePct, leavePct, usable[i].plug, vehicle);
    const label = { cost: best[i].cost + charge, at: i, leavePct, charge, stops: best[i].stops, arrivePct: leavePct - toFinish(usable[i]) };
    if (!finish || better(label, finish)) finish = label;
  }

  // The stops on the way to charger `last`, each with what it charged.
  const stopsTo = (last, lastLeavePct, lastCharge) => {
    const path = [];
    for (let index = last; index !== -1; index = best[index].prev) path.unshift(index);
    return path.map((index, n) => {
      const isLast = n === path.length - 1;
      const leavePct = isLast ? lastLeavePct : leaveFor(index);
      const charge = isLast ? lastCharge : best[path[n + 1]].charge;
      return { ...usable[index], arrivePct: round1(best[index].arrivePct), leavePct: round1(leavePct), chargeMinutes: charge };
    });
  };

  if (finish) {
    return { status: 'stops', stops: stopsTo(finish.at, finish.leavePct, finish.charge), arrivePct: round1(finish.arrivePct) };
  }

  // Out of reach: go to the charger that takes the car furthest (the quickest way there on a tie).
  let furthest = null;
  for (let i = 0; i < usable.length; i += 1) {
    if (!best[i]) continue;
    const leavePct = Math.max(best[i].arrivePct, chargeToPct);
    const backOnRoute = leavePct - offRoad(usable[i]) * use;
    const reachKm = P.kmAfter(usable[i].offsetKm, backOnRoute - reservePct);
    if (!furthest || reachKm > furthest.reachKm + 1e-9 || (Math.abs(reachKm - furthest.reachKm) <= 1e-9 && best[i].cost < best[furthest.at].cost)) {
      furthest = { at: i, reachKm, leavePct, backOnRoute };
    }
  }
  const homeReachKm = P.kmAfter(0, chargePct - reservePct);
  if (!furthest || furthest.reachKm <= homeReachKm) {
    return { status: 'unreachable', stops: [], reserveAtKm: round1(Math.max(0, homeReachKm)), runsOutAtKm: round1(P.kmAfter(0, chargePct)) };
  }
  const { at, leavePct, backOnRoute } = furthest;
  return {
    status: 'unreachable',
    stops: stopsTo(at, leavePct, chargeMinutes(best[at].arrivePct, leavePct, usable[at].plug, vehicle)),
    reserveAtKm: round1(furthest.reachKm),
    runsOutAtKm: round1(P.kmAfter(usable[at].offsetKm, backOnRoute)),
  };
}

/**
 * Battery along the planned trip, leg by leg, from the real driven distance of each leg
 * (which includes the detour to each charger). Stops keep their planned charge target, except the
 * last, which charges for what the final leg really needs.
 */
export function batteryAlongLegs({ legsKm, legsPct, stops, vehicle, chargePct, rangeKm, reservePct }) {
  const use = pctPerKm({ chargePct, rangeKm });
  // Battery each leg uses: TomTom's figure with hills when there is one, else distance at the flat rate.
  const legUse = (index) => (Number.isFinite(legsPct?.[index]) ? legsPct[index] : (legsKm[index] ?? 0) * use);
  let pct = chargePct;
  const timeline = [];
  legsKm.forEach((km, index) => {
    const arrivePct = pct - legUse(index);
    const stop = stops[index];
    if (!stop) {
      timeline.push({ arrivePct: round1(arrivePct) });
      return;
    }
    const last = index === stops.length - 1;
    // The last charge covers what the final leg needs, even a little past the usual target.
    const target = last ? legUse(index + 1) + reservePct : stop.leavePct;
    const leavePct = Math.min(100, Math.max(arrivePct, target));
    timeline.push({ arrivePct: round1(arrivePct), leavePct: round1(leavePct), chargeMinutes: chargeMinutes(arrivePct, leavePct, stop.plug, vehicle) });
    pct = leavePct;
  });
  return timeline;
}
