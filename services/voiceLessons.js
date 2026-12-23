// Turns saved conversations ("Help Thozhan learn") into lessons for Thozhan's own model: what was said, what it was
// said to, and what the customer finally sent. Nothing in a lesson says who the customer is.

const parsed = (value) => (typeof value === "string" ? JSON.parse(value) : value ?? null);

/**
 * One lesson per sentence of a conversation whose form was sent.
 *   ready: true  → Thozhan's reading and the sent form agree, so it can be taught as it is
 *   ready: false → Thozhan missed it, or the form says something else: a person looks at it first
 */
export function lessonsFrom(row, talk) {
  const sent = parsed(row.confirmed), turns = parsed(row.turns);
  if (!sent?.service || !Array.isArray(turns)) return [];
  const service = parsed(row.understood)?.service;
  return turns.flatMap((turn) => {
    if (!turn?.said || !["understood", "ai", "missed"].includes(turn.result)) return [];
    const said = [turn.said, turn.heardAs].filter(Boolean);
    if (turn.asked === "start") return said.map((text) => ({ talk, asked: "", said: text, answer: sent.service, ready: turn.result !== "missed" && service === sent.service }));
    const answer = sent.answers?.[turn.asked];
    if (answer === undefined || Array.isArray(answer)) return [];
    const read = Array.isArray(turn.value) ? turn.value[0] : turn.value;
    return said.map((text) => ({ talk, asked: `${sent.service}.${turn.asked}`, said: text, answer, ready: turn.result !== "missed" && read === answer }));
  });
}

/** Every lesson there is, a page at a time, in no telling order. */
export async function exportLessons(db, write, { page = 500 } = {}) {
  let last = "", talks = 0, lessons = 0;
  for (;;) {
    const [rows] = await db.query("SELECT id, turns, understood, confirmed FROM voice_learning_conversations WHERE confirmed IS NOT NULL AND id > ? ORDER BY id LIMIT ?", [last, page]);
    for (const row of rows) {
      const made = lessonsFrom(row, ++talks);
      for (const lesson of made) write(`${JSON.stringify(lesson)}\n`);
      lessons += made.length;
      last = row.id;
    }
    if (rows.length < page) return { talks, lessons };
  }
}
