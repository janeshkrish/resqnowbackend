// Place names out of OpenStreetMap vector tiles (OpenMapTiles layout). A whole district is under a hundred small
// files from a file server, where asking a public OpenStreetMap database for the same list takes minutes or fails.

function reader(buffer) {
  let at = 0;
  const varint = () => {
    let value = 0, scale = 1, byte;
    do {
      if (at >= buffer.length) throw new Error("The map tile could not be read");
      byte = buffer[at];
      at += 1;
      value += (byte & 127) * scale;
      scale *= 128;
    } while (byte > 127);
    return value;
  };
  return {
    more: () => at < buffer.length,
    varint,
    /** The next field: its number, and its value (a number, or the bytes it holds). */
    field() {
      const key = varint(), type = key & 7, name = Math.floor(key / 8);
      if (type === 0) return [name, varint()];
      const size = type === 2 ? varint() : type === 5 ? 4 : type === 1 ? 8 : -1;
      if (size < 0 || at + size > buffer.length) throw new Error("The map tile could not be read");
      const value = buffer.subarray(at, at + size);
      at += size;
      return [name, value];
    },
  };
}
const fieldsOf = (buffer) => { const read = reader(buffer), list = []; while (read.more()) list.push(read.field()); return list; };
const numbersOf = (buffer) => { const read = reader(buffer), list = []; while (read.more()) list.push(read.varint()); return list; };
const text = (bytes) => Buffer.from(bytes).toString("utf8");
const unzigzag = (value) => (value % 2 ? -(value + 1) / 2 : value / 2);

const tileOf = (lat, lng, z) => {
  const n = 2 ** z, rad = (lat * Math.PI) / 180;
  return { x: Math.floor(((lng + 180) / 360) * n), y: Math.floor(((1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2) * n) };
};
const pointOf = (x, y, z) => ({ lat: (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI, lng: (x / 2 ** z) * 360 - 180 });

/** Every tile of the rectangle around a border. */
export function tilesFor(rings, z) {
  let west = Infinity, east = -Infinity, south = Infinity, north = -Infinity;
  for (const ring of rings) for (const [lng, lat] of ring) { west = Math.min(west, lng); east = Math.max(east, lng); south = Math.min(south, lat); north = Math.max(north, lat); }
  const from = tileOf(north, west, z), to = tileOf(south, east, z);
  const list = [];
  for (let x = from.x; x <= to.x; x += 1) for (let y = from.y; y <= to.y; y += 1) list.push({ x, y, z });
  return list;
}

/** The named places in one tile: OpenStreetMap's own number for each, its name, kind and point. */
export function placesInTile(buffer, { x, y, z }) {
  const found = [];
  for (const [field, layer] of fieldsOf(buffer)) {
    if (field !== 3 || typeof layer === "number") continue;
    const parts = fieldsOf(layer), all = (n) => parts.filter(([key]) => key === n).map(([, value]) => value);
    if (text(all(1)[0] ?? []) !== "place") continue;
    const keys = all(3).map(text), extent = all(5)[0] ?? 4096;
    const values = all(4).map((value) => { const [first] = fieldsOf(value); return first && first[0] === 1 ? text(first[1]) : null; });
    for (const feature of all(2)) {
      const own = new Map(fieldsOf(feature));
      const id = own.get(1), geometry = numbersOf(own.get(4) ?? []), tags = numbersOf(own.get(2) ?? []);
      // The last digit of the number says what it is in OpenStreetMap: 1 is a single point, which is what a place is.
      if (own.get(3) !== 1 || geometry.length < 3 || !id || id % 10 !== 1) continue;
      const about = {};
      for (let i = 0; i + 1 < tags.length; i += 2) about[keys[tags[i]]] = values[tags[i + 1]];
      found.push({ id: Math.floor(id / 10), kind: about.class, name: about["name:en"] || about["name:latin"] || about.name || "", ...pointOf(x + unzigzag(geometry[1]) / extent, y + unzigzag(geometry[2]) / extent, z) });
    }
  }
  return found;
}
