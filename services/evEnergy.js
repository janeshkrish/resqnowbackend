// Battery used along a route, for the EV trip check.
//
// The base rate is the driver's own: the range their dashboard shows at their charge now. On top
// of that, TomTom's elevation data adds the energy to climb each hill and gives some back on the
// way down. Climbing takes energy in proportion to the vehicle's weight, which no live source
// publishes for Indian EVs, so the weight is estimated from the vehicle type and battery size
// (see below) and the result is labelled as an estimate in the app.

const G = 9.81;
const J_PER_KWH = 3.6e6;

// Kerb weight from battery size, fitted to Indian EVs' published kerb weights (Tiago EV 24 kWh
// ~1,150 kg, Nexon EV 30 kWh ~1,400 kg, XUV400 39 kWh ~1,580 kg, ZS EV 50 kWh ~1,620 kg,
// Atto 3 60 kWh ~1,750 kg; Ather 450X 3.7 kWh ~111 kg, Ola S1 Pro 4 kWh ~125 kg, iQube 3.4 kWh
// ~118 kg), plus the people on board.
const WEIGHT = {
  car: { baseKg: 900, kgPerKWh: 15, loadKg: 150 },
  'two-wheeler': { baseKg: 100, kgPerKWh: 5, loadKg: 75 },
};

// Share of battery energy that becomes height going up, and of height energy recovered coming
// down: the values TomTom's own routing documentation gives for an electric car
// (7.0 kWh and 3.8 kWh per 1,000 m for 1,900 kg).
const UPHILL_EFFICIENCY = 0.74;
const DOWNHILL_EFFICIENCY = 0.73;

/** Estimated weight on the road, in kg, for a vehicle of this type and battery size. */
export function estimateWeightKg({ kind, batteryKWh }) {
  const w = WEIGHT[kind] || WEIGHT.car;
  return Math.round(w.baseKg + w.kgPerKWh * (batteryKWh || 0) + w.loadKg);
}

/**
 * TomTom's consumption-model numbers for this trip: the flat rate from the dashboard, and the
 * energy per 1,000 m climbed and recovered per 1,000 m descended.
 */
export function energyModel({ chargePct, rangeKm, vehicle }) {
  const flatKWhPer100Km = (vehicle.batteryKWh * (chargePct / 100) / rangeKm) * 100;
  const liftKWh = (estimateWeightKg(vehicle) * G * 1000) / J_PER_KWH;
  return {
    flatKWhPer100Km: round3(flatKWhPer100Km),
    weightKg: estimateWeightKg(vehicle),
    uphillEfficiency: UPHILL_EFFICIENCY,
    downhillEfficiency: DOWNHILL_EFFICIENCY,
    climbKWhPer1000m: round3(liftKWh / UPHILL_EFFICIENCY),
    descentKWhPer1000m: round3(liftKWh * DOWNHILL_EFFICIENCY),
  };
}

const round3 = (value) => Math.round(value * 1000) / 1000;

/** Battery % used from the start to each km, at the dashboard's flat rate. */
export function flatProfile(use, routeKm) {
  return {
    hills: false,
    pctAt: (km) => Math.max(0, km) * use,
    totalPct: routeKm * use,
    /** The km where `budgetPct` more battery has been used after `fromKm`. */
    kmAfter: (fromKm, budgetPct) => fromKm + Math.max(0, budgetPct) / use,
  };
}

/**
 * Battery % used from the start to each km, from TomTom's per-point consumption
 * (`progress[]` with `distanceInMeters` and `batteryConsumptionInkWh`). TomTom's values may be
 * running totals or per-point amounts; whichever adds up to the route total is used. Null when
 * the figures don't add up, so the caller can fall back to the flat rate.
 */
export function profileFromProgress({ progress, totalKWh, batteryKWh, routeKm }) {
  const rows = (Array.isArray(progress) ? progress : [])
    .filter((row) => Number.isFinite(row?.distanceInMeters) && Number.isFinite(row?.batteryConsumptionInkWh))
    .map((row) => ({ km: row.distanceInMeters / 1000, kwh: row.batteryConsumptionInkWh }))
    .sort((a, b) => a.km - b.km);
  if (rows.length < 2 || !Number.isFinite(totalKWh) || !(batteryKWh > 0)) return null;
  const close = (a, b) => Math.abs(a - b) <= Math.max(0.05, Math.abs(b) * 0.02);
  let running;
  if (close(rows[rows.length - 1].kwh, totalKWh)) {
    running = rows.map((row) => row.kwh);
  } else {
    let sum = 0;
    running = rows.map((row) => (sum += row.kwh));
    if (!close(sum, totalKWh)) return null;
  }
  const kms = [0, ...rows.map((row) => row.km)];
  const pcts = [0, ...running.map((kwh) => (kwh / batteryKWh) * 100)];
  if (kms[1] === 0) { kms.shift(); pcts.shift(); }

  const pctAt = (km) => {
    if (km <= kms[0]) return pcts[0];
    for (let i = 1; i < kms.length; i += 1) {
      if (km <= kms[i]) {
        const span = kms[i] - kms[i - 1];
        return span > 0 ? pcts[i - 1] + ((pcts[i] - pcts[i - 1]) * (km - kms[i - 1])) / span : pcts[i];
      }
    }
    // Past the last point (rounding at the very end): carry on at the last stretch's rate.
    const n = kms.length - 1;
    const rate = (pcts[n] - pcts[n - 1]) / ((kms[n] - kms[n - 1]) || 1);
    return pcts[n] + Math.max(0, rate) * (km - kms[n]);
  };
  const end = Math.max(routeKm, kms[kms.length - 1]);
  return {
    hills: true,
    pctAt,
    totalPct: pctAt(routeKm),
    kmAfter: (fromKm, budgetPct) => {
      const start = pctAt(fromKm);
      if (budgetPct <= 0) return fromKm;
      let prevKm = fromKm;
      let prevUsed = 0;
      for (let i = 0; i < kms.length; i += 1) {
        if (kms[i] <= fromKm) continue;
        const used = pcts[i] - start;
        if (used >= budgetPct) {
          const step = used - prevUsed;
          return step > 0 ? prevKm + ((kms[i] - prevKm) * (budgetPct - prevUsed)) / step : kms[i];
        }
        prevKm = kms[i];
        prevUsed = used;
      }
      // Never used up on the route: it lasts past the end.
      const n = kms.length - 1;
      const rate = (pcts[n] - pcts[Math.max(0, n - 1)]) / ((kms[n] - kms[Math.max(0, n - 1)]) || 1);
      return rate > 0 ? end + (budgetPct - prevUsed) / rate : Infinity;
    },
  };
}
