import { readFileSync } from "node:fs";
import mysql from "mysql2/promise";
import { TABLES } from "../../models/schema/index.js";

// The tables a refund touches, built from the real schema. CI runs on its disposable MySQL
// (APP_ANALYTICS_TEST_DB=1); without one, the same tests run on Node's built-in SQLite, which
// keeps the parts that matter here: unique keys, column lengths, DECIMALs as text, one writer at a time.
const NAMES = ["technicians", "service_requests", "payments", "technician_wallets", "wallet_transactions", "payment_refunds"];
const INDEXES = [
  "CREATE UNIQUE INDEX uniq_payment_refunds_idempotency_key ON payment_refunds (idempotency_key)",
  "CREATE INDEX idx_payment_refunds_payment ON payment_refunds (payment_id)",
  "CREATE UNIQUE INDEX uniq_wallet_transactions_idempotency_key ON wallet_transactions (idempotency_key)",
];
const withoutForeignKeys = (sql) => sql.replace(/,\s*FOREIGN KEY[^,)]*\([^)]*\)\s*REFERENCES[^,)]*\([^)]*\)(\s*ON DELETE [A-Z ]+)?/gi, "");

/** The columns the server adds to a table when it starts, on top of its CREATE TABLE. */
const bootstrap = readFileSync(new URL("../../models/bootstrap.js", import.meta.url), "utf8");
const addedColumns = (name) => [...bootstrap.matchAll(/addColumnIfNotExists\(p, '(\w+)', (["'`])(.*?)\2\)/g)].filter((match) => match[1] === name).map((match) => match[3]);

async function realDatabase(NAMES) {
  const { createDisposableDatabase } = await import("./appAnalyticsDatabase.mjs");
  const database = await createDisposableDatabase();
  await database.pool.query("DROP TABLE technicians, users");
  for (const name of NAMES) {
    await database.pool.query(withoutForeignKeys(TABLES[name]));
    for (const column of addedColumns(name)) {
      await database.pool.query(`ALTER TABLE ${name} ADD COLUMN ${column}`).catch((error) => { if (error.code !== "ER_DUP_FIELDNAME") throw error; });
    }
  }
  for (const index of INDEXES) await database.pool.query(index);
  const driver = mysql.createPool({ ...database.config, dateStrings: false, connectionLimit: 20 });
  return { driver, kind: "mysql", close: async () => { await driver.end(); await database.close(); } };
}

const stamp = (date) => date.toISOString().slice(0, 19).replace("T", " ");

function columnsOf(name) {
  const body = TABLES[name].slice(TABLES[name].indexOf("(") + 1);
  const seen = new Set();
  return [...body.split("\n").map((line) => line.trim().replace(/,$/, "")), ...addedColumns(name)].flatMap((line) => {
    const column = line.match(/^([a-z_]+) (CHAR|VARCHAR|DECIMAL|JSON|TIMESTAMP|DATETIME|BOOLEAN|TINYINT|INT|TEXT|FLOAT|ENUM|LONGBLOB)\b(?:\((\d+))?/);
    if (!column || seen.has(column[1])) return [];
    seen.add(column[1]);
    const [, id, type, size] = column;
    const fallback = line.match(/DEFAULT ('[^']*'|CURRENT_TIMESTAMP|TRUE|FALSE|[\d.]+)/)?.[1];
    return [{ id, type, sql: [id, id === "id" ? "PRIMARY KEY" : "", / UNIQUE\b/.test(line) ? "UNIQUE" : "", fallback ? `DEFAULT ${fallback}` : "",
      /CHAR/.test(type) ? `CHECK (${id} IS NULL OR length(${id}) <= ${size})` : ""].filter(Boolean).join(" ") }];
  });
}

const translate = (sql) => sql
  .replace(/\s+FOR UPDATE\s*$/i, "")
  .replace(/NOW\(\) - INTERVAL (\d+) (MINUTE|HOUR)/g, (_, n, unit) => `datetime('now', '-${n} ${unit.toLowerCase()}s')`)
  .replace(/TIMESTAMPDIFF\(SECOND, ([\w.]+), NOW\(\)\)/g, "(strftime('%s', 'now') - strftime('%s', $1))")
  .replace(/DATE_SUB\(NOW\(\), INTERVAL \? MINUTE\)/g, "datetime('now', '-' || ? || ' minutes')")
  .replace(/LEFT\((\w+), (\d+)\)/g, "substr($1, 1, $2)")
  .replace(/NOW\((?:3)?\)/g, "datetime('now')");

async function builtInDatabase(NAMES) {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(":memory:");
  const decimals = new Set();
  const json = new Set();
  for (const name of NAMES) {
    const columns = columnsOf(name);
    for (const column of columns) { if (column.type === "DECIMAL") decimals.add(column.id); if (column.type === "JSON") json.add(column.id); }
    database.exec(`CREATE TABLE ${name} (${columns.map((column) => column.sql).join(", ")})`);
  }
  for (const index of INDEXES) database.exec(index);

  const run = async (sql, args = []) => {
    const values = args.map((value) => {
      if (value === undefined) throw new TypeError("Bind parameters must not contain undefined.");
      return value instanceof Date ? stamp(value) : typeof value === "boolean" ? Number(value) : value;
    });
    try {
      const statement = database.prepare(translate(sql));
      if (!/^\s*SELECT/i.test(sql)) return [{ affectedRows: Number(statement.run(...values).changes) }];
      return [statement.all(...values).map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
        value == null ? value : decimals.has(key) ? Number(value).toFixed(2) : json.has(key) ? JSON.parse(value) : value])))];
    } catch (error) {
      if (/UNIQUE constraint/.test(error.message)) throw Object.assign(error, { code: "ER_DUP_ENTRY", errno: 1062 });
      if (/CHECK constraint/.test(error.message)) throw Object.assign(error, { code: "ER_DATA_TOO_LONG", errno: 1406 });
      throw error;
    }
  };
  // One transaction at a time, as MySQL's row lock on the payment does for refunds of one payment.
  let tail = Promise.resolve();
  const turn = async () => { let done; const before = tail; tail = new Promise((resolve) => { done = resolve; }); await before; return done; };
  const alone = async (sql, args) => { const done = await turn(); try { return await run(sql, args); } finally { done(); } };
  const driver = {
    query: alone, execute: alone, end: async () => {},
    getConnection: async () => {
      let done = null;
      const finish = (sql) => async () => { if (!done) return; database.exec(sql); done(); done = null; };
      return { query: run, execute: run, beginTransaction: async () => { done = await turn(); database.exec("BEGIN"); },
        commit: finish("COMMIT"), rollback: finish("ROLLBACK"), release: () => { done?.(); done = null; } };
    },
  };
  return { driver, kind: "sqlite", close: async () => database.close() };
}

/** `more`: other tables of the real schema a test needs besides these. */
export const createRefundDatabase = ({ more = [] } = {}) => {
  const names = [...NAMES, ...more];
  return process.env.APP_ANALYTICS_TEST_DB === "1" ? realDatabase(names) : builtInDatabase(names);
};
export { NAMES as REFUND_TABLES };
