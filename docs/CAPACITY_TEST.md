# How many people can ResQNow take at once?

This test lets made-up customers, technicians and office users use a **copy** of your server, more and more of them,
until it gets slow. Good means: 95 of 100 answers within 1 second, bookings and live messages within 2 seconds, and
fewer than 1 in 100 requests failing. The largest number of people for which that is true is the answer.

**Never on the live server.** The test refuses it, and refuses every server that has live payment keys or push alerts.
The copy costs money while it runs (a few hours of a second server and Redis), so delete it afterwards.

## 1. A new, empty database (TiDB Cloud)

Create a **separate** cluster of the same plan and in the same region as your live one. In it, create an empty
database: `CREATE DATABASE resqnow_capacity;` The name must contain `capacity` or `staging`. Note its host, user and password.

## 2. The copy of the server (Railway)

1. Open the project. In the environment menu at the top choose **+ New Environment** > **Duplicate Environment**,
   copy `production`, and call it `capacity-test` (the name must not contain "production").
2. **STOP. Do not press Deploy yet.** Railway has only prepared the copy. Its variables still point to your LIVE
   database, LIVE Redis and LIVE Razorpay keys. If you deploy now, the copy works on real customers' bookings.
3. Open the service **resqnowbackend** in `capacity-test` > **Variables**, and change these first:

| Variable | Value in the copy |
| --- | --- |
| `NODE_ENV` | `staging` |
| `DB_HOST` `DB_PORT` `DB_USER` `DB_PASSWORD` | those of the new test cluster |
| `DB_NAME` | `resqnow_capacity` |
| `DB_MIGRATION_MODE` | `off` |
| `DB_SSL` | `true` |
| `REDIS_URL` | `${{Redis.REDIS_URL}}` (the copy's own Redis). The address must end in `.railway.internal` |
| `RAZORPAY_KEY_ID` `RAZORPAY_KEY_SECRET` | the **test** keys from Razorpay (`rzp_test_…`) |
| `RAZORPAY_WEBHOOK_SECRET` `JWT_SECRET` | new long random texts, not the live ones |
| `ADMIN_EMAIL` | `test@capacity.invalid` |
| `ADMIN_PASSWORD_HASH` | a new one: `npm run admin:hash-password` |
| `ADMIN_SESSION_VERSION` | `1` |
| `EMAIL_USER` `EMAIL_PASS` `GOOGLE_CLIENT_ID` `GOOGLE_CLIENT_SECRET` | the word `none` (they may not be empty) |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_TLS_REJECT_UNAUTHORIZED` | `127.0.0.1` / `9` / `true` |
| `BACKEND_PUBLIC_URL` | `https://` + the copy's own address (service > Settings > Networking) |
| `GOOGLE_CALLBACK_URL` | the same address + `/auth/google/callback` |
| `OSRM_ROUTE_URL` | `http://127.0.0.1:9` (so the free public map server is not flooded) |
| `COVERAGE_JOBS_ENABLED` `APP_ANALYTICS_ENABLED` | `false` |

   **Delete these** from the copy (they send messages or cost money): `RESEND_API_KEY`, everything that starts with
   `FIREBASE_`, `GOOGLE_APPLICATION_CREDENTIALS`, `TOMTOM_API_KEY`, `GOOGLE_PLACES_API_KEY`, `GOOGLE_TTS_API_KEY`,
   `SARVAM_API_KEY`, `ANTHROPIC_API_KEY`, `FUEL_PRICE_API_KEY`, `OSRM_CAR_ROUTE_URL`, `OSRM_TWO_WHEELER_ROUTE_URL`,
   `OSRM_COMMERCIAL_ROUTE_URL`, `BACKEND_URL` and `DB_MIGRATION_TARGET`.
   The rest of `.env.example` (`ANDROID_…`, `PAGE_VISIT_RETENTION_DAYS`, `LOG_LEVEL`) and `FRONTEND_URL` can stay.
   Sealed variables are not copied; add those in this table by hand.
4. Read the table once more, then press **Deploy**. Wait until `https://<the copy's address>/ready` shows
   `"ok":true`. It must also show `"payments":{"mode":"test"` and `"push":{"configured":false}`. If not, correct the variables.

## 3. Fill it and test it (on your computer, in the backend folder)

```bash
npm ci
npm install -g @railway/cli
railway login
railway link      # choose the project, the environment capacity-test and the service resqnowbackend

railway run --environment capacity-test --service resqnowbackend node scripts/capacity-fill.mjs --database resqnow_capacity
npm run test:capacity -- --target https://<the copy's address> --i-am-sure-this-is-staging <the copy's address>
```

The first command adds 5,000 technicians, 20,000 customers and 10,000 old bookings. It refuses when a setting is a live
one or when the database holds more than five real people. The second takes about 8 minutes. Use a computer with a good
internet connection and close other programs.

**Nobody gets a message and no money moves**, because the copy has no email, push or map keys and only test payment keys
(both commands check this and stop otherwise), text messages are only ever sent by the phone app, all test people have an
address that cannot exist (`…@capacity.invalid`), and their bookings are paid "in cash".

## 4. Read the result

The last lines say, for example, `RESULT: about 400 people at once, with 12 bookings a minute`. Of 100 people, 70 only have the
app open, 9 look around, 20 are technicians on duty (that is most of the work) and 1 sits in the office. The table shows each
step; under a bad step stands what was too slow. "Not sure" means the repeat failed: run it again at another hour.
All numbers are in `output/quality/capacity-….json`.

## 5. Delete the copy

Railway: **Settings** > **Environments** > `capacity-test` > delete. TiDB Cloud: delete the test cluster. Delete
`output/quality/capacity-accounts.json`. Check twice that you are not in `production`.

## Results

**On Railway (24 December 2026): about 1,800 people at once, with 54 bookings a minute.** A copy of the server in a separate,
empty project (US West, one server), with 5,000 technicians, 20,000 customers and 10,000 old bookings:

| People at once | 95 of 100 answers within | Bookings within | Live messages within | Errors | Good |
| --- | --- | --- | --- | --- | --- |
| 400 | 0.13 s | 0.10 s | 0.11 s | 0% | yes |
| 800 | 0.18 s | 0.21 s | 0.16 s | 0% | yes |
| 1,200 | 0.18 s | 0.17 s | 0.17 s | 0% | yes |
| 1,600 | 0.48 s | 0.76 s | 0.79 s | 0% | yes |
| 1,800 (twice) | 0.36 to 0.80 s | 0.71 to 1.93 s | 0.44 to 0.83 s | 0% | yes |
| 2,000 | 15 s | 9.8 s | 0.90 s | 7.6% | no |

The copy had a MySQL database next to the server, not TiDB Cloud. The live system may reach less, because each question to
its database travels further. For the exact number, use a TiDB test cluster as in step 1.

**On one computer (24 December 2026), an estimate:** One server on one processor core,
with 5,000 technicians, 20,000 customers and 10,000 old bookings, matching in its own process:

| People at once | 95 of 100 answers within | Bookings within | Live messages within | Errors | Processor (API) | Memory (API) |
| --- | --- | --- | --- | --- | --- | --- |
| 400 | 0.06 s | 0.01 s | 0.06 s | 0% | 15% | 338 MB |
| 800 | 0.11 s | 0.25 s | 0.07 s | 0% | 27% | 330 MB |
| 1,600 | 0.12 s | 0.15 s | 0.11 s | 0% | 42% | 369 MB |

It stayed good up to 1,600 people, the most that was tried step by step; two cores gave the same. When all 1,600 opened the
app within 12 seconds, nobody was refused, but the first answers took up to 9 seconds. The live system will reach less: there
the database is on another computer and each question to it (about 1,000 a second at 1,600 people) takes longer.

## If the number is too low

What to change, in this order:

1. **The answers are slow and the processor is not busy** (Railway > the service > **Metrics**): the database is the limit.
   Look at its load in TiDB Cloud and choose a bigger plan, or raise `DB_POOL_SIZE` if the plan allows more connections.
2. **The processor stands near 100% of one core:** give matching a service of its own (the steps are in the README, under `npm start`), then run a second
   copy of the API (Railway > **Settings** > **Scale** > replicas). Halve `DB_POOL_SIZE`, because every copy opens that many connections.
3. **Only the office pages are slow:** the live board is the heaviest question. Close it on screens nobody looks at.
4. Test again after every change, one change at a time.

## On your own computer

`npm run test:capacity` without a target starts its own server with its own test data. It needs the throwaway MySQL and
Redis from [release-quality.md](release-quality.md) (`APP_ANALYTICS_TEST_PORT`, `APP_ANALYTICS_TEST_PASSWORD`,
`DISPATCH_TEST_REDIS_URL`). Useful: `--steps 50,100,200`, `--seconds 30`, and on Linux `--server-cpus 0`, `--server-memory 1024`, `--copies 2`.
