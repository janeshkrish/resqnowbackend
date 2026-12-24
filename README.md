# ResQNow Backend

ResQNow Backend is the Node.js and Express API service for the ResQNow roadside assistance platform. It powers customer authentication, technician onboarding, service request dispatch, pricing, payments, invoices, notifications, marketplace finance workflows, location utilities, and administrative operations.

This repository contains only the backend API, database bootstrap logic, workers, services, controllers, routes, migration scripts, and operational utilities. The React/Vite frontend lives in the separate `resqnowfrontend` repository.

## Proprietary Notice

This project is proprietary and confidential. Unauthorized copying, modification, redistribution, commercial usage, reproduction, or publication of this repository or any part of its codebase is strictly prohibited.

Forking, downloading, cloning, redistributing, sublicensing, reselling, or reusing any part of the codebase without explicit written permission from the owner is not allowed. The code is provided only for authorized review and demonstration purposes. Any unauthorized access, use, distribution, or reproduction may result in legal action.

## Features

- JWT authentication for users, technicians, and admins.
- Google OAuth URL and callback flow.
- OTP-based user authentication.
- Technician registration, login, profile, availability, location, settings, verification, approval, rejection, and audit history.
- Technician fleet vehicle and employee/team management.
- Service request creation, matching, assignment, cancellation, technician status updates, timeline events, invoices, and towing workflow validation.
- Queue-backed dispatch workflow with BullMQ and Redis.
- Real-time customer, technician, and admin updates through Socket.IO and selected server-sent notification streams.
- Razorpay orders, confirmations, subscriptions, registration payments, dues, cash payment settlement, refunds, diagnostics, and webhooks.
- Platform pricing, technician pricing normalization, towing estimates, and route-aware pricing support.
- Marketplace wallets, withdrawal requests, payouts, payout allocations, refunds, and finance audit workflows.
- Admin dashboard, analytics, command center, notifications, complaints, payments, payouts, users, technicians, and email templates.
- Public APIs for platform stats, contact form, Android APK availability, location search, reverse geocoding, and route calculation.
- Firebase Admin-based push notification delivery.
- Email delivery through Resend and SMTP-compatible configuration.
- Database schema assurance at startup and migration SQL scripts for operational changes.
- Health and readiness probes for deployment platforms.

## Tech Stack

- Node.js with ECMAScript modules
- Express 4
- MySQL/TiDB through `mysql2`
- Socket.IO
- BullMQ and Redis
- Razorpay Node SDK
- Firebase Admin SDK
- Google Auth Library
- Resend and Nodemailer-compatible email configuration
- PDFKit for invoices
- Axios for provider integrations
- Native Node test runner
- Docker-compatible deployment

## Folder Structure

```text
resqnowbackend/
  config/                 # Environment validation, CORS, URL, OAuth callback helpers
  controllers/            # Admin, analytics, complaints, finance, notifications, requests
  middleware/             # Auth and admin access middleware
  models/                 # Canonical table schemas, relationships, UUID persistence and migrations
  public/                 # Publicly served downloads and static files
  repositories/           # Data access helpers for marketplace and finance domains
  routes/                 # Express route modules
  scripts/                # Build check, email smoke test, SQL migrations
  services/               # Dispatch, pricing, notification, mail, wallet, route, invoice services
  tests/                  # Node test runner suites
  uploads/                # Runtime uploads, should not contain production customer data in git
  utils/                  # Utility helpers
  workers/                # Dispatch worker process
  db.js                   # MySQL pool and compatibility exports for model bootstraps
  index.js                # Express app bootstrap, middleware, routes, health checks, startup
  loadEnv.js              # Environment file loader
  schema.sql              # Pointer to the canonical models/schema definitions
```

## Prerequisites

- Node.js 18 or newer.
- npm 9 or newer.
- MySQL-compatible database, preferably TiDB or MySQL 8.
- Redis for queue-backed dispatch in production.
- Razorpay account and webhook configuration.
- Google OAuth client.
- Firebase project/service account for push notifications.
- Email provider credentials for Resend and/or SMTP.
- A deployed frontend URL for CORS and OAuth redirects.

## Installation

```bash
git clone https://github.com/janeshkrish/resqnowbackend.git
cd resqnowbackend
npm install
```

Create a local environment file from the example:

```bash
cp .env.example .env
```

On Windows PowerShell:

```powershell
Copy-Item .env.example .env
```

Update `.env` with local, staging, or production values before starting the server.

## Environment Variables

### Required

| Variable | Description |
| --- | --- |
| `DB_HOST` | MySQL/TiDB host. |
| `DB_PORT` | Database port, commonly `4000` for TiDB or `3306` for MySQL. |
| `DB_USER` | Database user. |
| `DB_PASSWORD` | Database password. |
| `DB_NAME` | Database name. |
| `DB_SSL` | Set `true` for managed cloud databases that require SSL. |
| `JWT_SECRET` | Long random secret used to sign user, technician, and admin JWTs. |
| `ADMIN_EMAIL` | Admin login email. |
| `ADMIN_PASSWORD_HASH` | bcrypt hash (cost 10 or more) of the admin password. Create it with `npm run admin:hash-password`. Without it, admin sign-in is disabled; the rest of the API keeps working. The old plaintext `ADMIN_PASSWORD` is ignored; remove it. |
| `ADMIN_SESSION_VERSION` | Optional, default `1`. Raise it (for example to `2`) to sign every admin out immediately, including live dashboard sockets. Admin tokens last 8 hours. |
| `EMAIL_USER` | Email sender/auth user. |
| `EMAIL_PASS` | Email password or provider credential. |
| `SMTP_HOST` | SMTP host. |
| `SMTP_PORT` | SMTP port. |
| `SMTP_TLS_REJECT_UNAUTHORIZED` | Must be `true` or `false`. Use `true` in production. |
| `RAZORPAY_KEY_ID` | Razorpay key ID. |
| `RAZORPAY_KEY_SECRET` | Razorpay secret. Never expose to frontend. |
| `GOOGLE_CLIENT_ID` | Google OAuth client ID. |
| `GOOGLE_CLIENT_SECRET` | Google OAuth client secret. |
| `GOOGLE_CALLBACK_URL` | Must match `<BACKEND_PUBLIC_URL>/auth/google/callback`. |
| `FRONTEND_URL` | Frontend origin used for redirects and CORS. |

### Recommended Production Variables

| Variable | Description |
| --- | --- |
| `NODE_ENV` | Set to `production`. |
| `PORT` | API port. Defaults to `5000` in code. |
| `DB_SSL_STRICT` | Set `true` when the database certificate chain is trusted and should be enforced. |
| `BACKEND_URL` | Public backend URL. |
| `BACKEND_PUBLIC_URL` | Public backend URL used for OAuth callback and logs. |
| `FRONTEND_PUBLIC_URL` | Public frontend URL. |
| `CORS_ALLOWED_ORIGINS` | Comma-separated frontend/admin origins. |
| `REDIS_URL` | Required for queue-backed dispatch in production. |
| `RAZORPAY_WEBHOOK_SECRET` | Razorpay webhook signing secret. |
| `RESEND_API_KEY` | Resend API key for HTTP email delivery. |
| `EMAIL_FROM` | Email sender display value, for example `ResQNow <no-reply@example.com>`. |
| `CONTACT_RECEIVER_EMAIL` | Recipient for public contact form submissions. |
| `FIREBASE_PROJECT_ID` | Firebase project ID. |
| `FIREBASE_CLIENT_EMAIL` | Firebase service account email. |
| `FIREBASE_PRIVATE_KEY` | Firebase service account private key with escaped newlines. |

### Optional Operational Variables

| Variable | Default | Description |
| --- | --- | --- |
| `DISPATCH_WORKER_MODE` | `process` | Where matching runs: `process` (a process of its own, which the API starts and watches), `inline` (inside the API; the default when `NODE_ENV=test`) or `off`. |
| `DISPATCH_WORKER_EMBEDDED` | `true` | Set `false` on the API when a separate worker service runs the matching (same as mode `off`). |
| `DISPATCH_WORKER_DB_POOL_SIZE` | `10` | Database connections of the worker process, on top of the API's own `DB_POOL_SIZE`. |
| `DISPATCH_WORKER_CONCURRENCY` | `16` | Dispatch queue worker concurrency. |
| `DISPATCH_OFFER_TIMEOUT_MS` | `25000` | How long technicians have to accept an offer. All eligible technicians get it at once; when nobody accepts, the search goes on. |
| `DISPATCH_BROADCAST_LIMIT` | `25` | How many eligible technicians, nearest first, get one round of offers at once. |
| `DISPATCH_ASK_TIMES` | `3` | How often one technician gets the same job offered in one search when they do not answer. Someone who declined is not asked again. |
| `TECHNICIAN_CANCEL_REDISPATCH_SECONDS` | `60` | A technician who cancels within this many seconds of accepting gives the job back and the other technicians are asked again; later, the request is cancelled. With a reason (`reason`), a technician can hand the job over at any time until the work starts. |
| `DISPATCH_RETRY_DELAY_MS` | `1500` | Delay between dispatch retries. |
| `DISPATCH_MAX_RETRIES` | `40` | Maximum dispatch retry count. |
| `DISPATCH_ETA_MATRIX_LIMIT` | `25` | Candidate limit for ETA matrix usage. |
| `TECHNICIAN_ACTIVITY_MONITOR_ENABLED` | `true` | Enables technician activity monitoring. |
| `TECHNICIAN_ACTIVITY_MONITOR_INTERVAL_MS` | `300000` | Activity monitor interval. |
| `TECHNICIAN_ACTIVITY_IDLE_TIMEOUT_MINUTES` | `45` | A technician whose phone is silent this long is switched off duty. They get an alert 15 minutes before, and a message when it happens. |
| `TECHNICIAN_LOGIN_REMINDER_INACTIVITY_MINUTES` | `720` | Reminder inactivity threshold. |
| `TECHNICIAN_LOGIN_REMINDER_COOLDOWN_MINUTES` | `720` | Reminder cooldown. |
| `TECHNICIAN_LOGIN_REMINDER_BATCH_SIZE` | `100` | Reminder batch size. |
| `LOCATION_SEARCH_PROVIDER` | `nominatim` | Location search provider. |
| `LOCATION_SEARCH_COUNTRY_CODES` | `in` | Country filter for location search. |
| `LOCATION_SEARCH_RATE_LIMIT_PER_MINUTE` | `45` | Public location search rate limit. |
| `REVERSE_GEOCODE_RATE_LIMIT_PER_MINUTE` | `60` | Reverse geocode rate limit. |
| `ROUTE_RATE_LIMIT_PER_MINUTE` | `60` | Route API rate limit. |
| `ROUTE_PROVIDER_TIMEOUT_MS` | `6500` | Route provider timeout. |
| `ROUTE_CACHE_TTL_MS` | `259200000` | How long a found route is kept (three days). |
| `LOCATION_CACHE_TTL_MS` | `259200000` | How long a found address is kept (three days). |
| `TOMTOM_API_KEY` | - | TomTom key for routes, addresses, live ETAs, map pictures and places. Without it the public map servers are used. |
| `TOMTOM_ROUTING_MONTHLY_LIMIT` | `20000` | Routes TomTom may be asked for each month (its free amount). `0` = no limit, for a paid plan. |
| `TOMTOM_GEOCODING_MONTHLY_LIMIT` | `20000` | The same for addresses. |
| `TOMTOM_SEARCH_MONTHLY_LIMIT` | `2500` | The same for places searched by name, chargers and fuel pumps. |
| `OSRM_ROUTE_URL` | - | Your own route server, if you run one. It is then asked first. |
| `NOMINATIM_BASE_URL` | - | Your own address server, if you run one. |
| `PAGE_VISIT_RETENTION_DAYS` | `90` | Retention window in days for public visitor tracking data. Records older than this are periodically purged. |
| `MAP_TILE_RATE_LIMIT_PER_MINUTE` | `3000` | Map pictures one address may load each minute. |
| `CONTACT_FORM_LIMIT_PER_HOUR` | `5` | Contact form messages one address may send each hour. |
| `TECHNICIAN_SIGNUP_LIMIT_PER_HOUR` | `5` | Technician sign-ups one address may send each hour. |
| `CHATBOT_LIMIT_PER_MINUTE` | `20` | Chat questions one person may ask each minute. |
| `OTP_LIMIT_PER_ADDRESS` | `100` | Email codes one address may ask for in five minutes. Each email has its own limit of 5. |
| `DB_POOL_SIZE` | `100` | Database connections each server process may open. Keep the total of all processes under the database's own limit. |
| `DB_QUEUE_LIMIT` | `1000` | Requests that may wait for a database connection. Beyond this the API answers 503 with `Retry-After`. |
| `DB_WAIT_MS` | `10000` | How long one request waits for a database connection before it is answered with 503. |
| `LOCATION_HISTORY_DAYS` | `90` | Technician position points older than this are deleted (at least 30 days). `0` keeps them all. |
| `FILE_STORAGE_BUCKET`, `FILE_STORAGE_ENDPOINT`, `FILE_STORAGE_ACCESS_KEY_ID`, `FILE_STORAGE_SECRET_ACCESS_KEY` | unset | The private S3-compatible bucket for uploaded files. All four are needed; without them files are stored in the database. When all four are empty, Railway's own names (`BUCKET`, `ENDPOINT`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `REGION`) are used if they are there. |
| `FILE_STORAGE_REGION` | `auto` | The bucket's region. |
| `FILE_STORAGE_PATH_STYLE` | `false` | `true` for an older bucket whose name goes in the path instead of in the host name. |
| `PRICING_CONFIG_CACHE_TTL_MS` | `30000` | Pricing config cache TTL. |
| `PAID_PLANS_ON_SALE` | off | `true` lists and sells the paid customer plans. Leave it off until their benefits work. |
| `OTP_TTL_MINUTES` | `5` | OTP expiry. |
| `OTP_DEBUG_ROUTE_ENABLED` | `false` | Enables debug OTP route. Keep disabled in production. |
| `CORS_INCLUDE_LOCAL_ORIGINS` | environment-dependent | Include local origins in CORS allowlist. |
| `CORS_ALLOW_ALL` | `false` | Allows all origins. Do not use in production. |
| `CORS_ALLOW_LAN_ORIGINS` | environment-dependent | Allows LAN origins. |
| `CORS_ALLOW_TUNNEL_ORIGINS` | environment-dependent | Allows ngrok/Cloudflare tunnel origins. |
| `CORS_ALLOW_VERCEL_ORIGINS` | `false` | Allows generic Vercel preview origins. |
| `ANDROID_APK_PATH` / `APK_PATH` | unset | Explicit APK file path for public download endpoint. |
| `ANDROID_APK_RELEASE_DIR` / `APK_RELEASE_DIR` | unset | Directory used to locate APK release file. |
| `ANDROID_APK_FILE_NAME` / `APK_FILE_NAME` | `resqnow.apk` | APK file name for public download. |
| `VOICE_THOZHAN` | `all` | ResQNow-Thozhan voice requests: `all`, `off`, or a comma-separated list of customer ids for a gradual launch. |
| `ANTHROPIC_API_KEY` | unset | Turns on ResQNow-Thozhan's AI step, which only older versions of the app still call. The current app reads those sentences with its own model, on the phone. |
| `VOICE_AI_MODEL` | `claude-haiku-5-5` | Model for the AI step. |
| `VOICE_AI_TIMEOUT_MS` | `3500` | After this the app carries on without the AI step. |
| `VOICE_WAKE_WORD` / `VOICE_RECOGNITION` | `on` | Set either to `off` to disable foreground wake or microphone transcription independently. Typed requests continue. |
| `VOICE_LEARNING` | `on` | "Help Thozhan learn": on unless the customer turns it off, after a notice in the app: what they say is saved as text without names, numbers or places, kept 12 months. `off` hides the choice and saves nothing new. |
| `VOICE_AI_MAX_CONCURRENT` / `VOICE_TTS_MAX_CONCURRENT` | `16` / `24` | Maximum simultaneous provider calls. With `REDIS_URL`, replicas share expiring leases; otherwise each process applies its own limit. Busy or unavailable providers fall back to local interpretation and device speech. |
| `SARVAM_API_KEY` | unset | Gives ResQNow-Thozhan a natural, human-sounding voice from Sarvam's Bulbul (made for Indian languages). Without a voice key, the phone's own voice is used. |
| `GOOGLE_TTS_API_KEY` | unset | The same with Google's Chirp 3 HD voices instead (Cloud Text-to-Speech API key). |
| `VOICE_TTS_PROVIDER` | first key set | `sarvam`, `google`, or `off` for the phone's own voice. |
| `VOICE_TTS_VOICE_TA` / `VOICE_TTS_VOICE_EN` | `rohan` (Sarvam) / `ta-IN-Chirp3-HD-Charon`, `en-IN-Chirp3-HD-Charon` (Google) | The voice for Tamil and Tanglish lines, and for English ones. |
| `VOICE_TTS_PACE` | `1` | Speaking speed, 0.8 to 1.2. |
| `VOICE_TTS_TIMEOUT_MS` | `6000` | After this the app uses the phone's own voice for that line. |

### Keeping Uploaded Files in a Railway Bucket

1. In the Railway project choose **Create > Bucket** and a region close to the API service.
2. Open the API service's **Variables** and add these as reference variables (use your bucket's name instead of `Bucket`): `FILE_STORAGE_BUCKET=${{Bucket.BUCKET}}`, `FILE_STORAGE_ENDPOINT=${{Bucket.ENDPOINT}}`, `FILE_STORAGE_REGION=${{Bucket.REGION}}`, `FILE_STORAGE_ACCESS_KEY_ID=${{Bucket.ACCESS_KEY_ID}}`, `FILE_STORAGE_SECRET_ACCESS_KEY=${{Bucket.SECRET_ACCESS_KEY}}`.
3. Deploy, then open `/ready`: it must say `"files":"bucket"`.
4. Upload a photo in the app and open it. If the log says `The bucket did not take a file`, the photo is safe in the database; check the five variables.
5. Optional: move the files that are still in the database. In the service's shell (`railway ssh`), `npm run files:move` counts them and `npm run files:move -- --apply` moves them. It may be stopped and started again.
6. Keep the bucket and its variables from then on: the files in it are nowhere else.

### Map Services

Routes: a saved answer, your own route server (`OSRM_ROUTE_URL`) if set, TomTom while its month lasts, then the public OSRM server (one request a second for all servers together).
Addresses: a saved answer, then TomTom and the public OpenStreetMap servers, which stand in for one another.
TomTom's free amounts are shared out: live ETAs of running jobs may use all of it, customers' routes and searches up to 90 percent, the office's traffic pages up to 40 percent and only at the month's pace. `/ready` shows the use under `tomtom`.
When you grow: choose a paid TomTom plan and raise the three `TOMTOM_*_MONTHLY_LIMIT` values, or set `OSRM_ROUTE_URL` and `NOMINATIM_BASE_URL` to servers of your own.

## API Configuration

The backend mounts routes under `/api` and also exposes a Google OAuth callback compatibility route under `/auth`.

Primary route groups:

| Prefix | Purpose |
| --- | --- |
| `/api/auth` and `/auth` | Google OAuth, token verification, current user, logout. |
| `/api/users` | OTP, login, profile/settings, reviews. |
| `/api/technicians` and `/api/technician` | Technician auth, onboarding, status, location, jobs, fleet, team, wallet, withdrawals, approvals. |
| `/api/service-requests` and `/api/requests` | Customer service request lifecycle, technician status, cancellation, invoices, payment helpers. |
| `/api/payments` | Razorpay orders, quotes, confirmation, cash flow, diagnostics, subscriptions, webhooks. |
| `/api/pricing` | Pricing calculations and towing estimates. |
| `/api/public` and selected `/api/*` aliases | Public stats, contact, location search, reverse geocode, route, Android APK status/download. |
| `/api/vehicles` | User vehicles. |
| `/api/upload` | Upload handling. |
| `/api/chatbot` | Chatbot message endpoint. |
| `/api/notifications` | Device token registration and notification cleanup. |
| `/api/jobs` | Technician job acceptance. |
| `/api/admin` | Admin dashboards, requests, technicians, users, finance, analytics, notifications, complaints, dispatch audit. |
| `/api/admin-extended` | Extended admin dashboards, requests, technicians, finance, analytics, notifications, complaints. |
| `/api/admin/command-center` | Operations command center exceptions, tracks, actions, and monitor trigger. |
| `/health` | Liveness probe. |
| `/ready` | Readiness probe with database bootstrap state. |

Razorpay webhook route:

```text
POST /api/payments/razorpay/webhook
```

This route receives a raw body before JSON parsing so signature verification works correctly.

## Running Locally

Start the API in development mode:

```bash
npm run dev
```

Start the API in production mode:

```bash
npm start
```

By default, the server listens on:

```text
0.0.0.0:5000
```

Use `PORT` to override.

`npm start` also starts the dispatch worker (technician matching) as a process of its own, so nothing else is needed. If that process stops, the API starts it again; if it cannot start, the API does the matching itself.

To give matching a service of its own on Railway:

1. In the Railway project, add a new service from the same GitHub repository.
2. Settings > Start Command: `node workers/dispatchWorker.js`. Leave the healthcheck path empty.
3. Variables: the same as the API service (shared variables, references, or copy them with the Raw Editor).
4. Leave it without a public domain; it only talks to MySQL and Redis.
5. When its log says `[Dispatch Worker] Running`, set `DISPATCH_WORKER_EMBEDDED=false` on the API service.
6. To go back, first remove that variable from the API service, then delete the worker service.

## Available Scripts

| Script | Description |
| --- | --- |
| `npm start` | Start the Express server. |
| `npm run dev` | Start the Express server with Node watch mode. |
| `npm run build` | Run syntax/build validation through `scripts/build-check.mjs`. |
| `npm run worker:dispatch` | Start the BullMQ dispatch worker. |
| `npm run email:test` | Run email smoke test. |
| `npm run files:move` | Count the uploaded files still in the database; with `-- --apply`, move them to the bucket. |
| `npm run test:capacity` | Find how many people at once a test copy can take: [guide](docs/CAPACITY_TEST.md). Never the live server. |
| `npm run test:technician-pricing` | Run technician pricing tests. |
| `npm run test:towing-phase2` | Run towing workflow tests. |

## Database Setup

The backend groups 42 UUID-based tables under `models/schema/`. At startup it checks for a legacy schema, transfers it to a separate TiDB database during a configured maintenance window, validates the copied rows/relationships, and selects the verified database dynamically. It then assures schema additions and backfills selected marketplace wallet data. The original database is preserved. See [`models/README.md`](models/README.md) for first-deployment settings and restart behavior.

Reference files:

- [`TIDB_DEPLOYMENT.md`](TIDB_DEPLOYMENT.md) for step-by-step TiDB, GitHub and Render setup, deployment checks and recovery.
- [`models/README.md`](models/README.md) for the UUID schema, table groups, migration and verification instructions.
- `models/schema/` for all active table definitions; `models/bootstrap.js` for schema additions, indexes and seeds.
- `models/migrations/` for automatic deployment transfer, UUID plan/export/apply tooling and archived integer-schema migrations.

Use a dedicated database per environment. Do not point local development at production data.

## Build and Deployment

### Build Check

```bash
npm run build
```

This validates JavaScript syntax across the backend source tree.

### Docker

The repository includes a basic `Dockerfile`.

```bash
docker build -t resqnowbackend .
docker run --env-file .env -p 5000:5000 resqnowbackend
```

The Dockerfile currently exposes port `3001`, while the application defaults to `5000`; set `PORT` explicitly or align the Dockerfile before production use.

### Render-Style Deployment

Push-to-main deployment with automatic TiDB migration is defined in `.github/workflows/deploy-production.yml`. Follow [the one-time GitHub/Render setup](docs/github-tidb-deployment.md) before enabling it. The workflow validates/tests the commit, replaces API/workers with maintenance processes, migrates and verifies all existing data, and releases the commit after schema initialization. Every original OTP record is retained in `otp_requests.migration_history`; the source database is preserved.

Recommended web service command:

```bash
npm start
```

Recommended worker service command:

```bash
npm run worker:dispatch
```

Recommended production values:

```env
NODE_ENV=production
BACKEND_URL=https://your-backend.example.com
BACKEND_PUBLIC_URL=https://your-backend.example.com
FRONTEND_URL=https://your-frontend.example.com
FRONTEND_PUBLIC_URL=https://your-frontend.example.com
GOOGLE_CALLBACK_URL=https://your-backend.example.com/auth/google/callback
CORS_ALLOWED_ORIGINS=https://your-frontend.example.com,https://www.your-frontend.example.com
DISPATCH_WORKER_EMBEDDED=false
```

Configure the same callback URI in Google Cloud OAuth authorized redirect URIs:

```text
https://your-backend.example.com/auth/google/callback
```

### Health Checks

Use:

```text
GET /health
GET /ready
```

`/health` confirms the HTTP server is alive. `/ready` confirms database bootstrap status.

## Screenshots

Backend repositories typically do not include UI screenshots. Add API/architecture screenshots or admin workflow screenshots if required by stakeholders.

| Area | Placeholder |
| --- | --- |
| API health/readiness | `docs/screenshots/api-health.png` |
| Admin command center data flow | `docs/screenshots/admin-command-center.png` |
| Dispatch workflow diagram | `docs/screenshots/dispatch-workflow.png` |
| Payment confirmation lifecycle | `docs/screenshots/payment-lifecycle.png` |

## Quality Checks

Recommended before every pull request:

```bash
npm run build
npm run test:technician-pricing
npm run test:towing-phase2
npm audit
```

Current validation status from the latest local review:

- `npm run build`: passes.
- `npm run test:technician-pricing`: passes.
- `npm run test:towing-phase2`: passes.
- `npm audit`: currently reports vulnerable dependencies that should be triaged before production release.

## Repository Security Recommendations

- Keep this repository private for maximum protection.
- Disable forking if GitHub plan and repository settings allow it.
- Restrict collaborator permissions to least privilege.
- Protect the `main` or `master` branch.
- Require pull requests and CODEOWNERS review for protected branches.
- Require signed commits.
- Enable Dependabot alerts and security updates.
- Enable secret scanning and push protection.
- Keep `.env` files untracked.
- Do not commit runtime uploads, APK artifacts, logs, database dumps, or credentials.
- Rotate any key that was ever committed, shared, or packaged into a public artifact.
- Store production secrets only in deployment platform secret managers.
- Keep `CODEOWNERS`, `SECURITY.md`, `CONTRIBUTING.md`, and `LICENSE.md` current.

## Contributing

Android adoption analytics rollout, metrics, privacy, flags and disposable testing: [runbook](docs/android-app-analytics.md).

This is a private proprietary project. Contributions are accepted only from authorized collaborators.

1. Create a feature branch from the protected base branch.
2. Keep changes scoped to one feature or fix.
3. Update documentation when routes, environment variables, workflows, database schema, or deployment steps change.
4. Add or update tests for pricing, dispatch, payments, auth, and request lifecycle changes.
5. Run the quality checks listed above.
6. Open a pull request with a clear summary and validation notes.
7. Do not commit secrets, `.env` files, production credentials, upload artifacts, database exports, APK files, or customer data.

See `CONTRIBUTING.md` for detailed internal contribution rules.

## License

This repository is not open source. All rights are reserved by the owner.

See `LICENSE.md` for the proprietary license terms.

## Author

ResQNow

Owner/Maintainer: Janesh Krish

GitHub: `@janeshkrish`

Project: ResQNow roadside assistance platform
