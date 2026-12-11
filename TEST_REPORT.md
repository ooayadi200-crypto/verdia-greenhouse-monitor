# Test report

Date: 2026-12-10 / 2026-12-11. Machine: Windows 11, Node.js 22.22, PostgreSQL 16 (Docker),
Microsoft Edge (for browser tests).

## Summary of actual results

| Suite | Result | When (local time) |
|---|---|---|
| Backend tests (Vitest, real PostgreSQL) | **62 passed, 0 failed** (5 files, about 150 s) | 2026-12-10 23:58 |
| Browser tests (Playwright, Edge) | **12 passed, 0 failed** (about 37 s) | 2026-12-11 00:04 |
| Type check, server and web | Passed | last run 2026-12-11 after the final code change |
| Translation coverage | 493 / 493 strings in French and in Arabic | 2026-12-11 |
| Production build (`npm run build`) | Succeeded; the app was run from the build | 2026-12-11 |

### Update, 2026-12-11: final revision tested on GitHub

After the project was pushed to GitHub, the CI workflow ran on GitHub's servers against commit
`86ee2eb` (the final code revision): type check passed, translations 493 / 493, **backend tests
62 passed, 0 failed**, production build succeeded
([run 48672352513](https://github.com/ooayadi200-crypto/verdia-greenhouse-monitor/actions/runs/48672352513)).

So the backend changes listed below as untested have now been through the full backend suite.
Still outstanding: the **browser tests have not been re-run on the final revision** (CI does not
run them, and the local database is still down), there is still no automated test for
database-loss recovery itself, and the container image is still unbuilt.

### Update, 2026-12-11 (latest): full local run without Docker

With Docker still unusable, the application was run against a self-contained PostgreSQL 17.12
(`tools/local-db`, no Docker): 3 migrations applied to an empty database, demo data seeded, the
production build started, 11 simulated nodes connected over MQTT, `/readyz` reported ready, and
the **browser suite passed 12 of 12 on the final revision**. Together with the CI run (62 backend
tests), every automated test has now passed on the final code.

Notes: this run used PostgreSQL 17, while development and CI used 16; both work. The local
database had to be created explicitly as UTF-8, because on Windows it otherwise defaults to a
legacy code page and the first migration fails.

Still not verified: container image build, MQTT over TLS, real e-mail / SMS / Telegram / push
delivery, ESP32 on hardware, backup restore, load.

### Update, 2026-12-11 (later): quick check without Docker

Docker could not be used (see "Incident"), so only the checks that need no database were run
locally on the current revision: server and web type checks passed, translations 493 / 493,
production build succeeded, and the built server started and waited for the database
(`ECONNREFUSED`, retrying) instead of crashing. The full backend suite for this revision runs on
GitHub (see the Actions tab). Browser tests remain not re-run on the final revision.

Root cause of the incident, now confirmed: Docker's virtual disk is on drive F:, which is
100 % full. It was not a problem inside Docker, and it was not caused by this project's data.

### Read this before trusting the table

**Code changed after the last full test run, and those changes were not re-tested**, because the
development machine's Docker storage became read-only and the database stopped (see "Incident").
The untested changes are:

| Change made after the last passing run | Verification it did get |
|---|---|
| Server no longer crashes when a database connection is lost during a transaction (`server/src/db.ts`) | Type check and build only |
| Requests answer 503 instead of 500 while the database is unreachable (`server/src/app.ts`) | Type check and build only |
| Server waits for the database at start-up (`server/src/index.ts`) | **Observed manually**: with the database down, the process logged retries and stayed up instead of exiting |
| Demo seed sets "last received" to the seeding time | Not re-run |

The greenhouse status change ("No data yet" before "Offline") **was** covered: the browser suite
passed after it. The backend suite's last run was before that change.

**Action required:** once Docker is healthy, run `npm test` and `npm run test:e2e` again.
Until then, the honest status of the final commit is "tests passed on the previous revision".

## Coverage against the brief

| Required area | Where it is tested |
|---|---|
| Authentication | `auth-access.test.ts` (8 tests): registration, cookie flags, generic errors, weak passwords, lockout, reset flow, password change, sessions |
| User permissions | `auth-access.test.ts` (6 tests): each role, alert handling rights, farm restriction, last-administrator guard, CSRF, audit trail |
| Organisation isolation | `isolation-security.test.ts`: 25+ cross-tenant reads and writes; device keys across tenants; live stream isolation in the pipeline test |
| Greenhouse management | `ingest-assets.test.ts`: create, edit, archive, restore; thresholds with validation |
| Sensor registration | `ingest-assets.test.ts`: key shown once, rotation, disabling, wrong credentials |
| Measurement ingestion | `ingest-assets.test.ts`: storage, units, quality, roll-up |
| Threshold violations, alert creation | `alerts-notifications.test.ts` |
| Alert deduplication | `alerts-notifications.test.ts`: persistent violation → one alert, one notification |
| Notification dispatch | `alerts-notifications.test.ts`: simulated marking, retries with back-off, giving up, preferences, flood cap |
| Recovery detection | `alerts-notifications.test.ts`: hysteresis, auto-resolution, recovery notification |
| Sensor disconnection | `alerts-notifications.test.ts`: offline detection, no duplicate, recovery on reconnect |
| Invalid measurements | `ingest-assets.test.ts` and `alerts-notifications.test.ts` |
| Delayed measurements | `ingest-assets.test.ts`: out-of-order and stale data do not replace newer values or alert |
| Database persistence | Every backend test reads back from PostgreSQL; restart test |
| Mobile responsiveness | `web/e2e/app.spec.ts`: 375 × 812, seven screens without horizontal overflow, touch-target size, dialog fits |
| Security vulnerabilities | `isolation-security.test.ts`: SQL injection, validation, headers, key storage, payload size, rate limit, export injection |
| Application restart | `pipeline-mqtt-restart.test.ts`: sessions, alerts, deduplication and pending alert delays survive a restart |
| End-to-end pipeline | `pipeline-mqtt-restart.test.ts` (real HTTP + SSE) and the browser test "a sensor reading appears live..." |
| MQTT | `pipeline-mqtt-restart.test.ts`: authentication, wrong key refused, topic restriction, storage |
| Reports | `pipeline-mqtt-restart.test.ts`: exact statistics on a constructed data set, CSV and Excel output |
| Languages, right-to-left, dark mode, PWA | `web/e2e/app.spec.ts` |

## Defects found by testing, and their corrections

| # | Found by | Defect | Correction |
|---|---|---|---|
| 1 | Backend test (reports) | "Time outside limits" over-counted by up to 15 minutes per sensor: PostgreSQL `LEAST()` ignores NULL, so the last reading of a period was given the full cap | The last reading's duration is now explicitly excluded |
| 2 | Running 11 simulated nodes | **Connection-pool deadlock.** A helper took a second pooled connection inside each ingestion transaction; with 10 or more simultaneous messages every connection waited on another, and the whole API hung (sign-in included) | Nothing inside a transaction uses the pool any more; live events are published after commit. Added a regression test with 30 simultaneous devices; pool now times out instead of hanging |
| 3 | Reseeding the demo | Deleting an organisation left its raw measurements behind (no foreign key on the partitioned table) | Migration 003 adds the cascade and removes orphans |
| 4 | Browser test | A greenhouse whose node had never connected showed "Offline" instead of "No data yet" | Status order corrected |
| 5 | Visual review | Three simultaneous "Invalid readings from X" alerts were indistinguishable | Titles now name the measurement |
| 6 | Visual review | Seeded demo raised dozens of spurious "missing data" alerts at first start | Rule now requires the node to have been heard from after the sensor went quiet; seed timestamps corrected |
| 7 | Docker outage | The server process crashed when its database connection dropped | Error listener on transaction connections, 503 responses, start-up wait. **Not yet covered by an automated test** |
| 8 | First browser run | Tests exceeded the sign-in rate limit (10 per minute) | Test defect, not a product defect: tests now sign in once per account |

Defect 2 would have taken down a real installation as soon as about ten nodes reported in the
same second. It was not caught by the first 61 tests because they sent readings one at a time.

## Incident: Docker storage became read-only

On 2026-12-11 at about 00:08, building the application's container image failed with
`read-only file system` inside Docker Desktop's virtual machine. Docker reported about 105 GB of
volumes and 19 GB of build cache already in use from other projects on the machine; the image
build needed space that was not available, and the virtual disk went read-only.

Consequences:

* The project's PostgreSQL container stopped being usable, so no further test run was possible.
* **Other containers on the machine are affected the same way** until Docker Desktop is
  restarted and space is freed.
* Nothing was deleted or pruned by this project. Freeing space involves other projects' data and
  is the machine owner's decision.

## What was not tested

| Item | Why |
|---|---|
| The final revision as a whole | Database unavailable after the incident (see above) |
| Container image build and `docker compose --profile app` | Build failed for lack of Docker disk space |
| MQTT over **TLS** | No certificate was set up; the broker was tested over plain TCP |
| Real e-mail, SMS, Telegram delivery | No provider credentials. The code paths that call the providers have never run against the real services |
| Web push to a real browser subscription | Needs a browser permission grant; the server side (subscription storage, provider call, simulated mode) is tested, the browser round trip is not |
| ESP32 firmware | No hardware available; the sketch was not compiled |
| Backup **restore** | Procedure documented only |
| Load and soak testing | Not run; capacity figures in the documentation are assumptions |
| Screen readers, formal WCAG audit | Not run |
| Browsers other than Edge (Chromium); real phones | Only desktop Edge with phone-size emulation |
| Dependency vulnerability scan | Not run |

## How to run the tests

```bash
npm run db:up
npm test                      # backend; creates and uses a separate database "verdia_test"

npm run build && npm start    # terminal 1
npm run seed                  # once, for the demo accounts the browser tests sign in with
npm run test:e2e              # terminal 2; uses the installed Microsoft Edge
```

The backend tests drop and recreate the `verdia_test` database on each run and never touch the
development or demo data.
