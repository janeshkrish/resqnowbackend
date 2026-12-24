import { createHash } from "node:crypto";
import { newFileKey, sha256Of } from "./fileStorage.js";

// Moves the files that are still in the database to the bucket (LOAD-021), for `npm run files:move`.
// A file leaves the database only after its copy was read back and is the same, in one UPDATE that
// also saves where the copy is. So it may be stopped at any moment, and started again later.

const STILL_HERE = "storage_key IS NULL AND content IS NOT NULL";
const BATCH = 20;
const FAILURES_IN_A_ROW = 3;

async function sameInBucket(bucket, key, content) {
  const copy = await bucket.open(key);
  if (!copy) return false;
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of copy) {
    hash.update(chunk);
    size += chunk.length;
  }
  return size === content.length && hash.digest("hex") === await sha256Of(content);
}

/** True when moved; false when the file is not in the database any more. */
async function moveOne(pool, bucket, id) {
  const [[file]] = await pool.query(`SELECT content, mimetype FROM files WHERE id = ? AND ${STILL_HERE}`, [id]);
  if (!file) return false;
  const key = newFileKey();
  const forgetCopy = () => bucket.remove(key).catch(() => {});
  try {
    await bucket.put(key, file.content, { size: file.content.length, type: file.mimetype });
    if (!await sameInBucket(bucket, key, file.content)) throw new Error("the copy in the bucket is not the same");
  } catch (error) {
    await forgetCopy();
    throw error;
  }
  // If this fails halfway the copy stays: the database may have saved its name already.
  const [saved] = await pool.query(`UPDATE files SET storage_key = ?, content = NULL WHERE id = ? AND ${STILL_HERE}`, [key, id]);
  if (saved.affectedRows) return true;
  await forgetCopy(); // Someone else moved it at the same time.
  return false;
}

/** Only counts, unless `apply` is true. `shouldStop` is asked before each file. */
export async function moveFiles({ pool, bucket, apply = false, shouldStop = () => false, log = console.log }) {
  const [[found]] = await pool.query(`SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM files WHERE ${STILL_HERE}`);
  const result = { found: Number(found.files), moved: 0, failed: 0 };
  log(`${result.found} file(s) are in the database (${(Number(found.bytes) / 1024 / 1024).toFixed(1)} MB).`);
  if (!apply) return result;

  let last = "";
  let failedInARow = 0;
  for (;;) {
    const [rows] = await pool.query(`SELECT id FROM files WHERE id > ? AND ${STILL_HERE} ORDER BY id LIMIT ${BATCH}`, [last]);
    if (!rows.length) return result;
    for (const { id } of rows) {
      if (shouldStop()) return result;
      last = id;
      try {
        if (await moveOne(pool, bucket, id)) result.moved += 1;
        failedInARow = 0;
      } catch (error) {
        result.failed += 1;
        failedInARow += 1;
        log(`File ${id} was not moved: ${error.message}`);
        if (failedInARow === FAILURES_IN_A_ROW) throw new Error("Several files in a row failed, so it stopped. The files that were not moved are still in the database.");
      }
    }
    log(`${result.moved} of ${result.found} moved.`);
  }
}
