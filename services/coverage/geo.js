export const toPoint = (lat, lng) => {
  if (lat == null || lng == null || lat === "" || lng === "") return null;
  const point = { lat: Number(lat), lng: Number(lng) };
  // 0,0 is in the sea off Africa: it is how a phone says it does not know.
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng) || (point.lat === 0 && point.lng === 0)) return null;
  return Math.abs(point.lat) <= 90 && Math.abs(point.lng) <= 180 ? point : null;
};

/** Straight-line distance, the same formula dispatch uses. */
export function distanceKm(a, b) {
  const rad = (degrees) => (degrees * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/** Finds what is near a point without walking every item: a grid of about 11 km squares. */
export class PointIndex {
  constructor(items = [], step = 0.1) {
    this.step = step;
    this.cells = new Map();
    for (const item of items) {
      const key = this.key(item.lat, item.lng);
      if (!this.cells.has(key)) this.cells.set(key, []);
      this.cells.get(key).push(item);
    }
  }
  key(lat, lng) { return `${Math.floor(lat / this.step)}:${Math.floor(lng / this.step)}`; }
  within(point, km) {
    const reach = Math.ceil(km / (this.step * 100)) + 1;
    const row = Math.floor(point.lat / this.step), col = Math.floor(point.lng / this.step);
    const found = [];
    for (let r = row - reach; r <= row + reach; r += 1) for (let c = col - reach; c <= col + reach; c += 1) {
      for (const item of this.cells.get(`${r}:${c}`) || []) {
        const distance = distanceKm(point, item);
        if (distance <= km) found.push({ item, distance });
      }
    }
    return found.sort((a, b) => a.distance - b.distance);
  }
  nearest(point, km) { return this.within(point, km)[0] || null; }
}

/** rings: [[lng, lat], …] closed or open. Even-odd, so a hole is just another ring. */
export function insideRings(point, rings = []) {
  let hit = false;
  for (const ring of rings) for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > point.lat) !== (yj > point.lat) && point.lng < ((xj - xi) * (point.lat - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

/** OpenStreetMap gives a border as many pieces in no order: join the ends into closed rings. */
export function joinRings(ways) {
  const open = ways.map((way) => way.map(([lng, lat]) => [lng, lat])).filter((way) => way.length > 1);
  const same = (a, b) => a[0] === b[0] && a[1] === b[1];
  const rings = [];
  while (open.length) {
    let ring = open.shift();
    for (let joined = true; joined && !same(ring[0], ring.at(-1));) {
      joined = false;
      for (let i = 0; i < open.length; i += 1) {
        const way = open[i];
        if (same(ring.at(-1), way[0])) ring = ring.concat(way.slice(1));
        else if (same(ring.at(-1), way.at(-1))) ring = ring.concat([...way].reverse().slice(1));
        else if (same(ring[0], way.at(-1))) ring = way.concat(ring.slice(1));
        else if (same(ring[0], way[0])) ring = [...way].reverse().concat(ring.slice(1));
        else continue;
        open.splice(i, 1);
        joined = true;
        break;
      }
    }
    if (ring.length > 3 && same(ring[0], ring.at(-1))) rings.push(ring);
  }
  return rings;
}

/** Douglas–Peucker: the same border with fewer points (tolerance in degrees; 0.002 is about 200 m). */
export function simplifyRing(ring, tolerance = 0.002) {
  const keep = new Uint8Array(ring.length);
  const far = (from, to) => {
    const [ax, ay] = ring[from], [bx, by] = ring[to];
    const dx = bx - ax, dy = by - ay, length = dx * dx + dy * dy;
    let best = 0, index = -1;
    for (let i = from + 1; i < to; i += 1) {
      const t = length ? Math.max(0, Math.min(1, ((ring[i][0] - ax) * dx + (ring[i][1] - ay) * dy) / length)) : 0;
      const d = Math.hypot(ring[i][0] - ax - t * dx, ring[i][1] - ay - t * dy);
      if (d > best) { best = d; index = i; }
    }
    return best > tolerance ? index : -1;
  };
  const middle = Math.floor(ring.length / 2);
  keep[0] = keep[middle] = keep[ring.length - 1] = 1;
  const stack = [[0, middle], [middle, ring.length - 1]];
  while (stack.length) {
    const [from, to] = stack.pop();
    const index = far(from, to);
    if (index > 0) { keep[index] = 1; stack.push([from, index], [index, to]); }
  }
  return ring.filter((_, i) => keep[i]).map(([lng, lat]) => [Number(lng.toFixed(5)) + 0, Number(lat.toFixed(5)) + 0]);
}
