// Writes the lessons from "Help Thozhan learn" to a file, for retraining Thozhan's own model:
//   npm run voice:lessons -- <file outside the project>
// It only reads the database. Delete the file as soon as the model is trained: customers are promised that turning
// the switch off deletes what was saved, and a forgotten copy would break that promise.
import "../loadEnv.js";
import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { relative, resolve, isAbsolute } from "node:path";
import mysql from "mysql2/promise";
import { exportLessons } from "../services/voiceLessons.js";

const file = process.argv[2] && resolve(process.argv[2]);
const inside = file && relative(resolve(import.meta.dirname, "../.."), file);
if (!file || (!inside.startsWith("..") && !isAbsolute(inside))) {
  console.error("Say where to write the lessons: a file outside the project folder, so it can never be committed.");
  process.exit(1);
}
const connection = await mysql.createConnection({
  host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 4000), user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, database: process.env.DB_NAME, connectTimeout: 15000,
  ...(process.env.DB_SSL === "true" || process.env.DB_SSL === "1" ? { ssl: { rejectUnauthorized: process.env.DB_SSL_STRICT === "true" } } : {}),
});
try {
  const out = createWriteStream(file, { encoding: "utf8", mode: 0o600 });
  const { talks, lessons } = await exportLessons(connection, (line) => out.write(line));
  out.end();
  await once(out, "finish");
  console.log(`${lessons} lessons from ${talks} conversations. Delete the file once the model is trained.`);
} finally { await connection.end(); }
