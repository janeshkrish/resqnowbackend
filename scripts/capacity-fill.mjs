// Fills the EMPTY database of a test copy with test people, for scripts/capacity-test.mjs.
//   railway run --environment capacity-test --service resqnowbackend node scripts/capacity-fill.mjs --database resqnow_capacity
// It takes the settings of the test server from the environment and refuses when one of them is a live one.
// It never reads a .env file: on the owner's computer that is the live system.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import mysql from "mysql2/promise";
import { databaseProblem, settingsProblems } from "./capacity/safety.mjs";
import { fillDatabase } from "./capacity/testPeople.mjs";

const { values: options } = parseArgs({ options: {
  database: { type: "string", default: "" },
  technicians: { type: "string", default: "5000" },
  customers: { type: "string", default: "20000" },
  bookings: { type: "string", default: "10000" },
  accounts: { type: "string", default: "output/quality/capacity-accounts.json" },
} });
const env = process.env;

function refuse(problems) {
  console.error("Not done. Nothing was changed, because:");
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(2);
}

const problems = settingsProblems(env, { database: options.database });
if (problems.length) refuse(problems);

const connection = await mysql.createConnection({
  host: env.DB_HOST, port: Number(env.DB_PORT || 4000), user: env.DB_USER, password: env.DB_PASSWORD || "", database: env.DB_NAME, connectTimeout: 15_000,
  ...(["true", "1"].includes(String(env.DB_SSL)) ? { ssl: { rejectUnauthorized: env.DB_SSL_STRICT === "true" } } : {}),
}).catch((error) => refuse([`The database does not answer: ${error.code || error.message}`]));
try {
  const problem = await databaseProblem(async (sql, values) => (await connection.query(sql, values))[0]);
  if (problem) refuse([problem]);
  console.log(`Filling the test database "${env.DB_NAME}" on ${env.DB_HOST}. This can take a few minutes.`);
  const accounts = await fillDatabase(connection, { technicians: Number(options.technicians), customers: Number(options.customers), bookings: Number(options.bookings),
    jwtSecret: String(env.JWT_SECRET).trim(), adminSessionVersion: env.ADMIN_SESSION_VERSION || 1, say: console.log });
  fs.mkdirSync(path.dirname(path.resolve(options.accounts)), { recursive: true });
  // Sign-ins for the test people, good for one day. Only for you to read; git ignores this folder.
  fs.writeFileSync(options.accounts, JSON.stringify(accounts), { mode: 0o600 });
  console.log(`Done. The test people's sign-ins are in ${options.accounts} and work for one day.`);
} finally { await connection.end(); }
