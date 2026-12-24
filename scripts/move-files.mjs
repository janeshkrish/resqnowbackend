// Moves uploaded files from the database to the bucket:
//   npm run files:move              only counts them
//   npm run files:move -- --apply   moves them; Ctrl+C stops after the current file
import "../loadEnv.js";
import { closePool, getPool } from "../db.js";
import { getFileBucket } from "../services/fileStorage.js";
import { moveFiles } from "../services/moveFiles.js";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
let stop = false;
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { stop = true; });

try {
  if (args.some((arg) => arg !== "--apply")) throw new Error("Unknown argument. The only one is --apply.");
  const bucket = getFileBucket();
  if (!bucket) throw new Error("No bucket is set, so there is nowhere to move the files to. See README.md.");
  const { moved, failed } = await moveFiles({ pool: await getPool(), bucket, apply, shouldStop: () => stop });
  if (!apply) console.log("Nothing was changed. To move them: npm run files:move -- --apply");
  else console.log(`Done: ${moved} moved, ${failed} failed.${stop ? " Stopped early; run it again to go on." : ""}`);
  if (failed) process.exitCode = 1;
} catch (error) {
  console.error(`[files:move] ${error.message}`);
  process.exitCode = 1;
} finally {
  await closePool();
}
