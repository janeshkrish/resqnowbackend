// A tracking map asks for the way to the customer again every few seconds while the technician drives. As
// long as they are on the road that was found, the rest of it is the answer, and no map service is asked.
const ON_ROUTE_KM = 0.035; // GPS in a street is this far off

/** What is left of `route` ({ distanceMeters, durationSeconds, coordinates }) from this point on, or null when it is not on the route. */
export function restOfRoute(route, from) {
  const line = route?.coordinates || [];
  const kmPerLng = 111.32 * Math.cos((from.lat * Math.PI) / 180);
  const flat = ([lng, lat]) => [(lng - from.lng) * kmPerLng, (lat - from.lat) * 110.57];
  let best = null, total = 0;
  for (let i = 1; i < line.length; i += 1) {
    const [ax, ay] = flat(line[i - 1]), [bx, by] = flat(line[i]);
    const dx = bx - ax, dy = by - ay, length = Math.hypot(dx, dy);
    const part = length ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / (length * length))) : 0;
    const off = Math.hypot(ax + part * dx, ay + part * dy);
    if (off <= ON_ROUTE_KM && (!best || off < best.off)) best = { off, i, part, driven: total + part * length };
    total += length;
  }
  if (!best) return null;
  const share = 1 - best.driven / total;
  const between = (a, b, part) => [0, 1].map((axis) => Number((a[axis] + (b[axis] - a[axis]) * part).toFixed(6)));
  const coordinates = [between(line[best.i - 1], line[best.i], best.part), ...line.slice(best.i)];
  // The app draws a route only from three points up; on the last straight piece the middle is added.
  if (coordinates.length === 2) coordinates.splice(1, 0, between(coordinates[0], coordinates[1], 0.5));
  const distanceMeters = route.distanceMeters * share;
  return distanceMeters >= 1 ? { ...route, distanceMeters, durationSeconds: Math.max(1, route.durationSeconds * share), coordinates } : null;
}
