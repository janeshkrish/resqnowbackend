// The arithmetic of the EV trip check: how far the battery goes, which chargers on the way to
// stop at, and how long each charge takes. No network here, so every rule can be tested.
//
// Energy use comes from the car itself: the range its dashboard shows now at its charge now.
// That figure already reflects the car, the battery's health and how it has been driven, so it
// is used as is instead of a generic consumption model.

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
 * Picks charging stops along a route.
 *
 * candidates: chargers near the route, each { id, offsetKm (along the route from the start),
 *   detourKm and detourMinutes (there and back), connectors }.
 * Each step goes to the charger that costs the least time per km of progress: the drive there,
 * the detour and the charge. Charging takes time in proportion to the distance it covers, so this
 * favours fast chargers and chargers further along, without any fixed thresholds. A charger is
 * only chosen if the trip can go on from it. The last stop charges only as much as the rest of
 * the trip needs.
 *
 * Returns { status: 'direct' | 'stops' | 'unreachable', stops, arrivePct, runsOutAtKm? }.
 */
export function planStops({ routeKm, travelMinutes, candidates, vehicle, chargePct, rangeKm, reservePct, chargeToPct }) {
  const use = pctPerKm({ chargePct, rangeKm });
  const minutesPerKm = routeKm > 0 ? travelMinutes / routeKm : 0;
  const usable = (candidates || [])
    .map((candidate) => ({ ...candidate, plug: bestPlug(candidate.connectors, vehicle) }))
    .filter((candidate) => candidate.plug && candidate.offsetKm > 0 && candidate.offsetKm < routeKm)
    .sort((left, right) => left.offsetKm - right.offsetKm);

  const stops = [];
  const used = new Set();
  let atKm = 0;
  let pct = chargePct;

  const arrival = (fromKm, fromPct, candidate) => fromPct - (candidate.offsetKm - fromKm + candidate.detourKm / 2) * use;
  const needToFinish = (candidate) => (routeKm - candidate.offsetKm + candidate.detourKm / 2) * use + reservePct;
  const leaveTarget = (candidate) => Math.min(chargeToPct, needToFinish(candidate));
  const canGoOn = (candidate, leavePct) => {
    const backOnRoute = leavePct - (candidate.detourKm / 2) * use;
    if (backOnRoute - (routeKm - candidate.offsetKm) * use >= reservePct) return true;
    return usable.some((next) => next.offsetKm > candidate.offsetKm && !used.has(next.id) && next.id !== candidate.id
      && arrival(candidate.offsetKm, backOnRoute, next) >= reservePct);
  };

  for (let guard = 0; guard <= usable.length; guard += 1) {
    if (pct - (routeKm - atKm) * use >= reservePct) {
      return { status: stops.length ? 'stops' : 'direct', stops, arrivePct: round1(pct - (routeKm - atKm) * use) };
    }
    let best = null;
    for (const candidate of usable) {
      if (used.has(candidate.id) || candidate.offsetKm <= atKm) continue;
      const arrivePct = arrival(atKm, pct, candidate);
      if (arrivePct < reservePct) continue;
      const leavePct = Math.max(arrivePct, leaveTarget(candidate));
      if (!(leavePct > arrivePct) || !canGoOn(candidate, leavePct)) continue;
      const minutes = chargeMinutes(arrivePct, leavePct, candidate.plug, vehicle);
      const progress = candidate.offsetKm - atKm;
      const score = ((progress * minutesPerKm) + (candidate.detourMinutes || 0) + minutes) / progress;
      if (!best || score < best.score) best = { candidate, arrivePct, leavePct, minutes, score };
    }
    if (!best) break;
    const { candidate, arrivePct, leavePct, minutes } = best;
    used.add(candidate.id);
    stops.push({ ...candidate, arrivePct: round1(arrivePct), leavePct: round1(leavePct), chargeMinutes: minutes });
    atKm = candidate.offsetKm;
    pct = leavePct - (candidate.detourKm / 2) * use;
  }

  return {
    status: 'unreachable',
    stops,
    // Where the battery would reach the reserve, and where it would run out, from the last charge.
    reserveAtKm: round1(Math.max(atKm, atKm + (pct - reservePct) / use)),
    runsOutAtKm: round1(atKm + pct / use),
  };
}

/**
 * Battery along the planned trip, leg by leg, from the real driven distance of each leg
 * (which includes the detour to each charger). Stops keep their planned charge target, except the
 * last, which charges for what the final leg really needs.
 */
export function batteryAlongLegs({ legsKm, stops, vehicle, chargePct, rangeKm, reservePct }) {
  const use = pctPerKm({ chargePct, rangeKm });
  let pct = chargePct;
  const timeline = [];
  legsKm.forEach((km, index) => {
    const arrivePct = pct - km * use;
    const stop = stops[index];
    if (!stop) {
      timeline.push({ arrivePct: round1(arrivePct) });
      return;
    }
    const last = index === stops.length - 1;
    // The last charge covers what the final leg needs, even a little past the usual target.
    const target = last ? (legsKm[index + 1] ?? 0) * use + reservePct : stop.leavePct;
    const leavePct = Math.min(100, Math.max(arrivePct, target));
    timeline.push({ arrivePct: round1(arrivePct), leavePct: round1(leavePct), chargeMinutes: chargeMinutes(arrivePct, leavePct, stop.plug, vehicle) });
    pct = leavePct;
  });
  return timeline;
}
