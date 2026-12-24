// What the capacity test refuses to touch. The live system has real customers, real technicians and live
// payment keys, so everything here answers "why not?": a reason in plain words, or null when it is safe.

/** The live server, its older addresses, and the live website. */
export const LIVE_HOSTS = ["resqnowbackend-production-c392.up.railway.app", "resqnowbackend.up.railway.app", "resqnowbackend.onrender.com", "resqnow.org", "www.resqnow.org"];
/** The test's own people have an email address that can never exist (".invalid" is reserved for that). */
export const TEST_EMAIL_DOMAIN = "capacity.invalid";
/** A new database has the admin and perhaps a tester or two. More than this is somebody's real data. */
export const REAL_PEOPLE_ALLOWED = 5;

/** Settings that let the server send something, or that cost money for each use. Empty on the test copy. */
export const MUST_BE_EMPTY = {
  RESEND_API_KEY: "it sends emails",
  FIREBASE_SERVICE_ACCOUNT: "it sends push alerts",
  FIREBASE_SERVICE_ACCOUNT_JSON: "it sends push alerts",
  FIREBASE_SERVICE_ACCOUNT_BASE64: "it sends push alerts",
  FIREBASE_PROJECT_ID: "it sends push alerts",
  FIREBASE_CLIENT_EMAIL: "it sends push alerts",
  FIREBASE_PRIVATE_KEY: "it sends push alerts",
  GOOGLE_APPLICATION_CREDENTIALS: "it sends push alerts",
  TOMTOM_API_KEY: "every use counts against your map plan",
  GOOGLE_PLACES_API_KEY: "every use costs money",
  GOOGLE_TTS_API_KEY: "every use costs money",
  SARVAM_API_KEY: "every use costs money",
  ANTHROPIC_API_KEY: "every use costs money",
  FUEL_PRICE_API_KEY: "every use counts against your plan",
  OSRM_CAR_ROUTE_URL: "the free public map server must not be flooded",
  OSRM_TWO_WHEELER_ROUTE_URL: "the free public map server must not be flooded",
  OSRM_COMMERCIAL_ROUTE_URL: "the free public map server must not be flooded",
};

/** An address where nothing answers: the server then uses the straight-line distance. */
export const NOWHERE = "http://127.0.0.1:9";

const text = (value) => String(value ?? "").trim();
const saysProduction = (value) => /prod/i.test(text(value));

function hostOf(value) {
  try { return new URL(text(value)).hostname.toLowerCase().replace(/\.+$/, ""); } catch { return ""; }
}

const isLiveHost = (host) => LIVE_HOSTS.includes(host) || saysProduction(host);
const isThisComputer = (host) => ["localhost", "127.0.0.1", "[::1]"].includes(host);

/** Why this server may not be tested, judged by its address alone. Nothing is sent to it before this. */
export function targetProblem(target, confirmed) {
  let url;
  try { url = new URL(text(target)); } catch { return `"${text(target)}" is not a web address. Example: https://resqnowbackend-capacity-test.up.railway.app`; }
  const host = hostOf(target);
  if (isLiveHost(host)) return `${host} is the live server, or is named like it. This test never runs against it.`;
  if (url.username || url.password) return "The address must not contain a user name or password.";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isThisComputer(host))) return "The address must start with https://";
  const repeated = text(confirmed).toLowerCase();
  if (repeated !== host && hostOf(repeated) !== host) {
    return `To be sure, repeat the name of the test server: --i-am-sure-this-is-staging ${host}`;
  }
  return null;
}

/** Why this server may not be tested, judged by its own answer to /ready. */
export function readyProblem(status, answer) {
  const mode = answer?.payments?.mode;
  if (typeof mode !== "string") return "The server's /ready answer does not look like ResQNow. Check the address.";
  if (!["test", "unknown", "missing"].includes(mode)) return `This server uses ${mode.toUpperCase()} payment keys, so it can move real money. Change RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET first.`;
  if (answer?.push?.configured !== false) return "This server can send push alerts to phones. Empty its FIREBASE_ settings first.";
  if (status !== 200 || answer?.ok !== true) return `The server is not ready yet: ${answer?.database?.lastError || answer?.redis?.error || answer?.dispatch?.error || `/ready answered ${status}`}`;
  return null;
}

/** Everything in the server's settings that makes it unsafe to fill its database with test people. */
export function settingsProblems(env, { database } = {}) {
  const problems = [];
  const say = (message) => problems.push(message);

  for (const name of ["NODE_ENV", "RAILWAY_ENVIRONMENT_NAME", "RAILWAY_ENVIRONMENT"]) {
    if (saysProduction(env[name])) say(`${name} is "${text(env[name])}": these are the settings of the live server.`);
  }
  if (text(env.RENDER) || text(env.RENDER_EXTERNAL_URL)) say("RENDER settings are present: this is a hosted live server.");
  for (const name of ["BACKEND_PUBLIC_URL", "BACKEND_URL", "GOOGLE_CALLBACK_URL"]) {
    if (isLiveHost(hostOf(env[name]))) say(`${name} still points to the live server.`);
  }

  if (/^rzp_live_/i.test(text(env.RAZORPAY_KEY_ID))) say("RAZORPAY_KEY_ID is a LIVE payment key. Use a test key (rzp_test_…).");
  for (const [name, why] of Object.entries(MUST_BE_EMPTY)) if (text(env[name])) say(`${name} must be empty: ${why}.`);
  if (hostOf(env.OSRM_ROUTE_URL || env.OSRM_URL) !== "127.0.0.1") say(`OSRM_ROUTE_URL must be ${NOWHERE}, so the free public map server is not flooded.`);
  if (text(env.COVERAGE_JOBS_ENABLED).toLowerCase() !== "false") say("COVERAGE_JOBS_ENABLED must be false, so free public map services are not flooded.");

  const redis = hostOf(env.REDIS_URL);
  if (!(isThisComputer(redis) || redis.endsWith(".railway.internal"))) {
    say("REDIS_URL must be the test copy's own Redis (…railway.internal). With the live one, this server would take live bookings out of the queue.");
  }

  const name = text(env.DB_NAME);
  for (const key of ["DB_HOST", "DB_USER", "DB_NAME", "JWT_SECRET"]) if (!text(env[key])) say(`${key} is missing.`);
  if (name && !/capacity|staging/i.test(name)) say(`The database is called "${name}". Its name must contain "capacity" or "staging", so it can never be the live one.`);
  if (name !== text(database)) say(`To be sure, repeat the name of the test database: --database ${name || "<name>"}`);
  if (text(env.DB_MIGRATION_MODE).toLowerCase() !== "off") say('DB_MIGRATION_MODE must be "off", so the server uses exactly this database.');
  return problems;
}

/** Why this database may not be filled, judged by what is in it. `query` returns rows; it only reads. */
export async function databaseProblem(query) {
  const ours = `%@${TEST_EMAIL_DOMAIN}`;
  const count = async (sql, values = []) => Number((await query(sql, values))[0]?.n ?? 0);
  let people;
  try {
    people = await count("SELECT COUNT(*) AS n FROM users WHERE email IS NULL OR email NOT LIKE ?", [ours]) +
      await count("SELECT COUNT(*) AS n FROM technicians WHERE email NOT LIKE ?", [ours]);
  } catch (error) {
    if (error?.code !== "ER_NO_SUCH_TABLE") throw error;
    return "The database has no ResQNow tables yet. Start the test server once (it makes them), then try again.";
  }
  if (people > REAL_PEOPLE_ALLOWED) return `This database already holds ${people} real people. Only an empty test database may be filled.`;
  const paid = await count("SELECT COUNT(*) AS n FROM payments WHERE razorpay_payment_id IS NOT NULL");
  return paid > 0 ? `This database holds ${paid} real online payments. Only an empty test database may be filled.` : null;
}
