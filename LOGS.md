# Project Update Logs

## Future update template

Copy this block and append it below the latest iteration. Do not rewrite previous entries. Include the IST time (`HH:MM IST`) immediately after the date.

```markdown
## Iteration N — Short technical title

### Last update

`YYYY-MM-DD HH:MM IST` · Commit: `<commit-sha>` — `<commit-message>`

### Expected change and Functioning

Describe the requested behavior, layout goal, interaction model, and acceptance criteria.

### Edits made

- List each file changed.
- Describe structural, visual, interaction, responsive, accessibility, and data changes.
- Include verification performed.
- Record anything intentionally left unchanged.
```

---

## Iteration 1 — Focus scope on Meta-Search + Price Watch and unify project for Vercel

### Last update

`2026-12-12 19:25 IST` · Commit: `pending (manual commit)` — `refactor: focus scope on meta-search and price watch with unified Vercel layout`

### Expected change and Functioning

- Narrow the application scope strictly to **Flight Meta-Search** and **Price Watch** monitoring, omitting CRM, multi-agency SaaS, authentication/RBAC, booking/PNR management, reissue workflows, and commission/ledger features for now.
- Consolidate the previously separate `frontend/` and `backend/` directories into a single unified root repository ready for single-project **Vercel** deployment (`Vite + React` static build in `dist/` + `Python FastAPI` serverless entrypoint at `api/index.py`).
- Update `README.md` to reflect the unified Vercel structure and explicitly document all omitted features.
- Establish `LOGS.md` using the standardized iteration template.

### Edits made

- **Unified Root & Vercel Configuration:**
  - Moved `backend/app`, `backend/tests`, `backend/alembic`, `backend/alembic.ini`, `backend/pyproject.toml`, and `backend/.env.example` to project root (`app/`, `tests/`, `alembic/`, `alembic.ini`, `pyproject.toml`, `.env.example`), and moved `frontend/src`, `frontend/index.html`, `frontend/package.json`, `frontend/package-lock.json`, `frontend/vite.config.ts`, and `frontend/tsconfig*.json` to project root; removed `backend/` and `frontend/`.
  - Added `api/index.py` (exports FastAPI `app` for Vercel Python runtime), `vercel.json` (rewrites `/api/(.*)` to `/api/index` and SPA fallback to `/index.html`), and `requirements.txt` (runtime Python dependencies for Vercel).
  - Updated `.gitignore` to ignore `.venv/`, `node_modules/`, `dist/`, `.vite/`, `.vercel/`, `.ruff_cache/`, and `*.tsbuildinfo`.
  - Updated root `package.json` (`travel-meta-search-price-watch` v0.2.0, added `dev:api` script) and `.env.example` (unified frontend + backend variables).
- **Backend Scope Reduction (Meta-Search + Price Watch):**
  - Removed `app/core/security.py`, `app/models/tenant.py`, `app/models/crm.py`, and unused auth dependencies (`pyjwt`, `pwdlib`).
  - Updated `app/models/base.py` and `app/models/price_watch.py` (`VendorConnection`, `PriceWatchJob`, `PriceHistory`, `PriceWatchAlert`) without multi-tenant or CRM/reissue tables.
  - Added `app/connectors/registry.py` (`dispatch_meta_search`) shared by `app/api/v1/search.py` and `app/api/v1/price_watch.py`.
  - Replaced savings-preview stub with full Price Watch endpoints (`GET/POST /api/v1/price-watch/watches`, `PATCH /api/v1/price-watch/watches/{watch_id}/status`, `POST /api/v1/price-watch/watches/{watch_id}/check`, `GET /api/v1/price-watch/alerts`).
  - Updated `tests/test_meta_search_and_price_watch.py` to verify `/api/v1/health`, `/api/v1/search/flights`, and Price Watch enroll/check/alert/pause flow.
- **Frontend Scope Reduction:**
  - Removed `DashboardPage.tsx`, `BookingsPage.tsx`, `CustomersPage.tsx`, and `LedgerPage.tsx`.
  - Updated `src/components/Layout.tsx`, `src/App.tsx`, `src/lib/api.ts`, `index.html`, `src/pages/MetaSearchPage.tsx` (added one-click `Watch Fare`), and `src/pages/PriceWatchPage.tsx` (enroll watch, instant `Check Now`, pause/resume, and Price Drop Alerts).
- **Documentation & Logs:**
  - Updated `README.md` with the unified Vercel-ready structure, local commands, and full list of omitted features.
  - Created `LOGS.md` with the future update template and Iteration 1 entry.
- **Verification Performed:**
  - `.\.venv\Scripts\python.exe -c "from api.index import app; assert app.title"` — passed.
  - `.\.venv\Scripts\python.exe -m pytest -v` — **3/3 passed**.
  - `.\.venv\Scripts\ruff.exe check app api tests` — **All checks passed.**
  - `npm run build` (`tsc -b && vite build`) — **Passed** (`1595` modules transformed, built `dist/` in `9.37s`).
- **Intentionally Left Unchanged:**
  - `docker-compose.yml` (local PostgreSQL 16 + Redis 7 services).
  - `Travel_CRM_System_Architecture_and_Milestone_Proposal.tex` and `Travel_CRM_System_Architecture_and_Milestone_Proposal.pdf`.

---

## Iteration 2 — Simplify to lightweight IndiGo-first architecture with dual-account separation and OTP webhook

### Last update

`2026-12-12 19:52 IST` · Commit: `pending (manual commit)` — `refactor: simplify to lightweight dual-account IndiGo connector and PNR watch`

### Expected change and Functioning

- Remove heavy infrastructure and multi-layer boilerplate (`docker-compose.yml`, `alembic/`, `Redis`, `app/core/`, `app/models/`, `app/schemas/`, `app/api/`, `app/workers/`).
- Replace with a lightweight ~6-file Python backend using SQLite locally / Neon Postgres in production with 4 minimal tables (`vendor_connections`, `otp_inbox`, `pnr_watches`, `alerts`).
- Support an IndiGo-first connector with **dual-account separation** (`main_pnr` for infrequent PNR import vs. `search_pricing` for Meta-Search & Price Watch polling), an inbound OTP email webhook (`POST /api/v1/webhooks/inbound-email`), and extensible `BaseAirlineConnector` plugin interface for future airlines/OTAs (Air India, MakeMyTrip, etc.).
- Update the React UI with a dedicated `IndiGo Connectors` page, `Flight Meta-Search`, and `Auto PNR Watch` with deduplicated alerts.

### Edits made

- **Removed Extra Files:**
  - Deleted `docker-compose.yml`, `alembic/`, `alembic.ini`, `app/core/`, `app/models/`, `app/schemas/`, `app/api/`, `app/workers/`, `app/connectors/mock_fixture.py`, `app/connectors/registry.py`, and `tests/test_meta_search_and_price_watch.py`.
- **Lightweight Backend (`app/`, `api/`, `tests/`):**
  - Created `app/db.py` (SQLite/Postgres engine, Fernet credential/session encryption, and 4 tables: `vendor_connections`, `otp_inbox`, `pnr_watches`, `alerts`).
  - Created `app/connectors/base.py` (`BaseAirlineConnector`, `FlightOffer`, `PnrRecord`) and `app/connectors/indigo.py` (`IndigoConnector`, `extract_otp_from_email`).
  - Created `app/notifier.py` (Telegram Bot / Resend Email / In-App alert sender).
  - Rewrote `app/main.py` with endpoints for health, dual-account IndiGo connect, inbound OTP email webhook, main-account PNR sync, secondary-account Meta-Search, PNR Watch CRUD, cron batch check, and alerts.
  - Updated `pyproject.toml`, `requirements.txt`, `.env.example`, `.gitignore` (`*.db`, `*.sqlite3`), and `tests/test_app.py`.
- **Frontend (`src/`) & Documentation:**
  - Added `src/pages/ConnectorsPage.tsx` for configuring `main_pnr` vs `search_pricing` IndiGo accounts and OTP forwarding emails.
  - Updated `src/lib/api.ts`, `src/components/Layout.tsx`, `src/App.tsx`, `src/pages/MetaSearchPage.tsx`, `src/pages/PriceWatchPage.tsx`, and `README.md`.
- **Verification Performed:**
  - `.\.venv\Scripts\python.exe -m pytest -v` — **3/3 passed** (`test_health_endpoint`, `test_dual_account_indigo_connect_and_otp_webhook`, `test_meta_search_pnr_sync_and_alert_deduplication`).
  - `.\.venv\Scripts\ruff.exe check app api tests` — **All checks passed.**
  - `npm run build` (`tsc -b && vite build`) — **Passed** (`1596` modules transformed, built `dist/` in `11.46s`).
- **Intentionally Left Unchanged:**
  - `api/index.py` (Vercel entrypoint), `vercel.json`, `package.json`, `vite.config.ts`, `index.html`, and proposal `.tex`/`.pdf` files.

---

## Iteration 3 — Audit IndiGo TransactionReport and LedgerReport CSV schemas

### Last update

`2026-12-12 20:04 IST` · Commit: `pending (manual commit)` — `docs: log audit of IndiGo TransactionReport and LedgerReport CSV exports`

### Expected change and Functioning

- Inspect the two IndiGo portal CSV exports (`TransactionReport_All_*.csv` and `LedgerReport_KTCCU336_*.csv`) to evaluate whether they provide the fields required for Auto PNR Price Watch without risky live scraping of the main IndiGo account.
- Document schema findings, data edge cases, and PII precautions without modifying application code yet.

### Edits made

- **Audit & Documentation (`LOGS.md`):**
  - Appended Iteration 3 recording the schema audit of both IndiGo CSV exports (`TransactionReport` lines 1–60 of 1,113 rows; `LedgerReport` lines 1–47 of 47 rows).
- **Verification Performed:**
  - Inspected headers and sample rows across both CSV files directly (`read_file`); no application code was changed in this iteration.
- **Intentionally Left Unchanged:**
  - All `app/`, `api/`, `src/`, `tests/`, `package.json`, `pyproject.toml`, `requirements.txt`, `README.md`, and `.gitignore` files remain unchanged pending confirmation to build the `TransactionReport` importer.

---

## Iteration 4 — Remove sensitive CSV exports from local commit history and ignore *.csv

### Last update

`2026-12-12 20:13 IST` · Commit: `pending (manual commit)` — `docs: log removal of CSV reports from git history and .gitignore update`

### Expected change and Functioning

- Remove the accidentally committed IndiGo report CSVs (`TransactionReport_All_01Nov2026_30Nov2026_20261212101441.csv` and `LedgerReport_KTCCU336_11Dec2026_11Dec2026_20261212104611.csv`) from the unpushed local commit while preserving both files on disk.
- Add `*.csv` to `.gitignore` so sensitive passenger/PNR exports cannot be tracked or pushed to GitHub.

### Edits made

- **Git Ignore & History Cleanup:**
  - Updated `.gitignore` to add `*.csv` under `# Data exports (contain sensitive PNR / customer PII)`.
  - Removed both `.csv` files from Git index via `git rm --cached` and amended the unpushed commit (now `3483da8`), keeping both files safely on local disk.
- **Verification Performed:**
  - `git log --all -- "*.csv"` — returned empty (zero `.csv` files in Git history).
  - `git check-ignore -v` — confirmed `.gitignore:14:*.csv` ignores both report files.
  - `git status -s` — confirmed only `LOGS.md` has pending changes.
- **Intentionally Left Unchanged:**
  - Both local `.csv` files remain on disk for development/parser testing; all application code in `app/`, `api/`, `src/`, and `tests/` remains unchanged.

---

## Iteration 5 — Redesign frontend UI to match reference screenshots (adapted to supported features only)

### Last update

`2026-12-12 20:33 IST` · Commit: `pending (manual commit)` — `feat: redesign frontend UI to match reference layout for meta-search and price watch`

### Expected change and Functioning

- Redesign the Vite + React UI to match the visual style and layout of the attached reference screenshots (soft pastel gradient backdrop, top horizontal pill navigation bar, white rounded workspace card with inner tab strip, Home greeting + Quick access tiles, and slide-over Price Watch Notifications drawer).
- Omit all unsupported features from the UI (`Hotels`, `Tours`, `Transfers`, `Trains`, `Cruises`, `Visas`, `WhatsApp`, `Mail`, `Queries`, `CRM`, `Library`, `Wallet`, `Calendar`, `Clients`, `TripView` promo, `Skyla` AI button, and paywall lock screen).

### Edits made

- **Shell & Notifications Drawer (`src/index.css`, `src/components/Layout.tsx`):**
  - Applied subtle lavender/indigo pastel backdrop gradient and clean white rounded workspace frame.
  - Replaced dark left sidebar with top pill navigation (`Home`, `Search`, `Price watch`, `Suppliers`), unread notification badge, `INR ₹` pill, and `IndiGo Ready` indicator.
  - Built slide-over **Notifications** drawer matching the reference alert anatomy (`Save ₹...` green badge, `IndiGo Airlines` flight & route, strikethrough old fare vs. green observed fare, `Comparable fare` tag, `Mark all read`, and `View PNR watch`).
- **Pages (`src/pages/HomePage.tsx`, `src/pages/MetaSearchPage.tsx`, `src/pages/PriceWatchPage.tsx`, `src/pages/ConnectorsPage.tsx`, `src/App.tsx`):**
  - Created `HomePage.tsx` with greeting header, Quick action pills, Price Watch & PNR monitor list, and 2×2 Quick access tiles (`Flight Search`, `Price watch`, `Suppliers`, `Run Checks`) plus Account Isolation card.
  - Restyled `MetaSearchPage.tsx`, `PriceWatchPage.tsx`, and `ConnectorsPage.tsx` with the matching sub-pill strip (`Flights`, `Price watch`, `Suppliers`), light cards, `#5B4CE4` indigo primary actions, and `Save ₹...` Price Watch alert cards.
- **Verification Performed:**
  - `npm run build` (`tsc -b && vite build`) — **Passed** (`1597` modules transformed, built `dist/` in `8.64s`).
- **Intentionally Left Unchanged:**
  - Backend files (`app/`, `api/`, `tests/`), `package.json`, `vercel.json`, `.gitignore`, and `README.md`.

---

## Iteration 6 — Fix API proxy 500 error, add unified dev launcher, and add international airports dropdown

### Last update

`2026-12-12 21:19 IST` · Commit: `pending (manual commit)` — `feat: add searchable international airports dropdown and fix dev API proxy`

### Expected change and Functioning

- Diagnose why `/api/v1/alerts`, `/api/v1/connectors`, and `/api/v1/search/flights` returned `500 Internal Server Error` in local dev (confirmed backend was not running on port `8000` and Vite proxy targeted `localhost:8000` instead of `127.0.0.1:8000`).
- Provide a single `npm run dev` command that launches both FastAPI (`127.0.0.1:8000`) and Vite (`5173`) together.
- Replace plain text `Origin` and `Destination` inputs on Search and Price Watch pages with a searchable dropdown covering major Indian and international airports (plus custom 3-letter IATA support).

### Edits made

- **Dev Proxy & Unified Launcher (`vite.config.ts`, `scripts/dev.mjs`, `package.json`, `README.md`, `src/lib/api.ts`):**
  - Updated `vite.config.ts` proxy target from `http://localhost:8000` to `http://127.0.0.1:8000` to avoid Node/Windows IPv6 `::1` vs IPv4 `127.0.0.1` mismatch.
  - Added `scripts/dev.mjs` and updated `npm run dev` in `package.json` to start both Uvicorn (`8000`) and Vite (`5173`) simultaneously (`dev:ui` kept for Vite-only).
  - Enhanced `src/lib/api.ts` error reporting so proxy `500` responses clearly indicate if the backend on port `8000` is unreachable.
- **International Airports Dropdown (`src/data/airports.ts`, `src/components/AirportSelect.tsx`, `src/pages/MetaSearchPage.tsx`, `src/pages/PriceWatchPage.tsx`):**
  - Created `src/data/airports.ts` with major Indian commercial airports and international hubs across Middle East, Asia-Pacific, Europe, UK, Americas, Africa, and Oceania.
  - Created `src/components/AirportSelect.tsx` searchable combobox supporting lookup by IATA code, city, country, or airport name, plus custom 3-letter IATA entry.
  - Wired `AirportSelect` into `Origin` and `Destination` fields on both `MetaSearchPage.tsx` and `PriceWatchPage.tsx`.
- **Verification Performed:**
  - `.\.venv\Scripts\python.exe -m pytest -v` — **3/3 passed**.
  - `.\.venv\Scripts\ruff.exe check app api tests` — **All checks passed.**
  - `node --check scripts/dev.mjs` — **Passed.**
  - `npm run build` (`tsc -b && vite build`) — **Passed** (`1599` modules transformed, built `dist/` in `4.28s`).
- **Intentionally Left Unchanged:**
  - Backend route logic (`app/main.py`, `app/db.py`, `app/connectors/indigo.py`), `api/index.py`, `vercel.json`, and `.gitignore`.

## Iteration 7 — Add full 5,746-airport global dataset and remove internal UI copy

### Last update

`2026-12-12 21:44 IST` · Commit: `feat: add global 5746-airport dataset and polish production UI copy`

### Expected change and Functioning

- Expand the flight search Origin and Destination dropdowns to cover all national and international IATA airports worldwide.
- Remove all internal developer jargon, raw enum/snake_case strings, mock wording (such as `"Powered by secondary search_pricing account"`), and dummy pre-filled values across the UI so the website reads cleanly for travel agency end users.

### Edits made

- Added `src/data/airports.json` containing 5,746 worldwide national and international IATA airports (`[code, city, name, country]`), combining OpenFlights IATA records with newer Indian and international hubs (`GOX`, `AYJ`, `HSR`, `DBR`, `CNN`, `STV`, `BER`, `PKX`, `TFU`, `PKR`, `SAI`, etc.), and updated `src/data/airports.ts` to map it to `AIRPORTS`.
- Updated `src/components/AirportSelect.tsx` to search across all 5,746 airports with ranked matching (exact IATA, IATA prefix, city prefix, then city/airport/country match), capped at 80 rendered rows for fast dropdown interaction, plus custom 3-letter IATA entry support.
- Updated `src/components/Layout.tsx`, `src/pages/HomePage.tsx`, `src/pages/MetaSearchPage.tsx`, `src/pages/PriceWatchPage.tsx`, and `src/pages/ConnectorsPage.tsx` to replace internal account/role strings, raw webhook paths, dummy pre-filled PNR/flight fields, and status snake_case labels with clean production agency copy and formatted badges (`Connected`, `Awaiting OTP`, `Not Connected`, `Active`, `Paused`, `Online`, `Unavailable`).
- Verified TypeScript and Vite production build (`npm run build`: `tsc -b && vite build`, 1600 modules transformed, built in 5.42s) and audited `src/` for any remaining user-visible mock/internal strings.
- Left internal API TypeScript union literals (`"main_pnr" | "search_pricing"`, `"awaiting_otp"`, `"in_app"`) unchanged to keep backend API compatibility.

## Iteration 8 — Diagnose unreachable API on port 8000 and scope uvicorn reload watcher

### Last update

`2026-12-12 21:55 IST` · Commit: `fix: scope uvicorn reload watcher to app and unify API error handling`

### Expected change and Functioning

- Diagnose why the browser at `localhost:5173/connectors` displays `"Backend API is unreachable on port 8000"`.
- Ensure the local `npm run dev` script starts FastAPI cleanly without scanning `node_modules` or `.venv`, and ensure all API calls surface consistent error/FastAPI `detail` messages.

### Edits made

- Updated `scripts/dev.mjs` and `package.json` (`dev:api`) to pass `--reload-dir app` to `uvicorn`, preventing WatchFiles from watching `node_modules/` and `.venv/` and speeding up backend startup on Windows.
- Updated `src/lib/api.ts` so every API helper (`connectIndigo`, `syncMainAccountPnrs`, `listPnrWatches`, `createPnrWatch`, `checkSinglePnr`, `runDuePnrChecks`, `updatePnrWatchStatus`, `listAlerts`, `listConnectors`, `searchFlights`) uses `readErrorMessage` to extract JSON `detail` errors or show the port-8000 unreachable guidance.
- Verified `node scripts/dev.mjs` serves `GET /api/v1/connectors` (`HTTP 200`, `[]`) both directly on `http://127.0.0.1:8000` and through Vite's `/api` proxy, verified `npm run build` (`1600 modules transformed`, built in `12.55s`), and verified `.venv\Scripts\python.exe -m pytest -q` (`3 passed, 1 warning in 2.66s`).

## Iteration 9 — Remove test fixture leakage, require connected IndiGo accounts, and add PNR delete

### Last update

`2026-12-12 22:03 IST` · Commit: `fix: isolate test DB, require connected accounts, and support deleting PNR watches`

### Expected change and Functioning

- Eliminate the invalid synthetic PNR `AB12CD` and alert (`Save ₹950`) that appeared in the live database after running tests or fixture fallbacks.
- Ensure flight search, PNR import, and Price Watch checks strictly require connected IndiGo accounts instead of falling back to fixture data, and allow deleting any monitored PNR from the UI.

### Edits made

- Updated `app/db.py` to change default `indigo_mode` from `"fixture"` to `"live"` so the running application never fabricates synthetic PNRs or fares when no live adapter is active.
- Updated `app/main.py` so `sync_pnrs_from_main_account`, `search_flights`, and `_run_pnr_watch_check` always return HTTP `409` if the required IndiGo account is not connected, handle connector `RuntimeError`/HTTP failures cleanly, and added `DELETE /api/v1/pnr-watches/{watch_id}`.
- Updated `src/lib/api.ts` (`deletePnrWatch`) and `src/pages/PriceWatchPage.tsx` to add a **Remove** button per monitored PNR and catch/display errors on **Check Now**, **Pause/Resume**, and **Remove**.
- Updated `tests/test_app.py` with an `autouse` `isolated_test_env` fixture (`tmp_path` SQLite DB + monkeypatched `indigo_mode="fixture"`) so `pytest` never touches `travel_watch.db`, plus tests for disconnected `409` rejection and PNR watch deletion.
- Cleared leftover test rows (`AB12CD` and its alert) from `travel_watch.db` and verified `live_pnrs: 0`, `live_alerts: 0`, `pytest` (`4 passed`), `ruff check` (`All checks passed!`), and `npm run build` (`built in 10.39s`).

## Iteration 10 — Remove manual PNR enrollment, auto-fetch from IndiGo, and enrich reissue alerts

### Last update

`2026-12-12 22:22 IST` · Commit: `feat: remove manual PNR enrollment in favor of auto-sync and reissue-ready alerts`

### Expected change and Functioning

- Remove manual PNR enrollment from the UI since agencies with 500+ monthly bookings auto-fetch all PNRs directly from their connected main IndiGo account.
- Focus Price Watch on automatically syncing booked PNRs, monitoring fares for price drops, and surfacing complete PNR details (`PNR`, passenger surname, flight `#`, route, travel date, booked vs current fare, net savings) so agents can manually verify and reissue on IndiGo without in-app booking.

### Edits made

- Updated `src/pages/PriceWatchPage.tsx` to remove the manual PNR enrollment form, add a Booking/Fare Search connection overview strip, move **Price Drop Alerts — Ready to Reissue** (with copy-PNR button, passenger surname, travel date, and manual-reissue cue) to the top, and add search + status filters (`All`, `Price Drops`, `Active`, `Paused`) with 50-row pagination for 500+ auto-fetched PNRs.
- Updated `src/pages/HomePage.tsx` to replace `"Enroll PNR"` and enrollment copy with auto-sync wording, show passenger/date on alert rows, and add error handling on single-PNR checks.
- Updated `src/pages/MetaSearchPage.tsx` to remove the `"Watch Fare"` pseudo-PNR enrollment button so flight search strictly performs live fare comparison before manual IndiGo reissue.
- Updated `src/pages/ConnectorsPage.tsx` to surface `last_error` and `"Attention Needed"` status when supplier verification fails.
- Updated `app/main.py` (`_sync_main_pnrs`, `POST /api/v1/cron/check-pnrs`, `GET /api/v1/alerts`) and `app/notifier.py` so scheduled cron runs automatically pull new PNRs from `main_pnr` before checking fares, and alerts/notifications include `passenger_last_name`, `travel_date`, and manual reissue instructions.
- Updated `src/lib/api.ts` and `tests/test_app.py`; verified `pytest -v` (`5 passed`), `ruff check app api tests` (`All checks passed!`), and `npm run build` (`1600 modules transformed`, built in `9.99s`).

## Iteration 13 — Switch default PNR check interval to 6h (4x daily) and add manual OTP verification

### Last update

`2026-12-13 17:57 IST` · Commit: `feat: set 6-hour PNR check interval and add manual OTP verification UI`

### Expected change and Functioning

- Change the default Price Watch check cadence from hourly (`60` minutes) to every 6 hours (`360` minutes, i.e., 4 times daily) to match agency preference and minimize supplier rate-limit exposure.
- Support manual OTP entry directly in the Suppliers UI alongside automatic inbound-email webhook verification, while keeping `LOGS.md` updates limited to turns that change the codebase.

### Edits made

- Updated `app/db.py` and `app/main.py` to change default `interval_minutes` from `60` to `360` (every 6 hours / 4× daily).
- Updated `app/main.py` to extract `_verify_and_activate_connection` and add `POST /api/v1/connectors/indigo/verify-otp` (`ConnectorOtpVerifyRequest`) for manual OTP verification.
- Updated `src/lib/api.ts` (`verifyIndigoOtp`) and `src/pages/ConnectorsPage.tsx` to prompt for/enter the OTP code directly on non-connected supplier cards (`Enter OTP` / inline verification form).
- Updated `src/pages/PriceWatchPage.tsx` copy to reflect the 4× daily (every 6 hours) check schedule.
- Added `test_manual_otp_verification_completes_connection` and `interval_minutes == 360` check in `tests/test_app.py`; verified `pytest -v` (`6 passed`), `ruff check app api tests` (`All checks passed!`), and `npm run build` (`1600 modules transformed`, built in `10.52s`).

## Iteration 14 — Create single-page Price Watch architecture diagram PDF

### Last update

`2026-12-14 12:47 IST` · Commit: `docs: add single-page Price Watch system architecture diagram PDF`

### Expected change and Functioning

- Create a single-page system architecture diagram showing the full Auto PNR Price Watch pipeline: dual-account IndiGo vault & OTP verification, 6-hour scheduled Transaction Report CSV auto-fetch for 500+ monthly bookings, route + travel date clubbing (e.g. grouping `DEL -> BOM` PNRs into 1 query), secondary-account Playwright fare polling, net reissue savings comparison with duplicate-alert suppression, and multi-channel notifications + Price Watch Dashboard for manual IndiGo reissue.

### Edits made

- Added `Price_Watch_Architecture.tex` (A4 landscape TikZ diagram) and compiled `Price_Watch_Architecture.pdf` (verified 1 page, `94,639` bytes via `pdflatex`).
- Rendered and visually inspected the generated diagram (`arch-1.png` via `pdftoppm`) to verify contrast, pill styling, arrow routing, and zero text overlap across all 6 stages and the 4-table infrastructure strip.

## Iteration 15 — Simplify single-page architecture diagram into non-technical client version

### Last update

`2026-12-14 14:08 IST` · Commit: `docs: simplify architecture diagram PDF for non-technical client review`

### Expected change and Functioning

- Replace dense technical jargon in `Price_Watch_Architecture.tex` / `Price_Watch_Architecture.pdf` with a clean, spacious, 4-step plain-English visual flow tailored for a non-technical travel agency client.

### Edits made

- Rewrote `Price_Watch_Architecture.tex` using a spacious 2×2 4-step layout (**Step 1: Connect Your Two IndiGo Accounts**, **Step 2: Auto-Fetch 500+ Monthly PNRs**, **Step 3: Club Flights by Route & Date** with the Delhi to Mumbai 18 Dec example, **Step 4: Price Drop Alert & Manual Reissue**) plus 3 plain-English summary cards (**Zero Manual Typing**, **Main Account Stays Safe**, **Only Real Savings Alerts**).
- Recompiled `Price_Watch_Architecture.pdf` (`1 page, 55063 bytes` via `pdflatex`) and verified the rendered PNG (`arch-1.png`) for visual clarity, balance, and zero overlap.

## Iteration 16 — Remove header frequency badge and bottom summary cards from architecture PDF

### Last update

`2026-12-14 14:22 IST` · Commit: `docs: remove footer summary cards and header frequency badge from architecture PDF`

### Expected change and Functioning

- Remove the `Checks 4 Times a Day` badge from the header and remove the 3 summary cards at the bottom (`Zero Manual Typing`, `Main Account Stays Safe`, `Only Real Savings Alerts`), keeping the single-page diagram focused strictly on the 4-step workflow.

### Edits made

- Updated `Price_Watch_Architecture.tex` to remove the header frequency badge and footer benefit strip, and adjusted vertical spacing across Steps 1–4 so the 2×2 diagram fills the A4 landscape page cleanly.
- Recompiled `Price_Watch_Architecture.pdf` (`1 page, 53862 bytes` via `pdflatex`) and verified the rendered PNG (`arch-1.png`) visually.

## Iteration 17 — Implement Playwright IndiGo login/OTP connector, Transaction Report parser, and route+date clubbing

### Last update

`2026-12-15 15:35 IST` · Commit: `feat: implement Playwright IndiGo login flow, CSV parser, and route-date batching`

### Expected change and Functioning

- Wire live Playwright Chrome automation to IndiGo's Travel Partner portal (`https://access.goindigo.in/?linkNav=partner-login_header`) so submitting credentials triggers a real OTP login and keeps the session alive until OTP verification completes.
- Add a real IndiGo Transaction Report CSV parser (`parse_transaction_report_csv`) and implement `(origin, destination, travel_date, cabin)` clubbing in scheduled Price Watch checks so PNRs sharing the same route and date run a single live flight search.

### Edits made

- Added `playwright>=1.49.0` to `requirements.txt` and `pyproject.toml` (installed `playwright==1.66.0` in `.venv`), ignored `.playwright_profiles/` in `.gitignore`, and added `indigo_portal_url`, `indigo_headless=False`, and `indigo_browser_channel="chrome"` to `app/db.py` and `.env.example`.
- Implemented `_PlaywrightRoleActor`, `parse_transaction_report_csv`, `IndigoConnector.start_login`, OTP submission in `verify_login_with_otp`, and `fetch_pnrs`/`search_flights` live entrypoints in `app/connectors/indigo.py`.
- Updated `app/main.py` to invoke `connector.start_login` inside `connect_indigo`, deduplicate synced watches per `(pnr, flight_number, travel_date)`, extract shared `_evaluate_watch_against_offers` / `_get_search_session_data` helpers, and batch `POST /api/v1/cron/check-pnrs` by unique `(vendor_code, origin, destination, travel_date, cabin)` buckets.
- Updated `src/pages/ConnectorsPage.tsx` to only prompt for OTP when `status === "awaiting_otp"` and surface `last_error` on `"error"` status.
- Added unit tests in `tests/test_app.py` (`test_transaction_report_csv_parser_handles_multi_leg_pax_and_cancellations` and `test_cron_clubs_same_route_and_date_into_single_search`); verified `ruff check app api tests` (`All checks passed!`), `pytest -v` (`8 passed`), and `npm run build` (`built in 4.38s`).

## Iteration 18 — Run IndiGo Playwright off-screen, fix auth detection, and wire My Bookings PNR sync

### Last update

`2026-12-15 15:52 IST` · Commit: `fix: hide Playwright browser off-screen, capture sessionStorage, and parse My Bookings`

### Expected change and Functioning

- Stop Playwright from popping up a visible Chrome window in front of the user while still passing IndiGo's Akamai bot checks.
- Fix false-positive login detection when `"Agent Bal"` appears on the logged-out page, persist `sessionStorage` alongside cookies, and fetch active PNRs from IndiGo's authenticated **My Bookings** page (`REPORT` export + `Confirmed` table) as well as **Agent Portal → Transaction Report**.

### Edits made

- Updated `app/db.py` (`indigo_background_window: bool = True`) and `app/connectors/indigo.py` (`_PlaywrightRoleActor`) to pass `--window-position=-32000,-32000` so Chrome runs silently off-screen without returning Akamai `Access Denied`.
- Fixed `_is_portal_authenticated` in `app/connectors/indigo.py` to verify `"partner login"` and OTP fields are absent, added `_export_storage_json` / `_restore_session_storage` to preserve `sessionStorage` tokens alongside `storage_state`, and updated `fetch_pnrs` to load `https://access.goindigo.in/account/my-bookings.html` (`Confirmed` tab, `REPORT` CSV download, and table fallback) plus `6eagentportal.goindigo.in` fallback.
- Verified `ruff check app api tests` (`All checks passed!`), `pytest -v` (`8 passed`), and `npm run build` (`1600 modules transformed`, built in `6.36s`).

## Iteration 19 — Implement IndiGo NDC MVP price monitoring foundation, workers, corporate filtering, and UI

### Last update

`2026-12-15 19:46 IST` · Commit: `feat: implement IndiGo NDC API-first price monitoring MVP, Alembic schema, and 3x daily worker`

### Expected change and Functioning

- Implement the API-first IndiGo NDC price-monitoring MVP architecture (strictly isolated from the Playwright Agent Portal fallback): encrypted NDC API credential & token storage, proactive token renewal, corporate-fare comparable filtering, `FareHistory` tracking, `JobRun` auditing, 3× daily `Asia/Kolkata` (`06:00`, `14:00`, `22:00` IST) scheduling via `arq` + Redis, rate limiting & retries, and frontend NDC + Price Monitoring UI with zero reissue workflows.

### Edits made

- Added `alembic>=1.14.0`, `redis>=5.0.0`, `arq>=0.26.0`, and `tzdata>=2024.1` to `requirements.txt` and `pyproject.toml`, plus NDC/Redis env vars to `.env.example`.
- Updated `app/db.py` (`NdcConnection`, `FareHistory`, `JobRun`, corporate/source metadata on `PnrWatch`, `checked_at`/corporate fields on `AlertLog`, 480-minute interval, and additive SQLite column upgrade helper `_ensure_sqlite_upgrade_columns`) and added Alembic (`alembic.ini`, `alembic/env.py`, `alembic/versions/0001_ndc_mvp_schema.py`).
- Extended `app/connectors/base.py` (`FlightOffer`, `PnrRecord` corporate/NDC fields) and added `app/connectors/indigo_ndc.py` (`IndiGoNDCConnector`, distributed/local lock token refresh, exponential backoff `request_with_retry`), `app/rate_limit.py`, `app/monitor.py` (`next_ist_check_slot` for `06:00`/`14:00`/`22:00` IST, `is_offer_comparable`, `FareHistory` recording, `run_monitoring_cycle`), and `app/worker.py` (`arq` `WorkerSettings` + cron).
- Updated `app/notifier.py` and `app/main.py` (`GET/POST /api/v1/connectors/ndc`, `/connectors/ndc/sync-pnrs`, `/pnr-watches/{id}/fare-history`, `/jobs`, and preserved isolated Agent Portal fallback endpoints).
- Updated `src/lib/api.ts`, `src/pages/ConnectorsPage.tsx` (Primary IndiGo NDC API + isolated Agent Portal fallback), `src/pages/PriceWatchPage.tsx` (3× daily IST notice, all 8 alert fields including check time, Fare History modal, zero reissue wording), `src/components/Layout.tsx`, `src/pages/HomePage.tsx`, and `src/pages/MetaSearchPage.tsx`.
- Expanded `tests/test_app.py` to 11 tests covering NDC sync, corporate vs. retail filtering, `FareHistory`, `JobRun`, token renewal, `429` retry, and IST schedule slots; verified `alembic upgrade head`, `ruff check app api tests alembic` (`All checks passed!`), `pytest -v` (`11 passed`), and `npm run build` (`built in 9.73s`).

---

## Iteration 20 — Fix Agent Portal My Report and My Bookings PNR sync detection

### Last update

`2026-12-16 00:56 IST` · Commit: `pending` — `fix: target My Report link and prevent silent empty PNR sync fallback`

### Expected change and Functioning

- Diagnose and fix why `IndiGoConnector.fetch_pnrs()` returned `0` PNRs (`"Auto-synced 0 PNR(s) from IndiGo Booking Account (0 new)."`):
  1. Target the real Angular dashboard link `My Report` (`href='/transaction-report'`) on `6eagentportal.goindigo.in/redirect-to-agency` instead of `"Transaction Report"`, clicking it inside the loaded SPA rather than navigating directly (which redirects back to `/agency-dashboard`).
  2. Handle the skeleton table rows (`['', '', ...]` while loading) and `<p>REPORT</p>` / `.icon-download` markup on `access.goindigo.in/account/my-bookings.html`, plus check session authentication (`_is_portal_authenticated`) to surface expiry explicitly.
  3. Raise an explicit `RuntimeError` when authenticated but neither a Transaction Report CSV nor populated My Bookings rows can be extracted, instead of silently returning `[]`.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\app\connectors\indigo.py`:
  - Updated `IndiGoConnector.fetch_pnrs()` (`_do_fetch`) to verify Agent Portal session state, click `a[href='/transaction-report']` / `a:has-text('My Report')`, trigger `Search`/`Submit`/`Generate`/`Get Report` if present, and download via `Download`/`Export`/`CSV`/`.icon-download`.
  - Updated My Bookings fallback (`https://access.goindigo.in/account/my-bookings.html`) to check `_is_portal_authenticated`, click `Confirmed`, click `REPORT`/`.icon-download`, wait up to 5×1.2s for skeleton `td` cells to populate (returning `[]` only if `"no result found"` appears), and raise an explicit `RuntimeError` rather than silently returning `[]` if extraction fails.
- Verification run:
  - `.\.venv\Scripts\ruff.exe check app api tests alembic` -> `All checks passed!`
  - `.\.venv\Scripts\python.exe -m pytest -v` -> `11 passed, 1 warning in 4.92s` (run in isolated temp SQLite DB with `indigo_mode="fixture"` and `ndc_mode="fixture"`)
  - `npm run build` (`tsc -b && vite build`) -> `✓ 1600 modules transformed.`, `✓ built in 5.34s`
- Intentionally unchanged / limitation:
  - Live authenticated download inside `/transaction-report` after clicking `My Report` was not tested end-to-end because the saved portal session cookie from `19:58 IST` had expired by `00:55 IST`.

---

## Iteration 21 — Add Gmail IMAP OTP auto-capture, auto-relogin, and live Run Price Check

### Last update

`2026-12-16 12:58 IST` · Commit: `pending` — `feat: add Gmail IMAP auto-OTP relogin and live portal price check`

### Expected change and Functioning

- Eliminate repetitive manual OTP re-entry when the IndiGo Agent Portal session expires by connecting Gmail via IMAP App Password and automatically re-authenticating in the background.
- Make **Run Price Check** operational using the already-connected `main_pnr` Agent Portal account when a separate `search_pricing` account or IndiGo NDC API is not configured yet, and wire live IndiGo flight availability search extraction.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\app\imap_otp.py`:
  - Created Gmail IMAP helper (`imap.gmail.com:993`) with `normalize_app_password`, `test_gmail_imap`, and `fetch_recent_indigo_otp` (matches recent IndiGo/OTP emails received after login initiation using `extract_otp_from_email`).
- `c:\Users\goenk\Desktop\Travelcrm\app\db.py`:
  - Added `VendorConnection.encrypted_imap_app_password` column and SQLite additive upgrade entry in `_SQLITE_MIGRATION_COLUMNS`.
- `c:\Users\goenk\Desktop\Travelcrm\app\connectors\indigo.py`:
  - Added `PortalSessionExpiredError` and live `_parse_flight_search_json` mapper for IndiGo `flightsearch/v3/flight/search` responses.
  - Replaced the placeholder `search_flights()` error with live Playwright booking-widget automation on `settings.indigo_portal_url` (`From`, `To`, calendar `[data-date]` navigation, `Search`, and JSON availability response capture) supporting explicit `account_role`.
- `c:\Users\goenk\Desktop\Travelcrm\app\monitor.py`:
  - Added `wait_and_capture_otp` and `auto_relogin_portal_connection` to automatically restart portal login, poll `OtpInbox` + Gmail IMAP for the fresh OTP, verify session cookies, and retry `sync_portal_pnrs_for_conn` / `fetch_live_offers_for_bucket`.
  - Updated `_select_portal_fare_connection` to prefer `search_pricing` and fall back cleanly to `main_pnr`.
  - Prevented advancing `next_check_at` on failed bucket checks and returned `succeeded`, `failed`, and `first_error` in `run_monitoring_cycle`.
- `c:\Users\goenk\Desktop\Travelcrm\app\main.py`:
  - Accepted optional `imap_app_password` on `POST /api/v1/connectors/indigo/connect` (validating Gmail IMAP login before encrypted save, polling IMAP during initial connect, and exposing `imap_auto_otp` on `ConnectorPublicOut`).
  - Allowed `main_pnr` fallback in `_ensure_any_fare_source_connected`, exposed `last_error` on `GET /api/v1/pnr-watches`, and added `enforce_due` query support on `POST /api/v1/cron/check-pnrs`.
- `c:\Users\goenk\Desktop\Travelcrm\src\lib\api.ts`, `src\pages\ConnectorsPage.tsx`, `src\pages\PriceWatchPage.tsx`:
  - Added `Gmail App Password (for Auto-OTP)` input and `Auto-OTP Active` status pill on **Suppliers**, updated manual **Run Price Check** to call `enforce_due=false`, and surfaced bucket failures and per-PNR `last_error` in **Price Watch**.
- `c:\Users\goenk\Desktop\Travelcrm\tests\test_app.py`:
  - Added `test_gmail_imap_otp_capture_and_auto_relogin` covering mocked Gmail IMAP OTP extraction and transparent re-login + `main_pnr` fallback on `PortalSessionExpiredError`.
- Verification run (`2026-12-16 12:58`):
  - `.\.venv\Scripts\ruff.exe check app api tests alembic` -> `All checks passed!`
  - `.\.venv\Scripts\python.exe -m pytest -v` -> `12 passed, 1 warning in 7.37s` (isolated temporary SQLite DB with `indigo_mode="fixture"` and `ndc_mode="fixture"`)
  - `npm run build` (`tsc -b && vite build`) -> `✓ 1600 modules transformed.`, `✓ built in 8.67s`
- Intentionally unchanged / live caveat:
  - `fetch_pnrs()` scope was left unchanged on the Agent Portal fallback path; live Gmail IMAP OTP re-login and live `search_flights()` against an active signed-in session await end-to-end confirmation after entering your Gmail App Password in Suppliers.

---

## Iteration 22 — Add on-demand manual OTP modal dialog on expired portal session

### Last update

`2026-12-16 15:10 IST` · Commit: `pending` — `feat: prompt inline OTP dialog on session expiry and auto-retry action`

### Expected change and Functioning

- Until a Gmail App Password is configured, automatically trigger a fresh IndiGo portal login whenever a session expires during **Sync PNRs**, **Run Price Check**, **Check Now**, or **Search Fares**, and pop open an inline OTP dialog box right on the active page so the user can enter the OTP once without visiting **Suppliers** or re-entering their password—then automatically verify and retry the action.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\app\monitor.py`:
  - Added `PortalOtpRequiredError` and `is_portal_connection_usable`, updated `wait_and_capture_otp` to skip 75s IMAP polling when no Gmail App Password is configured, and stopped `run_monitoring_cycle` immediately on Bucket #1 `PortalOtpRequiredError` (marking `job.status = "awaiting_otp"`) so IndiGo sends only a single OTP email instead of retrying across every bucket.
- `c:\Users\goenk\Desktop\Travelcrm\app\main.py`:
  - Returned structured HTTP `409` JSON (`otp_required: true`, `account_role`, `otp_email_id`, `login_id`, `detail`) from `sync-pnrs`, `search/flights`, `pnr-watches/{id}/check`, and `cron/check-pnrs` when `PortalOtpRequiredError` occurs.
  - Added `POST /api/v1/connectors/indigo/retrigger-otp` to re-send an OTP using saved credentials, and used `is_portal_connection_usable` in `_ensure_any_fare_source_connected` and `sync_pnrs_from_main_account`.
- `c:\Users\goenk\Desktop\Travelcrm\src\lib\api.ts` & `c:\Users\goenk\Desktop\Travelcrm\src\components\OtpPromptModal.tsx`:
  - Added `OtpRequiredError`, `retriggerIndigoOtp`, and a reusable **Enter IndiGo Verification OTP** modal dialog (`Verify & Continue`, `Resend OTP`, `Cancel`).
- `c:\Users\goenk\Desktop\Travelcrm\src\pages\PriceWatchPage.tsx` & `c:\Users\goenk\Desktop\Travelcrm\src\pages\MetaSearchPage.tsx`:
  - Caught `OtpRequiredError` on **Sync PNRs**, **Run Price Check**, **Check Now**, and **Search Fares**, opening the OTP modal directly in place and automatically re-running the interrupted action after verification.
- `c:\Users\goenk\Desktop\Travelcrm\tests\test_app.py`:
  - Extended `test_gmail_imap_otp_capture_and_auto_relogin` to verify HTTP `409` `otp_required` prompt, `retrigger-otp`, `verify-otp`, and automatic retry recovery.
- Verification run (`2026-12-16 15:10`):
  - `.\.venv\Scripts\ruff.exe check app api tests alembic` -> `All checks passed!`
  - `.\.venv\Scripts\python.exe -m pytest -v` -> `12 passed, 1 warning in 15.21s` (isolated temporary SQLite DB with `indigo_mode="fixture"` and `ndc_mode="fixture"`)
  - `npm run build` (`tsc -b && vite build`) -> `✓ 1601 modules transformed.`, `✓ built in 19.01s`

---

## Iteration 23 — Fix visible airport selector and partner portal calendar navigation

### Last update

`2026-12-16 15:56 IST` · Commit: `pending` — `fix: target visible airport row and partner calendar controls during live search`

### Expected change and Functioning

- Resolve the `500 Internal Server Error` during `Run Price Check` caused by `PlaywrightError: Locator.click: Element is not visible` on hidden `.city-selection-header-pill-item` elements inside IndiGo's booking widget, and support the partner portal's `react-date-range` calendar DOM across future months up to April 2027.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\app\connectors\indigo.py`:
  - Added `_select_widget_airport()` to sequentially type the IATA code, skip `.city-selection-header`, `.pop-over-header-mobile`, `.sr-only`, and `.no-airport-found` elements, mark the matching visible airport row with `data-pw-pick='1'`, and trigger a real Playwright click.
  - Added `_select_widget_date()` handling both `[data-date]` (retail) and `.rdrMonth` / `.rdrMonthName` + `dispatch_event("click")` on `button.rdrNextButton` (partner portal).
  - Updated `_do_search()` response listener to match `"flight/search"`, `"flightsearch"`, or `"availability"` JSON containing `data.trips`, avoid redundant reloads when already authenticated, and wrap `PlaywrightError` into `RuntimeError` so single-bucket errors never return HTTP 500.
- Verification run (`2026-12-16 15:56`):
  - `.\.venv\Scripts\ruff.exe check app api tests alembic` -> `All checks passed!`
  - `.\.venv\Scripts\python.exe -m pytest -v` -> `12 passed, 1 warning in 6.33s`
  - `npm run build` (`tsc -b && vite build`) -> `✓ 1601 modules transformed.`, `✓ built in 3.79s`
  - Live browser widget verification (`verify_live_widget.py` on `goindigo.in`): selected `DEL → BOM` (`2026-12-20`) and captured `144` live `FlightOffer`s cleanly; partner calendar navigation (`test_dispatch_next.py` on `access.goindigo.in`) stepped cleanly to `April 2027` (`Departure Date | 24 Apr | Saturday` verified in `verify_access_widget.py` for calendar selection).

---

## Iteration 24 — Run price check asynchronously with live progress and OTP resume

### Last update

`2026-12-16 16:21 IST` · Commit: `pending` — `feat: run price check asynchronously with live progress and OTP resume`

### Expected change and Functioning

- Replace the blocking `Run Price Check` call with a single-flight background monitoring job returning HTTP `202` immediately, streaming real-time progress and live table/alert updates every 2.5 seconds, prioritizing soonest travel dates first, trimming Playwright wait overhead, cleaning up stale interrupted jobs on server restart, and pausing/resuming cleanly from the exact remaining unchecked buckets whenever IndiGo requests a manual OTP mid-run.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\app\db.py`:
  - Extended `JobRun` with `buckets_total`, `buckets_completed`, `current_step`, `otp_account_role`, `otp_email_id`, `otp_login_id`, and `cancel_requested`, plus SQLite additive upgrade columns in `_SQLITE_MIGRATION_COLUMNS["job_runs"]`.
- `c:\Users\goenk\Desktop\Travelcrm\app\monitor.py`:
  - Added `mark_interrupted_jobs`, `_resolve_resume_cutoff`, `start_async_monitoring_job`, and `cancel_monitoring_job`.
  - Updated `run_monitoring_cycle` to support `existing_job_id`, `include_sync`, `skip_checked_since`, and `cancel_event`, sort buckets by earliest `travel_date` ascending, update per-bucket progress & `PnrWatch` rows immediately, and pause cleanly on `PortalOtpRequiredError` with OTP challenge metadata saved on `JobRun`.
- `c:\Users\goenk\Desktop\Travelcrm\app\connectors\indigo.py`:
  - Replaced fixed 2.5s–3s sleeps after `page.goto()` in `_do_search()` with element-readiness waits (`wait_for_selector`).
- `c:\Users\goenk\Desktop\Travelcrm\app\main.py`:
  - Called `mark_interrupted_jobs()` inside `lifespan`, added `AsyncCheckRequest` and `_serialize_job`, and exposed `POST /api/v1/price-watch/run-async`, `GET /api/v1/jobs/{job_id}`, and `POST /api/v1/jobs/{job_id}/cancel` while keeping `POST /api/v1/cron/check-pnrs` backwards-compatible.
- `c:\Users\goenk\Desktop\Travelcrm\src\lib\api.ts` & `c:\Users\goenk\Desktop\Travelcrm\src\pages\PriceWatchPage.tsx`:
  - Added `startAsyncPriceCheck`, `getJobStatus`, and `cancelJobRun`, replaced blocking **Run Price Check** with instant async job launch + 2.5s live polling (`Live Fare Check Running` progress bar, **Stop** button, **Enter OTP & Resume** / **Resume Remaining** banner, and live row/alert refreshes).
- `c:\Users\goenk\Desktop\Travelcrm\tests\test_app.py`:
  - Added `test_async_background_job_progress_otp_resume_and_cancel` covering earliest-date ordering, live bucket counters, mid-run `awaiting_otp` pause, manual OTP verification, exact remaining-bucket resume, and job cancel.
- Verification run (`2026-12-16 16:21`):
  - `.\.venv\Scripts\ruff.exe check app api tests alembic` -> `All checks passed!`
  - `.\.venv\Scripts\python.exe -m pytest -v` -> `13 passed, 1 warning in 10.17s` (isolated temporary SQLite DB with `indigo_mode="fixture"` and `ndc_mode="fixture"`)
  - `npm run build` (`tsc -b && vite build`) -> `✓ 1601 modules transformed.`, `✓ built in 7.61s`

---

## Iteration 25 — Switch live fare search to goindigo.in and fix BEM airport selector

### Last update

`2026-12-16 17:00 IST` · Commit: `pending` — `fix: use live goindigo search endpoint and BEM airport selectors`

### Expected change and Functioning

- Eliminate the partner portal `button:has-text('Search') aria-disabled="true"` failure and support both domestic and international IndiGo airport rows (`role="button"` vs autocomplete `normal-city-wrapper` rows without `role="button"`) cleanly with zero OTP prompts required during price searches.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\app\db.py`:
  - Added `Settings.indigo_search_url: str = "https://www.goindigo.in/"` dedicated to live public fare lookups while keeping `indigo_portal_url` isolated for `main_pnr` Agent Portal PNR syncing.
- `c:\Users\goenk\Desktop\Travelcrm\app\connectors\indigo.py`:
  - Updated `_select_widget_airport()` to match `.city-selection__list .city-selection__list-item:visible` filtered by exact IATA code in `.city-selection__list-item--info__right` (`re.IGNORECASE`), eliminating element detachment and international city mismatches.
  - Updated `IndiGoConnector.search_flights()` (`_do_search`) to load `settings.indigo_search_url` inside the isolated `search_pricing` actor (freeing `main_pnr` from session expiry during price checks), guard against disabled Search buttons, and parse live `flightsearch/v3/flight/search` responses.
- Verification run (`2026-12-16 17:00`):
  - `.\.venv\Scripts\ruff.exe check app api tests alembic` -> `All checks passed!`
  - `.\.venv\Scripts\python.exe -m pytest -v` -> `13 passed, 1 warning in 8.47s` (isolated temporary SQLite DB with `indigo_mode="fixture"` and `ndc_mode="fixture"`)
  - `npm run build` (`tsc -b && vite build`) -> `✓ 1601 modules transformed.`, `✓ built in 4.87s`
  - Live `IndiGoConnector.search_flights()` verification (`test_real_connector_search.py`, 30s total):
    - `JAI -> STV (2026-12-17)` -> `4` offers (`6E-715 Saver ₹8,451.0`, `Flexi Plus ₹8,609.0`, `Super 6E ₹9,134.0`)
    - `CCU -> JAI (2026-12-24)` -> `16` offers (`6E-416 Saver ₹12,875.0`, ...)
    - `MAA -> BKK (2026-12-20)` -> `4` offers (`6E-1385 Saver ₹18,440.0`, `Flexi Plus ₹18,702.0`, ...)

## Iteration 26 — Implement isolated Electron IndiGo connector module

### Last update

`2026-12-17 18:10 IST` · Commit: `feat: add isolated Electron IndiGo connector with manual OTP and rate-limit circuit breaker`

### Expected change and Functioning

Implement Phase 1 of the approved isolated Electron IndiGo connector architecture:
- Isolated persistent Electron session (`persist:b2c-indigo`) for `https://www.goindigo.in` (and manage-booking URL `https://www.goindigo.in/edit-booking.html`) with no CDP debugger attachment (`noDebugger: true`, `devTools: false`, `contextIsolation: true`, `sandbox: true`).
- Stealth main-world `Proxy` interception over `window.fetch` and `XMLHttpRequest.prototype.open`/`send` via preload IPC (`indigo:captured-api-event`), strictly matching the 6 whitelisted `goindigo.in` API origins.
- Scaffolded `OtpProvider` interface (`autoCaptureOtp()` stub returning `null`) paired with `ManualDialogOtpProvider` and a dedicated React `ConnectorOtpModal` (2–5 min configurable timeout, default 180 s, countdown timer, and Cancel support).
- Priority rate limiter (`concurrency = 1`, `LIVE_USER` over `BACKGROUND`, `3000–5000 ms` base cooldown + `500–1500 ms` jitter, `8/min` and `60/hr` sliding windows) and exponential-backoff circuit breaker (`403`, `429`, `"Access Denied"`, `"Your access has been restricted"`, stepping `5 min -> 15 min -> 30 min`).

### Edits made

- Added Electron connector core modules: `electron/connectors/indigo/config.ts`, `electron/connectors/indigo/circuit-breaker.ts`, `electron/connectors/indigo/rate-limiter.ts`, `electron/connectors/indigo/otp-provider.ts`, `electron/connectors/indigo/preload-indigo.ts`, and `electron/connectors/indigo/controller.ts`.
- Added Electron main process and UI preload bridge: `electron/main.ts` and `electron/preload-ui.ts`, plus `scripts/build-electron.mjs` and `scripts/dev-electron.mjs` (`build:electron`, `dev:electron`, `test:connector` scripts in `package.json`, `dist-electron/` in `.gitignore`).
- Added frontend desktop integration: `src/types/electron.d.ts`, `src/components/ConnectorOtpModal.tsx`, and the IndiGo Isolated Desktop Relay section in `src/pages/ConnectorsPage.tsx`.
- Added Node connector unit tests in `tests/connector.test.ts`.
- Verification run: `npm run build:electron` (exit 0), `npm run test:connector` (`4/4` passing, exit 0), `npm run build` (`tsc -b && vite build`, 1602 modules, exit 0), `ruff check app api tests alembic` (exit 0), `pytest -v` (`13 passed`, exit 0). Interactive live Electron GUI verification against `goindigo.in` left for user run via `npm run dev:electron`.

## Iteration 27 — Convert isolated IndiGo connector from Electron desktop to deployed website

### Last update

`2026-12-17 18:37 IST` · Commit: `refactor: move isolated IndiGo connector, stealth proxy capture, rate limiter, circuit breaker, and manual OTP timer to web backend and UI`

### Expected change and Functioning

Replace the Electron desktop connector setup with a fully server-hosted + browser-accessible architecture suited for website deployment:
- Remove Electron desktop scaffolding, scripts, preload IPC wrappers, and `electron` npm devDependency.
- Enforce isolated browser sessions, stealth main-world `fetch` + `XMLHttpRequest` Proxy interception across IndiGo's 6 whitelisted API origins, human-like typing/mouse pacing, single-concurrency priority rate limiting (`LIVE_USER` > `BACKGROUND`, 3–5 s cooldown + 0.5–1.5 s jitter, `8/min`, `60/hr`), and `403`/`429`/WAF exponential-backoff circuit breaking (`5 min -> 15 min -> 30 min`) directly inside the FastAPI + Playwright backend.
- Expose live web guard status, manual cooldown reset, and Edit-Booking inspection endpoints, plus a configurable 2–5 minute countdown timer inside the web OTP dialog (`OtpPromptModal`).

### Edits made

- Deleted Electron desktop files: `electron/*`, `scripts/build-electron.mjs`, `scripts/dev-electron.mjs`, `src/types/electron.d.ts`, `src/components/ConnectorOtpModal.tsx`, `tests/connector.test.ts`; uninstalled `electron` from `package.json` and cleaned `.gitignore`.
- Created [indigo_guard.py](file:///c:/Users/goenk/Desktop/Travelcrm/app/connectors/indigo_guard.py) implementing `IndiGoCircuitBreaker`, `IndiGoRateLimiter`, `RequestPriority`, `OtpProvider`, `ManualWebOtpProvider`, `is_whitelisted_indigo_url()`, and singleton `indigo_guard`.
- Updated [indigo.py](file:///c:/Users/goenk/Desktop/Travelcrm/app/connectors/indigo.py) with stealth `add_init_script` main-world `Proxy` interception (`window.fetch` / `XMLHttpRequest`), human-like keystroke/mouse pacing, block-marker detection, `indigo_guard.run_guarded` serialization, and `inspect_manage_booking()`.
- Updated [monitor.py](file:///c:/Users/goenk/Desktop/Travelcrm/app/monitor.py) to check `indigo_guard.otp_provider` and halt monitoring cycles cleanly when `CircuitOpenError` trips.
- Updated [main.py](file:///c:/Users/goenk/Desktop/Travelcrm/app/main.py) with `/api/v1/connectors/indigo/guard-status`, `/reset-cooldown`, `/manage-booking`, and `LIVE_USER` priority scoping for interactive search and PNR checks.
- Updated [api.ts](file:///c:/Users/goenk/Desktop/Travelcrm/src/lib/api.ts), [OtpPromptModal.tsx](file:///c:/Users/goenk/Desktop/Travelcrm/src/components/OtpPromptModal.tsx), and [ConnectorsPage.tsx](file:///c:/Users/goenk/Desktop/Travelcrm/src/pages/ConnectorsPage.tsx) to show live web guard telemetry, cooldown reset, Edit-Booking inspection, and countdown-enabled manual OTP modal directly in the website.
- Added `test_indigo_web_guard_whitelist_breaker_limiter_and_endpoints` in [test_app.py](file:///c:/Users/goenk/Desktop/Travelcrm/tests/test_app.py).
- Verified with `ruff check` (All checks passed), `npm run build` (`tsc -b && vite build`, 1601 modules built cleanly), and `pytest -v` (`14 passed`).

## Iteration 28 — Full-stack Web Price Watch (/bookings/price-watch), deduplicated scheduler, and Redis supplier guard

### Last update

`2026-12-17 19:08 IST` · Commit: `feat: implement SaaS web Price Watch schema, deduplicated scheduler, Redis supplier guard, and /bookings/price-watch UI`

### Expected change and Functioning

Design and build the full-stack, web-only Price Watch feature (`/bookings/price-watch`) layered onto `indigo_guard`:
- Tenant-gated database schema (`tenants`, `bookings`, `price_watches`, `price_watch_snapshots` with minor-unit integer pricing and JSON/JSONB metadata) plus Alembic migration `0002_price_watch_saas.py`.
- Redis-coordinated per-supplier token-bucket / sliding-window rate limiter (`concurrency = 1`, `8/min`, `60/hr`, cooldown + jitter) and shared `5m -> 15m -> 30m` exponential-backoff circuit breaker (`pw:cb:*`, `pw:rl:*`), never counting circuit-breaker deferrals as permanent watch failures.
- 5-minute `arq` + manual tick deduplicated scheduler grouping due watches by `(tenant_id, supplier_code, origin, destination, depart_date, cabin_class, corporate_code)` with adaptive re-check intervals (`4-6h` inside 7 days of departure, `12-24h` beyond 7 days, randomized jitter), minor-unit fare diffing against configurable ₹200 / 2% threshold, snapshot history, and `failing` state after 3 consecutive non-breaker failures.
- `/bookings/price-watch` web UI with `?status=` tab filtering (`All`, `Price Dropped`, `Failing`, `Paused`), KPIs, `PriceWatchCard` actions (`Re-check Now`, `Pause/Resume`, `Resolve Failure`, `Snapshots`), and conditional `PriceWatchUnpaidBanner`.

### Edits made

- Added `AgencyTenant`, `Booking`, `PriceWatch`, and `PriceWatchSnapshot` models + default tenant seed in [db.py](file:///c:/Users/goenk/Desktop/Travelcrm/app/db.py) and [0002_price_watch_saas.py](file:///c:/Users/goenk/Desktop/Travelcrm/alembic/versions/0002_price_watch_saas.py).
- Added per-supplier Redis circuit breaker & window coordination + `get_supplier_guard()` in [indigo_guard.py](file:///c:/Users/goenk/Desktop/Travelcrm/app/connectors/indigo_guard.py).
- Implemented minor-unit evaluation, adaptive scheduling, failure classification (`OTP_REQUIRED`, `CREDENTIALS_EXPIRED`, `INVALID_PNR`, `SUPPLIER_ERROR`), snapshots, and `run_scheduler_tick()` in [monitor.py](file:///c:/Users/goenk/Desktop/Travelcrm/app/monitor.py) and 5-minute `arq` cron in [worker.py](file:///c:/Users/goenk/Desktop/Travelcrm/app/worker.py).
- Exposed SaaS tenant & Price Watch endpoints in [main.py](file:///c:/Users/goenk/Desktop/Travelcrm/app/main.py).
- Built web components [PriceWatchCard.tsx](file:///c:/Users/goenk/Desktop/Travelcrm/src/components/PriceWatchCard.tsx), [PriceWatchUnpaidBanner.tsx](file:///c:/Users/goenk/Desktop/Travelcrm/src/components/PriceWatchUnpaidBanner.tsx), updated [PriceWatchPage.tsx](file:///c:/Users/goenk/Desktop/Travelcrm/src/pages/PriceWatchPage.tsx), [api.ts](file:///c:/Users/goenk/Desktop/Travelcrm/src/lib/api.ts), [App.tsx](file:///c:/Users/goenk/Desktop/Travelcrm/src/App.tsx), [Layout.tsx](file:///c:/Users/goenk/Desktop/Travelcrm/src/components/Layout.tsx), [HomePage.tsx](file:///c:/Users/goenk/Desktop/Travelcrm/src/pages/HomePage.tsx), and [MetaSearchPage.tsx](file:///c:/Users/goenk/Desktop/Travelcrm/src/pages/MetaSearchPage.tsx).
- Added end-to-end test `test_saas_price_watch_dedup_adaptive_snapshots_failure_streak_and_breaker` in [test_app.py](file:///c:/Users/goenk/Desktop/Travelcrm/tests/test_app.py).
- Verification: `ruff check` passed, `npm run build` (`tsc -b && vite build`) built 1603 modules, and `pytest -v` passed all 15 tests.

## Iteration 29 — Remove off-screen Chrome window placement for Playwright sessions

### Last update

`2026-12-17 19:21 IST` · Commit: `fix: open Playwright Chrome sessions on-screen instead of off-screen at -32000,-32000`

### Expected change and Functioning

Allow the user to click, open, and inspect the Playwright Chrome profile/window directly on Windows instead of pushing the window off-screen.

### Edits made

- Removed `--window-position=-32000,-32000` from [indigo.py](file:///c:/Users/goenk/Desktop/Travelcrm/app/connectors/indigo.py) so Playwright opens Chrome normally (`--window-size=1280,900`).
- Changed `indigo_background_window` default from `True` to `False` in [db.py](file:///c:/Users/goenk/Desktop/Travelcrm/app/db.py).
- Verified with `ruff check` and `pytest -v`.

## Iteration 30 — Auto-relaunch closed Playwright browser context and retry cleanly

### Last update

`2026-12-17 19:25 IST` · Commit: `fix: auto-relaunch closed Playwright Chrome context and retry once on TargetClosed`

### Expected change and Functioning

Prevent `Page.goto: Target page, context or browser has been closed` errors when the Chrome window is closed or its context drops:
- Detect target/browser/context-closed exceptions via `_is_target_closed_error()` inside `_PlaywrightRoleActor._run_loop()`.
- Automatically close stale handles, relaunch a fresh persistent Chromium context via `_open_context()` + `_ensure_live_page()`, re-inject the stealth Proxy script, and retry the operation once transparently.

### Edits made

- Updated `_PlaywrightRoleActor` in [indigo.py](file:///c:/Users/goenk/Desktop/Travelcrm/app/connectors/indigo.py) with `_is_target_closed_error()`, `_open_context()`, `_ensure_live_page()`, and automatic one-shot recovery.
- Added closed-target error detection coverage in [test_app.py](file:///c:/Users/goenk/Desktop/Travelcrm/tests/test_app.py).
- Verified with `ruff check` (All checks passed) and `pytest -v` (15 passed).

## Iteration 31 — Fix IndiGo search token readiness and remove JS prototype proxy interference

### Last update

`2026-12-17 20:08 IST` · Commit: `fix: wait for IndiGo token/validate handshake and capture API responses passively without mutating fetch/XHR`

### Expected change and Functioning

Resolve why automated Playwright searches on `https://www.goindigo.in/` showed `"No flights found / No Data Available"` while manual browser searches returned live fares:
- Replace `add_init_script` JS `Proxy` overrides on `window.fetch` / `XMLHttpRequest` / `navigator.webdriver` (which triggered Akamai CORS failures on `flightsearch/v3/flight/search`) with passive `context.on("response", _record_whitelisted_response)` capture.
- Wait for IndiGo's `POST /login/v2/token/validate` handshake on page load (instead of skipping on cached `localStorage.bw_cntxt_val`) and dismiss the cookie banner before clicking Search so anonymous session authorization (`roleCode=wwwa`) is active.

### Edits made

- Updated [indigo.py](file:///c:/Users/goenk/Desktop/Travelcrm/app/connectors/indigo.py) to replace `_build_stealth_proxy_init_script()` with `_record_whitelisted_response()`, remove `ctx.add_init_script(...)`, accept cookie consent (`#acceptAllBtn` / `Accept All`), and wait for fresh `token/validate` `200 OK` before submitting search.
- Live unauthenticated Playwright check (`IndigoConnector().search_flights("DEL", "BOM", +10d, "Economy")`) returned `144` live offers.
- Verified offline suite with `ruff check` (All checks passed) and `pytest -v` (15 passed).

## Iteration 32 — Update manual Price Watch checks, deduplicate legs, and slow IndiGo requests

### Last update

`2026-12-17 22:51 IST` · Commit: `pending` — `fix: update price watch checks and reduce IndiGo request rate`

### Expected change and Functioning

- Make asynchronous **Run Price Check** update canonical `price_watches` records and `price_watch_snapshots`, while keeping the legacy PNR cron path intact.
- Reduce IndiGo portal search pacing and dismiss visible consent/promotion overlays before interacting with search controls; continue stopping on WAF blocks rather than bypassing them.
- Show and process one record per tenant-scoped PNR flight leg, including legacy duplicate rows.

### Edits made

- Updated `app/monitor.py` so the async manual job evaluates `PriceWatch` records and snapshots, while the existing cron/worker path continues evaluating `PnrWatch` records. Added logical-leg deduplication to the manual and scheduled PriceWatch runs.
- Updated `app/main.py` to deduplicate Price Watch list items and KPI counts without deleting historical rows.
- Updated `app/connectors/indigo_guard.py` to enforce a 15–25 second cooldown and a 3-request-per-minute cap; the existing 403/429 circuit breaker remains active.
- Updated `app/connectors/indigo.py` to close visible cookie/promotion overlays before airport, date, and Search interactions, reporting failed dismissals instead of proceeding into a stalled click.
- Added coverage in `tests/test_app.py` for snapshot updates after async checks, legacy duplicate suppression, and the lower request limits.
- Verification: focused Python tests passed (3); full `pytest -q` passed (15); `ruff check` passed; Pylance syntax checks passed for changed Python files.

## Iteration 33 - Route IndiGo searches directly to the flight-search page

### Last update

`2026-12-17 23:35 IST` - Commit: `pending` - `fix: navigate directly to IndiGo flight search after Explore redirect`

### Expected change and Functioning

- Avoid waiting for the booking widget on `/explore-destination.html`, which does not expose the expected airport selector.
- Open IndiGo's booking flight-search route directly and recover once if the configured homepage redirects to Explore Destination.
- Report the final URL when IndiGo still does not load the expected widget.

### Edits made

- Changed the default `indigo_search_url` in `app/db.py` to `https://www.goindigo.in/booking/flight-search.html`.
- Added a guarded route fallback in `app/connectors/indigo.py`; WAF responses continue to trip the existing circuit breaker before any fallback.
- Added a regression test in `tests/test_app.py` for the homepage redirect to `/explore-destination.html`.
- Verification: redirect regression test passed; full `pytest -q` passed (16); Ruff and Pylance syntax checks passed.

## Iteration 34 - Restore IndiGo homepage search URL

### Last update

`2026-12-18 00:04 IST` - Commit: `pending` - `fix: restore IndiGo homepage as search entry point`

### Expected change and Functioning

- Use `https://www.goindigo.in/` as the primary Playwright entry point; the dedicated `/booking/flight-search.html` route returned 404.
- If the homepage redirects to `/explore-destination.html`, return to the homepage once and report the resulting URL if the search widget remains unavailable.

### Edits made

- Restored the `indigo_search_url` default in `app/db.py` and the Explore Destination recovery target in `app/connectors/indigo.py` to `https://www.goindigo.in/`.
- Updated the redirect regression test in `tests/test_app.py` to verify the homepage is opened again.
- Verification: redirect regression test passed; full `pytest -q` passed (16); Ruff and Python syntax checks passed.

## Iteration 35 - Phase 1: reliable active-PNR import from the main IndiGo account

### Last update

`2026-12-18 IST` - Commit: `pending` - `fix: merge transaction report rows per PNR and retire cancelled/changed/flown watches`

### Expected change and Functioning

- Main account is used only to import PNRs; the Transaction Report CSV is the single trusted source (it carries paid amount, pax count and corporate code).
- Each PNR's rows (booking, add-ons, date changes, refunds) are merged: the latest row gives the current itinerary; a refund row alone no longer marks a PNR cancelled; net BaseFare <= 0 does.
- PNRs whose original booking is older than the report window are reported as "fare unknown" and not enrolled.
- Cancelled, itinerary-changed and flown legs stop being watched and are hidden from the default Price Watch list.
- New manual path: staff can upload the Transaction Report CSV (Agent Portal -> My Report) without any automated login on the main account.

### Edits made

- `app/connectors/indigo.py`: new `analyze_transaction_report_csv` + `TransactionReportSummary`; keeps `BookingPromoCode` (corporate code), `ProductClass`, `PaxCount`; fixed `_map_cabin` (only Stretch `BR`/`BC` = Business). `fetch_pnr_report` sets the report From/To range (`indigo_report_lookback_days`, default 180) and reports whether it could; removed the My Bookings table scrape that stored `paid_fare=1.0`.
- `app/monitor.py`: `apply_transaction_report`, `retire_closed_pnr_watches`, `sync_portal_report_for_conn`; existing watches get updated fare/pax/corporate code on re-sync. Closed statuses: `cancelled`, `changed`, `flown`.
- `app/main.py`: `POST /api/v1/connectors/indigo/import-transaction-report`; `sync-pnrs` returns counts and warnings; list endpoint hides closed watches unless filtered and adds `closed_count`.
- `app/db.py`: `indigo_report_lookback_days` setting.
- Frontend: "Import Transaction Report" button and sync summary on Price Watch page; badges for Cancelled / Itinerary Changed / Flown.
- Verification on the real Nov-2026 report (1,112 rows, 677 PNRs, reference date 10-Nov): 444 active, 65 cancelled, 21 flown, 147 fare-unknown (booked before Nov); the old parser wrongly dropped 82 active PNRs as cancelled.
- Tests: 3 new tests pass; `pytest -q` 16 passed, 4 failing tests are pre-existing and unchanged (stale mocks in search/OTP tests). Frontend `tsc` and `vite build` pass.
- Not verified live: the Agent Portal date-range inputs (selectors are best-effort; the sync warns when they could not be set).

## Iteration 36 - Phase 2: live corporate fare search via the secondary account only

### Last update

`2026-12-18 IST` - Commit: `pending` - `feat: route fare checks through signed-in secondary corporate account with background pacing`

### Expected change and Functioning

- Fare searches run only through the secondary `search_pricing` account, signed in; the main booking account is refused for searching, and logged-out searching is no longer allowed (`INDIGO_SEARCH_REQUIRES_LOGIN=true`).
- An expired search-account session triggers the existing re-login/OTP flow for that account.
- The booking's corporate/promo code is typed into the search form; if IndiGo returns no corporate fares, the check fails with `CORPORATE_FARE_UNAVAILABLE` instead of comparing against non-corporate fares.
- Background checks are spaced 3-5 minutes apart and run only 09:00-20:00 IST; the 5-minute scheduler tick does one lookup and defers the rest instead of blocking. Live user searches keep the short 15-25 s cooldown and are never blocked by office hours.
- Raw fare-search responses (fares only) are kept in `.playwright_profiles/search_samples/` (last 40) to confirm corporate product classes for Phase 3.
- `scripts/validate_search_account.py`: one-day go/no-go run that logs each search to `validation_runs/*.csv` and stops on the first block.

### Edits made

- `app/connectors/indigo.py`: `_ensure_search_account_signed_in`, `_apply_promo_code`, `_save_search_sample`; `search_flights` rejects any role other than `search_pricing`.
- `app/connectors/indigo_guard.py`: background gap, `SearchWindowClosedError`, `seconds_until_office_hours`, `background_wait_seconds`.
- `app/monitor.py`: `fetch_live_offers_for_bucket` requires the search account, retries once after re-login, enforces corporate fares; scheduler tick defers by pacing; new failure codes.
- `app/db.py`, `.env.example`: new `INDIGO_*` settings.
- Tests: 5 new tests (role refusal, search-account use, corporate-fare guard, office hours/spacing, tick deferral); old test that allowed logged-out search replaced. `pytest -q`: 20 passed, the 4 pre-existing failures unchanged.
- Not verified live: sign-in detection on the homepage, the promo/corporate code field selectors, and whether corporate fares appear automatically for the corporate agency ID. The validation script and saved samples are how to check these.

## Iteration 37 - Phase 3: like-for-like fare comparison

### Last update

`2026-12-18 IST` - Commit: `pending` - `feat: compare fares per journey, fare type and passenger, net of rebook cost`

### Expected change and Functioning

- Connecting legs (e.g. RPR-HYD-GOI) are one journey watched as `6E-7556/6E-311` and matched against IndiGo's connecting itinerary, not against separate direct flights. Rule: next leg leaves where the previous landed, within 16 h, and does not return to the journey's origin.
- One-journey PNRs (about 90% of the Nov report: 610 of 677) carry their exact per-passenger fare. Return / multi-city PNRs split the total evenly per journey and are flagged `booked_fare_estimated`: their savings show on the card ("Estimated fare") but never trigger an automatic alert.
- Live offers must have the same product class (fare type) as the booking; a cheaper different fare type is not compared.
- Searches always use one seat, so the live fare is per passenger; savings = (booked - live - rebook cost) x passengers. `INDIGO_ESTIMATED_REBOOK_COST_PER_PAX` defaults to 3000 INR; the percentage threshold now uses the whole booking's value.
- Legacy PNR-watch path also subtracts the rebook cost and checks fare type.

### Edits made

- `app/connectors/indigo.py`: `_group_legs_into_journeys`, `_parse_indigo_dep_datetime`; search parser accepts multi-segment journeys and returns `product_class`.
- `app/connectors/base.py`: `FlightOffer.product_class`, `PnrRecord.fare_is_estimated`.
- `app/db.py` + `alembic/versions/0004_price_watch_fare_type.py`: `price_watches.product_class`, `booked_fare_estimated` (SQLite auto-upgrade verified on a copy of the local DB); `indigo_estimated_rebook_cost_per_pax` setting.
- `app/monitor.py`: comparator checks fare type; evaluation is per-pax and net of rebook cost; bucket keys always search 1 seat.
- Frontend: fare-type, pax and "Estimated fare" badges.
- Tests: 3 new tests (journey grouping, connecting-journey parsing, net like-for-like comparison). `pytest -q`: 23 passed, the 4 pre-existing failures unchanged.
- Assumptions to confirm with saved search samples: the report's `ProductClass` and the search response's `productClass` use the same codes; one-seat `totalFareAmount` is the per-passenger fare. Watches created per leg in Phase 1 are retired as "changed" on the next sync and recreated per journey.

## Iteration 38 - Phase 4: desktop mode for the office laptop

### Last update

`2026-12-18 IST` - Commit: `pending` - `feat: desktop mode with local dashboard, in-process scheduler and Windows shortcuts`

### Expected change and Functioning

- One local process (`desktop/travelwatch_desktop.py`, run with `pythonw.exe`, no console) serves the built dashboard and the API on `127.0.0.1:8765` only, and runs the Price Watch scheduler every 5 minutes in-process (no Redis/arq needed). Pacing and office hours from Phase 2 still apply, so at most one IndiGo check per tick.
- Launching again while running just opens the dashboard; a busy port is reported in the log.
- `desktop/setup.ps1`: venv + packages, dashboard build, `.env` with a freshly generated `APP_ENCRYPTION_KEY` (new installs only), and shortcuts. `install-shortcuts.ps1` / `uninstall-shortcuts.ps1` manage the Start-up and Desktop shortcuts for the current user.
- Scheduler ticks with nothing due no longer create empty job records.

### Edits made

- New `app/desktop.py` (`mount_dashboard`, `run_scheduler_once`, `BackgroundScheduler`), `desktop/` launcher and PowerShell scripts, README section.
- `app/monitor.py`: early return in `run_scheduler_tick` when nothing is due.
- Verification: launcher smoke test in fixture mode on a spare port (health, dashboard, SPA route, static asset, API 404, path-traversal attempt returns the SPA shell, second launch exits and reuses the running instance); `.env` key substitution tested in a scratch folder; new desktop-mode test; `pytest -q` 24 passed, 4 pre-existing failures unchanged.
- Not run: `setup.ps1` / shortcut creation on this machine (they change the user's Start-up folder and install packages); no system-tray icon yet.

## Iteration 39 - Phase 5: pilot tooling (one week on real PNRs)

### Last update

`2026-12-18 IST` - Commit: `pending` - `feat: pilot tracking, alert review and go/no-go report`

### Expected change and Functioning

- Every price check now writes a `price_watch_check_events` row (checked, price_dropped, no_matching_offer, failure code, blocked:*), so a week of live running can be measured.
- Price-drop cards get **Confirmed** / **Wrong alert** buttons (with an optional note) so staff record whether IndiGo really shows the saving; `POST /api/v1/price-watches/{id}/review`.
- `scripts/pilot_report.py --days 7`: go / no-go against the PILOT.md criteria (0 blocks, >=90% checks returned fares, <=20% no-match, >=80% daily coverage, >=5 reviewed drops, >=90% correct); saves to `pilot_reports/`.
- `scripts/inspect_search_samples.py`: compares IndiGo's returned fare-type codes with the bookings' codes and warns when they never match (the main Phase 3 assumption).
- `PILOT.md`: setup checklist, daily 10-minute routine, go / no-go table and tuning guide.

### Edits made

- `app/db.py` + `alembic/versions/0005_price_watch_pilot.py`: check-event table, review fields (SQLite auto-upgrade verified on a copy of the local DB).
- `app/monitor.py`: `record_check_event` from evaluation, failures and breaker blocks (office-hours deferrals are not recorded).
- `app/main.py`, `src/lib/api.ts`, `PriceWatchCard.tsx`, `PriceWatchPage.tsx`: review endpoint and buttons.
- `.gitignore`: `pilot_reports/`, `validation_runs/`, `logs/` (contain PNRs).
- Tests: new pilot test (events, review endpoint, report, sample summary). `pytest -q` 25 passed, the 4 pre-existing failures unchanged.
- The pilot itself has not run: it needs the secondary account connected and a week of live checks on the office laptop.

## Iteration 40 - Fix the 4 long-standing test failures

### Last update

`2026-12-18 IST` - Commit: `pending` - `test: fix stale tests so the suite is green`

### Expected change and Functioning

- No app code changed: all 4 failures were out-of-date tests.
- Explore-destination redirect test: the fake page lacked `count()`, which the CAPTCHA check needs.
- Route-clubbing cron test: the search spy now forwards all arguments (corporate code, account role).
- Gmail OTP auto-relogin and async job OTP pause/resume tests: rewritten for the Phase 2 rule that only the secondary search account searches fares, so session expiry and OTP prompts now belong to `search_pricing`. The relogin test also asserts the main account is never used for search.
- `pytest -q`: 29 passed, 0 failed. Lint clean on tests and scripts.

## Iteration 41 - IndiGo partner login error, sandbox warning, idle scheduler

### Last update

`2026-12-18 IST` - Commit: `pending` - `fix: clear IndiGo login error, keep Chrome sandbox, wait for search account`

### Expected change and Functioning

- Connecting the main account on access.goindigo.in showed IndiGo's "Something went wrong, please try again." after Login. The cause is not visible to the app (the partner portal's login call is outside the captured API origins). The connector now reports it separately from wrong-password errors and warns against repeated retries (account lockout risk).
- Chrome is launched with its normal security sandbox (`chromium_sandbox=True`); removes the "--no-sandbox" warning bar. Launch verified on the office laptop with a blank page.
- The scheduler no longer runs checks while the secondary search account is not connected, so watches stop turning "Failing" with SEARCH_ACCOUNT_NOT_CONNECTED before setup is finished.
- `pytest -q`: 29 passed.

## Iteration 42 - Main account manual; auto-import downloaded reports

### Last update

`2026-12-18 IST` - Commit: `pending` - `feat: auto-import downloaded Transaction Reports; stop automating the main account`

### Expected change and Functioning

- Manual login on access.goindigo.in works in normal Chrome but is refused from the automated window, so the main booking account is no longer automated (`INDIGO_MAIN_ACCOUNT_AUTOMATION=false`): connecting it or "Sync PNRs" returns a clear 409 explaining the download route. No lockout risk from repeated automated logins.
- New `app/report_inbox.py`: the desktop app scans Downloads (or `INDIGO_REPORT_INBOX_DIR`) every 30 s for new or re-downloaded CSVs whose header has RecordLocator (files up to 3 days old, 50 MB), imports them, and remembers what it saw in `.travelwatch/report_inbox.json`. No IndiGo traffic.
- Price Watch page: "Sync PNRs" hidden; a line shows the watched folder and the last import (file, time, active PNRs, journeys) and reloads the cards when a new report lands. `GET /api/v1/connectors/indigo/report-inbox`.
- Verified: the real November report through the auto-import path on a scratch DB (1,112 rows; 85 PNRs still active today, 91 journeys enrolled; second scan imports nothing). `pytest -q` 30 passed.
- Open question: whether the secondary account's login on goindigo.in is refused the same way. If so, automated fare search needs an official route (IndiGo API/NDC access or a B2B aggregator API).


## Iteration 43 — Restore IndiGo Playwright connector stealth flags, date picker wait, Akamai recovery, and response capture

### Last update

`2026-12-18 17:51 IST` · Commit: `pending` — `Fix IndiGo Playwright connector stealth flags, Akamai recovery, date picker wait, and search response capture`

### Expected change and Functioning

Restore reliable live Playwright IndiGo portal connection and flight-search execution in `app/connectors/indigo.py` after earlier refactor commits removed browser stealth flags, `.rdrMonth` date-picker visibility waits, `token/validate` session checks, and robust search JSON capture—causing `ERR_HTTP2_PROTOCOL_ERROR`, login `"Something went wrong"` blocks, premature date-picker failures, and `JSONDecodeError`.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\app\connectors\indigo.py`:
  - Restored `"--disable-blink-features=AutomationControlled"` and `"ignore_default_args": ["--enable-automation"]` alongside `"chromium_sandbox": True` in `_open_context()`.
  - Restored `import random`, humanized `press_sequentially` typing (55–130 ms per character with `.fill()` fallback) in `_fill_field()`, and stepped mouse-move clicking with `.click()` fallback in `_click_control()`.
  - Added `_clear_akamai_bot_cookies()` (clearing `_abck`, `bm_sz`, `bm_sv`, `bm_mi`, `ak_bmsc`) and `_goto_resilient()` in `_open_flight_search_page()` and `start_login()` to recover once from Akamai `ERR_HTTP2_PROTOCOL_ERROR` / stale poisoned profile cookies.
  - Restored waiting for `.rdrMonth:visible, [data-date='...']:visible` in `_select_widget_date()` before scanning month headers/next-month navigation.
  - Added `_has_non_anonymous_token()` (inspecting `token/validate` payload or `localStorage.bw_cntxt_val`) in `_ensure_search_account_signed_in()` and skipped unnecessary passenger selector clicks when `passenger_count == 1`.
  - Replaced `page.expect_response(...)` in `_do_search()` with a `page.on("response", ...)` listener and polling loop that filters out `OPTIONS`, validates HTTP `200` and JSON content-type with `data.trips` (surfacing `403`/`429` blocks), and tracks `token/validate` readiness.
  - Cleaned up unused `PlaywrightTimeoutError` import and ruff lint items (`FURB162`, `S110`, `TRY004`).
- Verification:
  - Live `IndigoConnector.search_flights` smoke run (`CCU -> DEL`, `Economy`) against `https://www.goindigo.in/` returned `242` live offers (run prior to final lint-only cleanup edits).
  - Post-edit checks: `.\.venv\Scripts\ruff.exe check app api tests alembic scripts desktop` passed (`All checks passed!`), `npm run build` (`tsc -b && vite build`) succeeded, and `.\.venv\Scripts\python.exe -m pytest -v` passed all `30` tests.
  - Note: Interactive password + OTP login to `access.goindigo.in` (`search_pricing` / `IND137094`) was not auto-submitted to avoid triggering credential lockouts; retry connecting `search_pricing` in the Suppliers UI (or set `INDIGO_SEARCH_REQUIRES_LOGIN=false` in `.env` if public retail fare checks without login are desired).


## Iteration 44 — Configure 1-check-per-minute background pacing and verify live IndiGo connector

### Last update

`2026-12-18 18:40 IST` · Commit: `pending` — `Set background price-watch pacing to 1 route-date batch per minute`

### Expected change and Functioning

Verify the restored IndiGo Playwright connector against live IndiGo (`www.goindigo.in`), confirm route+date batching collapses multiple bookings on the same flight/route/date into a single search, and configure background/desktop checking to run 1 deduplicated lookup per minute (`60–75s` spacing with jitter) during office hours (`09:00–20:00 IST`) to reduce ban/WAF risk.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\desktop\travelwatch_desktop.py`:
  - Updated `BackgroundScheduler` tick interval from `300` seconds to `60` seconds and updated module docstring accordingly so scheduled background ticks check one due deduplicated route+date batch per minute.
- `c:\Users\goenk\Desktop\Travelcrm\.env` (gitignored runtime config):
  - Updated `INDIGO_BACKGROUND_MIN_GAP_SECONDS=60` and `INDIGO_BACKGROUND_MAX_GAP_SECONDS=75` so both scheduled ticks and manual "Run Price Check" jobs wait `60–75s` (+ `500–1500ms` jitter) between unique route+date searches.
- Intentionally left unchanged:
  - `app/monitor.py` batching logic (`buckets` keyed by `(tenant_id, supplier_code, origin, destination, depart_at.date(), cabin_class, corporate_code, 1)`), `app/connectors/indigo.py` `_SEARCH_INFLIGHT` deduplication, and `app/connectors/indigo_guard.py` circuit breaker (`5m -> 15m -> 30m` on `403`/`429`).
- Verification:
  - Live `IndigoConnector.search_flights` (`CCU -> DEL`, +12 days, `Economy`, `INDIGO_SEARCH_REQUIRES_LOGIN=False`) returned `242` live offers (`6E-2191 Saver B 8980.0 comparable`, etc.).
  - Post-edit checks: `.\.venv\Scripts\ruff.exe check app api tests alembic scripts desktop` passed (`All checks passed!`), `npm run build` (`tsc -b && vite build`) succeeded, and `.\.venv\Scripts\python.exe -m pytest -v` passed all `30` tests.


## Iteration 45 — Activate main-account Transaction Report sync with manual OTP and clean desktop shutdown

### Last update

`2026-12-18 19:06 IST` · Commit: `pending` — `Enable main-account Transaction Report sync with manual OTP fallback and clean desktop Ctrl+C exit`

### Expected change and Functioning

Enable automated Transaction Report retrieval from the main IndiGo booking account (`INDIGO_MAIN_ACCOUNT_AUTOMATION=true`) with manual OTP dialog support when OTP is requested, while keeping all batched route+date fare checks isolated strictly on the secondary `search_pricing` account at `60–75s` intervals.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\.env` (gitignored runtime config):
  - Set `INDIGO_MAIN_ACCOUNT_AUTOMATION=true` so `/api/v1/connectors/indigo/connect` (`main_pnr`), `/api/v1/connectors/indigo/sync-pnrs`, and the UI **Sync PNRs** button are enabled alongside manual `Downloads` auto-import.
- `c:\Users\goenk\Desktop\Travelcrm\app\connectors\indigo.py`:
  - Updated `fetch_pnr_report()` to navigate via `_goto_resilient()` and click report controls via `_click_control()` for Akamai HTTP/2 error recovery and natural interaction pacing.
- `c:\Users\goenk\Desktop\Travelcrm\desktop\travelwatch_desktop.py`:
  - Caught `KeyboardInterrupt` around `uvicorn.Server(config).run()` so `Ctrl+C` exits cleanly without printing a traceback.
- Verification:
  - Post-edit checks: `.\.venv\Scripts\ruff.exe check app api tests alembic scripts desktop` passed (`All checks passed!`), `npm run build` (`tsc -b && vite build`) succeeded, and `.\.venv\Scripts\python.exe -m pytest -v` passed all `30` tests.


## Iteration 46 — Fix IndiGo Partner Login false-positive auth check before modal render

### Last update

`2026-12-18 19:20 IST` · Commit: `pending` — `Fix IndiGo Partner Login false-positive auth check caused by blurred Agent Bal skeleton`

### Expected change and Functioning

Prevent `IndigoConnector.start_login()` from falsely returning `"connected"` when `https://access.goindigo.in/?linkNav=partner-login_header` renders the unauthenticated blurred `"Agent Bal"` header skeleton before the Partner Login modal finishes mounting, and wait for credentials + enabled Login button before clicking.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\app\connectors\indigo.py`:
  - Updated `_is_portal_authenticated()` to remove `"agent bal"` as a standalone positive login signal (since `"Agent Bal"` renders in the blurred unauthenticated background), require no visible userId/password/OTP inputs or `"partner login"` text, and check `"log out"` / `"logout"` / `"sign out"` or `_has_non_anonymous_token()`.
  - Updated `IndigoConnector.start_login()` to poll up to ~10.8s (`18 × 600 ms`) for either visible `userId` + `password` inputs or a verified authenticated state, and wait until the `Login` button is enabled before clicking.
- Local SQLite state reset (`travel_watch.db`):
  - Reset false-positive `main_pnr` (`Ktccu336`) status from `connected` to `error` so the Suppliers UI cleanly prompts for reconnection.
- Verification:
  - Live read-only DOM probe of `https://access.goindigo.in/?linkNav=partner-login_header` confirmed `Agent Bal` appeared at `t=1.2s` while `userId`/`password`/`Partner Login` did not mount until `t=2.4s`, with `Login` initially `disabled=True`.
  - Post-edit checks: `.\.venv\Scripts\ruff.exe check app api tests alembic scripts desktop` passed (`All checks passed!`), and `.\.venv\Scripts\python.exe -m pytest -v` passed all `30` tests.


## Iteration 47 — Detect completed IndiGo Access post-OTP login cleanly

### Last update

`2026-12-18 19:25 IST` · Commit: `pending` — `Fix post-OTP portal authentication check on access.goindigo.in`

### Expected change and Functioning

Recognize a signed-in `https://access.goindigo.in/?linkNav=partner-login_header` session immediately after OTP submission completes, without triggering a false positive during the initial 3–4s login-modal mount window.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\app\connectors\indigo.py`:
  - Added `allow_agent_bal: bool = True` parameter to `_is_portal_authenticated()` and rejected OTP prompt states (`enter otp`, `one time password`, `resend otp`, visible `input[autocomplete='one-time-code']` / `input[maxlength='1']`).
  - Kept `allow_agent_bal=False` only during the first ~4.2s of `start_login()`'s initial modal-mount wait (`step >= 7`), while enabling `allow_agent_bal=True` once settled and throughout `verify_login_with_otp()` (since signed-in IndiGo Access shows `Agent Bal` in the header while `Logout` stays nested in the user menu and `bw_cntxt_val` is absent).
  - Waited until the OTP verify button becomes enabled (`verify_btn.is_enabled()`) before clicking in `verify_login_with_otp()`.
- Verification:
  - Post-edit checks: `.\.venv\Scripts\ruff.exe check app api tests alembic scripts desktop` passed (`All checks passed!`), and `.\.venv\Scripts\python.exe -m pytest -v` passed all `30` tests.


## Iteration 48 — Recognize IndiGo Access signed-in navbar markers and clean access.goindigo.in/ fallback

### Last update

`2026-12-18 19:50 IST` · Commit: `pending` — `Detect signed-in IndiGo Access navbar markers and fall back cleanly to access.goindigo.in/`

### Expected change and Functioning

Fix post-OTP and already-signed-in detection on `https://access.goindigo.in/?linkNav=partner-login_header` when IndiGo signs the agent in without displaying `"Log out"` text or `bw_cntxt_val`, and reload cleanly onto `https://access.goindigo.in/` if `?linkNav=partner-login_header` stays stale after OTP verification.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\app\connectors\indigo.py`:
  - Added `_PORTAL_AUTH_TEXT_MARKERS` (`log out`, `logout`, `sign out`, `fund upload`, `view gst invoice`, `my profile`) to `_is_portal_authenticated()` based on observed signed-in IndiGo Access DOM output (`Agent Bal ₹6,94,455.25 ... Fund Upload View GST Invoice ... My profile`).
  - Extended `verify_login_with_otp()` wait loop (`25 × 800 ms`, actor timeout `60s`) and added a clean `_goto_resilient(page, "https://access.goindigo.in/")` navigation check at attempt 14 if the browser stayed on `?linkNav=partner-login_header`.
- Verification:
  - Post-edit checks: `.\.venv\Scripts\ruff.exe check app api tests alembic scripts desktop` passed (`All checks passed!`), and `.\.venv\Scripts\python.exe -m pytest -v` passed all `30` tests.


## Iteration 49 — Route fare searches through signed-in access.goindigo.in portal and fix partner JSON/button handling

### Last update

`2026-12-18 22:52 IST` · Commit: `pending` — `Use https://access.goindigo.in/ for fare searches and handle Partner button aria-disabled and camelCase fareClass JSON`

### Expected change and Functioning

Run all IndiGo fare searches on the signed-in Partner portal (`https://access.goindigo.in/`) instead of retail `https://www.goindigo.in/`, handle IndiGo Access's stale `aria-disabled="true"` attribute on enabled Search buttons, recover cleanly if a Partner Login overlay blocks clicks, and parse camelCase `fareClass` / `promoCode` / `paxFares` fields from `api-6epartner-prod.goindigo.in/flightsearch/v1/search`.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\app\db.py`, `.env`, `.env.example`:
  - Changed `indigo_search_url` / `INDIGO_SEARCH_URL` from `https://www.goindigo.in/` to `https://access.goindigo.in/`.
- `c:\Users\goenk\Desktop\Travelcrm\app\connectors\indigo.py`:
  - Updated `_open_flight_search_page()` explore-destination fallback to return to `settings.indigo_search_url or INDIGO_HOME_URL`.
  - Updated `_select_widget_airport()` to detect if a Partner Login overlay (`partner login` / `userId` / `password`) intercepted the click and raise `PortalSessionExpiredError` cleanly instead of timing out, or dismiss promo overlays and retry.
  - Updated `_do_search()` settle loop to proceed as soon as `token/validate` arrives or `_is_portal_authenticated(page, allow_agent_bal=False)` sees signed-in Access headers (since `access.goindigo.in` does not always fire `token/validate` on load).
  - Updated `_do_search()` Search button check/click to inspect DOM `el.disabled` and `skyplus-button--disabled` class (instead of Playwright `is_enabled()` / `aria-disabled`, since `access.goindigo.in` leaves `aria-disabled="true"` on enabled buttons) and click with `force=True`.
  - Updated `_parse_flight_search_json()` to read camelCase `fareClass` (`fare.get("FareClass") or fare.get("fareClass")`), `promoCode`, and `paxFares[0]` discount codes so `access.goindigo.in` Economy/Business offers normalize as `comparable` instead of `incomplete`.
- Verification:
  - Live `IndigoConnector.search_flights` against `https://access.goindigo.in/` (`CCU -> DEL`, `Economy`, using signed-in `.playwright_profiles/search_pricing`) returned `287` total offers and `241` `comparable` Economy offers (`6E-713/6E-5336 Flexi Plus R ₹9,485.0 comparable`, etc.).
  - Post-edit checks: `.\.venv\Scripts\ruff.exe check app api tests alembic scripts desktop` passed (`All checks passed!`), `npm run build` (`tsc -b && vite build`) succeeded, and `.\.venv\Scripts\python.exe -m pytest -v` passed all `30` tests.


## Iteration 50 — Fix single-PNR recheck 1-seat comparison bug and wrap Playwright errors

### Last update

`2026-12-18 22:59 IST` · Commit: `pending` — `Use 1-passenger per-pax fare lookup in single-PNR rechecks and convert Playwright errors to RuntimeError`

### Expected change and Functioning

Fix the ASGI `500 Internal Server Error` / `waiting for get_by_role("combobox", name="Pax Selection")` crash when manually clicking **Check Now** / **Re-check** on multi-passenger PNRs (`pax_count > 1`). Single-PNR rechecks must search `passenger_count=1` (matching batch monitoring and per-passenger fare comparisons) rather than triggering multi-passenger UI selection on `access.goindigo.in`.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\app\main.py`:
  - Updated `check_single_pnr()` and `recheck_saas_price_watch()` to pass `passenger_count=1` instead of `watch.pax_count` when calling `fetch_live_offers_for_bucket()`, aligning with `run_monitoring_cycle()` / `run_scheduler_tick()` and `evaluate_price_watch_against_offers()` (which compares per-passenger fares and multiplies net savings by `pax_count`).
- `c:\Users\goenk\Desktop\Travelcrm\app\connectors\indigo.py`:
  - Wrapped `playwright.sync_api.Error` (including `TimeoutError`) inside `_do_search()` into `RuntimeError("IndiGo flight search failed: ...")` so FastAPI endpoints return structured watch errors instead of uncaught ASGI 500 tracebacks.
- Verification:
  - Post-edit checks: `.\.venv\Scripts\ruff.exe check app api tests alembic scripts desktop` passed (`All checks passed!`), and `.\.venv\Scripts\python.exe -m pytest -v` passed all `30` tests.


## Iteration 51 — Implement ChatDMC-style fetchInPage search adapter, single-flight OTP lock, Akamai settle, keepalive, sticky proxy, and structured error codes (Phases 0–5)

### Last update

`2026-12-19 00:43 IST` · Commit: `pending` — `Implement fetchInPage IndiGoSearchAdapter, tenant-isolated profiles, single-flight auth lock, keepalive, sticky proxy, and structured failure codes`

### Expected change and Functioning

Replace fragile UI dropdown/date-picker clicking on repeat price checks with an in-page `fetch()` engine (`fetchInPage`), isolate Playwright sessions per `tenant_id` with single-flight auth/OTP locking, settle cold Akamai sessions (~12–15s), keep authenticated sessions alive between runs, support per-connection sticky residential/ISP proxies, and surface structured failure codes (`AKAMAI_BLOCKED`, `RATE_LIMITED`, `OTP_REQUIRED`, etc.).

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\app\connectors\indigo_guard.py`:
  - Added `INDIGO_PARTNER_API_ORIGINS` (`https://api-6epartner-prod.goindigo.in`), `is_whitelisted_indigo_search_url()`, sanitized search template storage/persistence (`record_search_template`, `get_search_template`, `list_search_templates`, `set_diagnostic_capture`), and per-`(tenant_id, account_role)` single-flight lock (`acquire_auth_lock`, Redis + local thread fallback).
- `c:\Users\goenk\Desktop\Travelcrm\app\connectors\indigo.py`:
  - Added stealth in-page `window.fetch` / `XMLHttpRequest` capture script (`_CAPTURE_INIT_SCRIPT`, no CDP debugger) and `_capture_search_template_from_page()` storing sanitized JSON request shapes on disk and runtime auth headers in memory.
  - Added `IndiGoSearchAdapter` (`AccessPartnerSearchAdapter`, `RetailSkyPlusSearchAdapter`, `_mutate_search_payload_node`) executing searches directly via `page.evaluate(async () => fetch(...))` with automatic template bootstrap + 401/403/429 handling, while keeping `indigo_ndc.py` Priority #1.
  - Scoped Playwright profiles per `(tenant_id, role)` (`_resolve_profile_dir`, `actor_context`), added sticky proxy configuration (`parse_proxy_config`), added cold-session Akamai settle (`_ensure_cold_akamai_settle`), and added `IndigoConnector.session_keepalive()`.
- `c:\Users\goenk\Desktop\Travelcrm\app\db.py`:
  - Added `tenant_id`, `encrypted_proxy_url`, `otp_challenge_id`, `otp_challenge_expires_at`, `last_keepalive_at` columns to `VendorConnection` (with SQLite additive migration support) plus `indigo_cold_settle_seconds=13` and `indigo_keepalive_interval_seconds=420` settings.
- `c:\Users\goenk\Desktop\Travelcrm\app\monitor.py` & `c:\Users\goenk\Desktop\Travelcrm\app\desktop.py`:
  - Updated `auto_relogin_portal_connection()` to run under `acquire_auth_lock()`, reuse active unexpired `otp_challenge_id`s, and check pre-lock session rotation cleanly.
  - Added `run_session_keepalive_pass()` and hooked it into `app/desktop.py`'s `run_scheduler_once()`.
  - Extended `classify_watch_failure()` with `AKAMAI_BLOCKED` and `RATE_LIMITED`.
- `c:\Users\goenk\Desktop\Travelcrm\app\main.py`:
  - Added `GET /api/v1/connectors/indigo/search-template`, `POST /api/v1/connectors/indigo/capture-search-template`, `POST /api/v1/connectors/indigo/keepalive`, optional `proxy_url` storage + masked `proxy_masked` output, active `challenge_id` / `expires_at` OTP challenge fields, and structured failure codes on `recheck` and `check_single_pnr`.
- `c:\Users\goenk\Desktop\Travelcrm\src\lib\api.ts`, `src\components\OtpPromptModal.tsx`, `src\pages\ConnectorsPage.tsx`:
  - Added UI controls for `Capture 1 Search`, sanitized `fetchInPage` template preview, `Session Keepalive`, sticky proxy URL input (`proxy_url`), dynamic guard quota badge, and challenge-expiry-aware OTP countdown.
- `c:\Users\goenk\Desktop\Travelcrm\tests\test_app.py`:
  - Added `test_chatdmc_fetch_in_page_capture_auth_lock_proxy_keepalive_and_error_codes` covering template sanitization, mocked `fetchInPage` 200/401/403 behavior, proxy parsing, keepalive endpoint, structured error codes, and single-flight OTP challenge reuse.
- Verification:
  - Post-edit checks: `.\.venv\Scripts\ruff.exe check app api tests alembic scripts desktop` passed (`All checks passed!`), `npm run build` (`tsc -b && vite build`) succeeded, and `.\.venv\Scripts\python.exe -m pytest -v` passed all `31` tests.

## Iteration 52 — Fix false background HTTP 403 cooldown loop (missing User_key header), stale event drain, SPA redirect race, and connection status overwrite

### Last update

`2026-12-19 13:02 IST` · Commit: `pending-manual-commit` — `Fix missing redacted User_key header 403 cooldown loop and preserve connection status`

### Expected change and Functioning

- Prevent `fetchInPage` from firing `https://api-6epartner-prod.goindigo.in/flightsearch/v1/search` without required gateway headers (`User_key`) when process-local `_LIVE_RUNTIME_HEADERS` is empty after a server restart.
- Stop `_drain_captured_events()` from re-tripping the circuit breaker on stale browser event history, recover cleanly when `page.goto` hits an SPA redirect (`interrupted by another navigation`), and prevent `CircuitOpenError` from overwriting healthy `VendorConnection.status` to `"error"`.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\app\connectors\indigo.py`:
  - Updated `IndiGoSearchAdapter.build_request()` to track headers saved as `"<redacted>"` (`User_key`, etc.) and return `None` if any required redacted header remains unresolved, forcing one clean UI search to repopulate live runtime headers before `fetchInPage` runs.
  - Updated `_drain_captured_events()` to return captured events as diagnostics without re-tripping `circuit_breaker`, and updated `_goto_resilient()` to settle cleanly on `"interrupted by another navigation"`.
- `c:\Users\goenk\Desktop\Travelcrm\app\main.py`:
  - Handled `CircuitOpenError` before `RuntimeError` in `connect_indigo()`, `retrigger_indigo_otp()`, and `_verify_and_activate_connection()` so active cooldowns return HTTP `429` without corrupting `VendorConnection.status` to `"error"`.
- `c:\Users\goenk\Desktop\Travelcrm\tests\test_app.py`:
  - Added `test_redacted_user_key_guard_spa_redirect_and_cooldown_status_preservation` verifying the missing-`User_key` guard, `_goto_resilient` SPA redirect recovery, and HTTP `429` + preserved connection status during `CircuitOpenError`.
- `travel_watch.db`:
  - Cleared the stale false cooldown error on `search_pricing` (`status = 'connected'`, `last_error = NULL`) where `encrypted_session_data` was already present.
- Verification:
  - `.\.venv\Scripts\ruff.exe check app api tests alembic scripts desktop` passed (`All checks passed!`).
  - `npm run build` (`tsc -b && vite build`) succeeded cleanly (`built in 3.27s`).
  - `.\.venv\Scripts\python.exe -m pytest -v` passed all `32` tests (`32 passed, 1 warning in 14.92s`).

## Iteration 53 — Push backup snapshot to GitHub and reset codebase to clean frontend-only starter

### Last update

`2026-12-19 13:23 IST` · Commit: `4a51286` (pre-reset full-stack backup pushed to `origin/main`) · Pending cleanup commit: `Reset to clean frontend-only starter (remove backend, DB, NDC, and primary IndiGo connection)`

### Expected change and Functioning

- Commit and push the entire pre-reset full-stack codebase (backend, database models/migrations, desktop launcher, NDC API connector, tests) to `origin/main` so full history is preserved.
- Remove the Python/FastAPI backend, Alembic migrations, SQLite database/runtime artifacts, NDC API portal connection UI, and primary IndiGo (`main_pnr`) connection UI so the repository starts fresh from 0 with only the clean React/Vite frontend.

### Edits made

- Git backup snapshot:
  - Committed and pushed commit `4a51286` (`Snapshot full-stack backend and frontend before clean slate reset`) to `origin/main` (`ea389a5..4a51286`).
- Removed backend, database, and tooling directories/files:
  - Deleted `app/`, `api/`, `alembic/`, `desktop/`, `scripts/`, `tests/`, `.playwright_profiles/`, `.travelwatch/`, `.pytest_cache/`, `.ruff_cache/`, `alembic.ini`, `pyproject.toml`, `requirements.txt`, `uv.lock`, `alembic.ini`, `.env`, `PILOT.md`, and `travelwatch.db` (`travel_watch.db`, `logs/desktop.log`, and `.venv/Scripts/python.exe` remained locked by the user's running `travelwatch_desktop.py` process).
- Updated build & deployment config:
  - `c:\Users\goenk\Desktop\Travelcrm\package.json`, `vite.config.ts`, `vercel.json`, `.env.example`, and `README.md`: removed Python/API dev scripts, Vite `/api` proxy, Vercel `/api/index` rewrite, and backend env vars.
- Cleaned frontend UI & API layer (`src/`):
  - `c:\Users\goenk\Desktop\Travelcrm\src\lib\api.ts`: removed all NDC API types/endpoints (`NdcConnectionPublic`, `listNdcConnections`, `connectIndigoNdc`, `syncNdcPnrs`), removed `syncMainAccountPnrs` and `"main_pnr"` role references, added `fetchJsonOrFallback` / `parseJsonOrThrow` / `ensureOk` so all pages render cleanly with empty defaults without a backend.
  - `c:\Users\goenk\Desktop\Travelcrm\src\pages\ConnectorsPage.tsx`: removed `"API-First NDC Architecture"` badge, entire IndiGo NDC API card/form, and primary booking account card (`main_pnr`), leaving only the `IndiGo Search Account` and guard controls.
  - `c:\Users\goenk\Desktop\Travelcrm\src\pages\HomePage.tsx`, `c:\Users\goenk\Desktop\Travelcrm\src\pages\PriceWatchPage.tsx`, and `c:\Users\goenk\Desktop\Travelcrm\src\components\PriceWatchUnpaidBanner.tsx`: removed NDC and primary-account references/sync buttons while preserving flight search, price watch UI, and transaction report CSV upload UI.
- Verification:
  - `npm run build` (`tsc -b && vite build`) succeeded cleanly (`built in 6.99s`).

## Iteration 54 — Remove IndiGo isolated web session guard panel and arrange Suppliers in a 4-column grid

### Last update

`2026-12-19 13:55 IST` · Commit: `pending-push` — `Reset to clean frontend-only starter with 4-col Suppliers IndiGo card`

### Expected change and Functioning

- Remove the `IndiGo Isolated Web Session & Anti-Block Guard` section from `ConnectorsPage.tsx`.
- Render the `IndiGo Search Account` card inside column 1 of a responsive 4-column grid (`grid gap-4 sm:grid-cols-2 lg:grid-cols-4`) and push the clean frontend state to `origin/main`.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\src\pages\ConnectorsPage.tsx`:
  - Removed the `IndiGo Isolated Web Session & Anti-Block Guard` card and unused guard/template state & actions (`getIndiGoGuardStatus`, `getIndiGoSearchTemplates`, `runIndiGoKeepalive`, `toggleIndiGoDiagnosticCapture`, `resetIndiGoCooldown`, `inspectIndiGoManageBooking`).
  - Placed the `IndiGo Search Account` card in the first slot of a `sm:grid-cols-2 lg:grid-cols-4` 4-column grid with compact vertical card layout.
- Verification:
  - `npm run build` (`tsc -b && vite build`) succeeded cleanly (`built in 5.93s`).

## Iteration 55 — Convert IndiGo connection & OTP verification into right-side slide-over sidebar

### Last update

`2026-12-19 14:45 IST` · Commit: `pending-push` — `Move IndiGo credentials and OTP verification into right-side drawer`

### Expected change and Functioning

- Clicking `Connect IndiGo` (or `Update Credentials` / `Enter OTP`) opens a slide-over sidebar from the right instead of rendering an inline form below the 4-column card grid.
- Step 1 collects IndiGo Login ID, Password, Gmail Address (OTP Recipient), optional Gmail App Password (for Auto-OTP), and optional Sticky Proxy URL, then submits `Save & Verify via OTP`.
- Step 2 transitions inside the same right-side drawer to OTP entry (`Verify & Continue`, countdown timer, Resend OTP, Back) and completes the frontend connection state cleanly even without a running backend.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\src\lib\api.ts`:
  - Exported `BackendUnavailableError` and threw it cleanly when API endpoints return `404`/HTML fallback or network failure so interactive UI flows can handle frontend-only preview mode cleanly.
- `c:\Users\goenk\Desktop\Travelcrm\src\pages\ConnectorsPage.tsx`:
  - Replaced the inline credential form and separate OTP modal with a unified 2-step right-hand slide-over sidebar (`drawerStep: "credentials" | "otp"`), persisting verified frontend demo state cleanly in `localStorage` (`tw_indigo_search_connector`) when no backend is active.
- Verification:
  - `npm run build` (`tsc -b && vite build`) succeeded cleanly (`built in 14.46s`).

## Iteration 56 — Push Dec 17 IndiGo Transaction Report into Neon PostgreSQL

### Last update

`2026-12-19 23:24 IST` · Commit: `pending-manual-commit` — `Add Neon PostgreSQL transaction report importer and push Dec 17 active PNRs`

### Expected change and Functioning

- Connect to Neon PostgreSQL using `DATABASE_URL` in `.env`.
- Create normalized `transaction_report_rows` and `price_watches` tables and idempotently import `TransactionReport_All_17Dec2026_17Dec2026_20261218181746.csv`.
- Handle hold/approval pairs, booking splits (`XEVCYG` -> `NHYKGK`), same-day connecting flights vs round-trips, refund/cancellation rows, and ancillary-only rows accurately.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\package.json` & `package-lock.json`: added `pg` PostgreSQL client dependency.
- `c:\Users\goenk\Desktop\Travelcrm\.env.example`: added commented `DATABASE_URL` template alongside `VITE_API_BASE_URL`.
- `c:\Users\goenk\Desktop\Travelcrm\scripts\import_transaction_report.mjs`: added idempotent Node CSV-to-Neon importer creating `transaction_report_rows` and `price_watches` schemas and normalizing IndiGo Transaction Reports into per-journey watches.
- Neon DB verification (`node scripts\import_transaction_report.mjs TransactionReport_All_17Dec2026_17Dec2026_20261218181746.csv`):
  - `transaction_report_rows`: **60** rows (`48` unique PNRs).
  - `price_watches`: **55** normalized journeys (`32` `active`, `8` `flown`, `8` `cancelled`, `7` `ancillary_only`).
- Build verification: `npm run build` (`tsc -b && vite build`) succeeded cleanly (`built in 3.62s`).

## Iteration 57 — Serve live Neon PostgreSQL Price Watch data in Vite frontend

### Last update

`2026-12-19 23:35 IST` · Commit: `pending-manual-commit` — `Wire live Neon PostgreSQL API middleware for Price Watch and Home views`

### Expected change and Functioning

- Connect the Vite dev server directly to Neon PostgreSQL via lightweight Node middleware so `/bookings/price-watch` and `/` display live database records from `price_watches` and support Pause/Resume, Resolve, Delete, and live CSV Transaction Report imports.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\db.mjs`: shared `pg.Pool` loader reading `DATABASE_URL` from `process.env` or `.env`.
- `c:\Users\goenk\Desktop\Travelcrm\server\importer.mjs` & `c:\Users\goenk\Desktop\Travelcrm\scripts\import_transaction_report.mjs`: extracted shared schema initialization (`ensureSchema`) and CSV parser/upsert helper (`importTransactionReportCsv`) so both CLI imports and UI uploads share one code path.
- `c:\Users\goenk\Desktop\Travelcrm\server\apiHandler.mjs`: implemented `/api/v1/health`, `/api/v1/price-watches`, `/api/v1/price-watches/:id/status`, `/api/v1/price-watches/:id`, `/api/v1/price-watches/:id/snapshots`, `/api/v1/pnr-watches`, `/api/v1/connectors/indigo/import-transaction-report`, and safe JSON defaults for `/api/v1/alerts`, `/api/v1/jobs`, `/api/v1/connectors`, and `/api/v1/connectors/indigo/report-inbox`.
- `c:\Users\goenk\Desktop\Travelcrm\vite.config.ts` & `c:\Users\goenk\Desktop\Travelcrm\tsconfig.node.json`: mounted `neonApiPlugin` middleware for `/api/` routes and enabled `allowJs` for strict `tsc -b` checks.
- `c:\Users\goenk\Desktop\Travelcrm\src\lib\api.ts`, `src\components\PriceWatchCard.tsx`, & `src\pages\PriceWatchPage.tsx`: added `"ancillary_only"` watch status support (`Fee / Add-on Only` badge) and passed uploaded CSV filenames to the importer endpoint.
- Verification:
  - `npm run build` (`tsc -b && vite build`) succeeded cleanly (`built in 3.53s`).
  - Live HTTP probe against `vite --port 5179` connected to Neon: `/api/v1/health` returned `neon_postgres`, `/api/v1/price-watches` returned `55` watches (`32` active, first card `HYFQSP 6E-6393 BOM->JAI booked_amount=863700`), and `/api/v1/pnr-watches` returned `25` home items.

## Iteration 58 — Implement Node + Playwright IndiGo Connector with Manual OTP Flow & Anti-Block Guard

### Last update

`2026-12-19 23:58 IST` · Commit: `pending-manual-commit` — `Add Playwright IndiGo connector backend with manual OTP dialog and anti-block guard`

### Expected change and Functioning

- Build a clean backend script in Node + `playwright-core` for the secondary IndiGo search account (`search_pricing`) using system Google Chrome, stealth in-page fetch/XHR interception (no CDP debugger), cold Akamai settle, single-flight login lock, manual OTP entry from the UI dialog box, circuit breaker (`403`/`429` exponential cooldown), and encrypted credential/session storage in Neon PostgreSQL (`vendor_connections`).

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\package.json` & `package-lock.json`: added `playwright-core`.
- `c:\Users\goenk\Desktop\Travelcrm\server\db.mjs`: added AES-256-GCM `encryptSecret` / `decryptSecret`, `getEnv`, and `maskProxyUrl`.
- `c:\Users\goenk\Desktop\Travelcrm\server\importer.mjs`: added `vendor_connections` PostgreSQL schema inside `ensureSchema`.
- `c:\Users\goenk\Desktop\Travelcrm\server\indigoGuard.mjs`: added `INDIGO_WHITELISTED_ORIGINS`, `CircuitBreaker` (`5m -> 15m -> 30m`), `SerializedRateLimiter` (`concurrency = 1`, `LIVE_USER` priority, cooldown jitter), `SingleFlightLock`, and sanitized `fetchInPage` template persistence with in-memory runtime headers guard.
- `c:\Users\goenk\Desktop\Travelcrm\server\indigoConnector.mjs`: implemented Playwright persistent Chrome connector (`channel: "chrome"`, `.playwright_profiles/search_pricing`), Akamai cookie recovery + SPA redirect recovery (`gotoResilient`), `startLogin`, `verifyOtp` (single & split-digit OTP inputs), `retriggerOtp`, and `searchFlights` (`fetchInPage` priority + UI capture fallback).
- `c:\Users\goenk\Desktop\Travelcrm\server\apiHandler.mjs` & `c:\Users\goenk\Desktop\Travelcrm\src\pages\ConnectorsPage.tsx`: wired `GET /api/v1/connectors`, `POST /api/v1/connectors/indigo/connect`, `POST /api/v1/connectors/indigo/verify-otp`, `POST /api/v1/connectors/indigo/retrigger-otp`, `POST /api/v1/search/flights`, `GET /api/v1/connectors/indigo/guard-status`, and `POST /api/v1/connectors/indigo/reset-cooldown`, clearing stale local demo state once DB connectors respond.
- Verification:
  - `npm run build` (`tsc -b && vite build`) passed cleanly (`built in 8.86s`).
  - Live verification against Neon (`vite --port 5179`): `Encrypt roundtrip: OK`, `/api/v1/health` OK, `/api/v1/connectors` `0` (table created & queried cleanly), `/api/v1/connectors/indigo/guard-status` `persist:search_pricing status=idle`, `/api/v1/price-watches` `total=55 active=32`.

## Iteration 59 — Fix Partner Login false-positive auth check, remove Chrome --no-sandbox banner, and surface profile lock cleanly

### Last update

`2026-12-20 00:08 IST` · Commit: `pending-manual-commit` — `Fix IndiGo Partner Login detection and remove Chrome --no-sandbox flag`

### Expected change and Functioning

- Prevent `isPortalAuthenticated()` from falsely matching the logged-out placeholder header `"Agent Bal ₹0"` behind the Partner Login modal so Playwright actually types `User Id` and `Password` and pauses at the OTP dialog.
- Launch Chrome with `chromiumSandbox: true` and `ignoreDefaultArgs: ["--enable-automation", "--no-sandbox"]` to eliminate the `--no-sandbox` warning bar.
- Surface `ProcessSingleton` profile-lock errors clearly instead of falling back to unbundled Chromium.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\indigoConnector.mjs`:
  - Updated `isPortalAuthenticated()` to immediately return `false` when any login or OTP input is visible, and removed the bare `/Agent Bal/i` match in favor of `Fund Upload` / `View GST Invoice` / `My profile` / `Log out` / non-anonymous JWT.
  - Enabled `chromiumSandbox: true` + `ignoreDefaultArgs: ["--enable-automation", "--no-sandbox"]` and waited explicitly for enabled `:not([disabled])` Login buttons after credential entry.
  - Added clear error handling when an older Chrome instance holds `.playwright_profiles/search_pricing`.
- Neon `vendor_connections`: reset the false `connected` row on `IND137094` back to `awaiting_otp` (`encrypted_session_data = NULL`) so the UI prompts properly on retry.
- Verification:
  - Verified Chrome launch (`chromiumSandbox: true`, `ignoreDefaultArgs: ["--enable-automation", "--no-sandbox"]`) on `https://access.goindigo.in/?linkNav=partner-login_header` (`User Id: true | Enter Password: true | Login btn: true`).
  - `npm run build` (`tsc -b && vite build`) passed cleanly (`built in 3.30s`).

## Iteration 60 — Enforce 48-hour web check-in cutoff on Price Watch tickets

### Last update

`2026-12-20 00:18 IST` · Commit: `pending-manual-commit` — `Remove and exclude Price Watch tickets departing within 48 hours`

### Expected change and Functioning

- Automatically exclude and remove any ticket from `price_watches` whose departure time (`depart_at`) is equal to or less than 48 hours away (`web check-in window`), while retaining raw audit rows in `transaction_report_rows`.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\importer.mjs`:
  - Added `MIN_WATCH_LEAD_MS` (`48 hours`) so `importTransactionReportCsv()` deletes existing watches inside the 48-hour window and skips enrolling journeys with `departAt <= now + 48h`.
- `c:\Users\goenk\Desktop\Travelcrm\server\apiHandler.mjs`:
  - Updated `GET /api/v1/price-watches` and `GET /api/v1/pnr-watches` to automatically prune (`DELETE FROM price_watches WHERE depart_at <= NOW() + INTERVAL '48 hours'`) and filter `depart_at > NOW() + INTERVAL '48 hours'`.
- Neon DB & Verification:
  - Removed `21` tickets departing within `<= 48h` (leaving `34` watches total, `25` `active`, earliest remaining watch `N7816Y CCU->JAI` on `2026-12-22 08:35 IST`).
  - `npm run build` (`tsc -b && vite build`) passed cleanly (`built in 4.52s`).

## Iteration 61 — Implement Re-check Now UI search, flight timing matching, and corporate-to-Economy class mapping

### Last update

`2026-12-20 00:33 IST` · Commit: `pending-manual-commit` — `Implement Re-check Now UI flight search, timing matcher, class mapping, and snapshots`

### Expected change and Functioning

- Clicking `Re-check Now` on any Price Watch card opens Chrome on `https://access.goindigo.in/`, fills Origin (`sourceCity`), Destination (`destinationCity`), Departure Date (`departureDate` via `.rdrCalendarWrapper`), clicks `Search`, and captures the live IndiGo flight search JSON response.
- Matches the exact same flight & departure timing (within ±15 min IST), maps the fare class (`corporate` bookings map to lowest `Economy` class fare; non-corporate bookings map to booked `productClass` with cabin fallback), records a `price_watch_snapshots` row in Neon, updates `price_watches` (`current_amount`, `price_delta`, `status = 'price_dropped'` when lower), and feeds `/api/v1/alerts`.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\importer.mjs`:
  - Added `price_watch_snapshots` Neon table schema inside `ensureSchema`.
- `c:\Users\goenk\Desktop\Travelcrm\server\fareMatcher.mjs`:
  - Added `parseDetailedFlightsFromPayload` and `matchWatchFare` to preserve all fare tiers per flight, match the booked flight number + IST departure timing window, apply corporate-to-Economy and booked-class mapping, and produce transparent `raw_fare_meta`.
- `c:\Users\goenk\Desktop\Travelcrm\server\indigoConnector.mjs`:
  - Upgraded `_selectAirportField`, `_selectDepartureDate`, `_runUiSearchAndCapture`, and added `searchFlightsDetailed({ useUiClickSearch: true })` using live verified `access.goindigo.in` search-widget & `react-date-range` calendar selectors.
- `c:\Users\goenk\Desktop\Travelcrm\server\apiHandler.mjs`:
  - Implemented `POST /api/v1/price-watches/:id/recheck` (with automatic session-expiry re-login + HTTP `409` `otp_required` modal trigger if OTP needed), `GET /api/v1/price-watches/:id/snapshots`, and `GET /api/v1/alerts`.
- Verification:
  - `matchWatchFare` assertions passed (timing filter + corporate-to-Economy `R` mapping + non-corporate `BR` Business mapping).
  - `npm run build` (`tsc -b && vite build`) passed cleanly (`built in 4.21s`).
  - Live API smoke test against Neon confirmed `/api/v1/price-watches/N7816Y_0/snapshots` (`0`), `/api/v1/alerts` (`0`), and `/api/v1/connectors` (`1` connected search account).

## Iteration 62 — Fix desktop From/To input selector hidden popover bug in Re-check Now

### Last update

`2026-12-20 00:57 IST` · Commit: `pending-manual-commit` — `Fix Indigo airport search input selector for desktop viewports`

### Expected change and Functioning

- Prevent `_selectAirportField()` from timing out waiting on `.bw-popover__content input[role='searchbox']` which renders at `0x0` size (hidden mobile searchbox) on 1280px desktop viewports, and type into `[aria-label='sourceCity'] input` / `[aria-label='destinationCity'] input` directly.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\indigoConnector.mjs`:
  - Updated `_selectAirportField()` to check `.bw-popover__content` visibility first, prioritize `[aria-label='${ariaName}'] input`, and click/type with `force: true` before selecting the matching airport in `.city-selection__list`.
- Neon DB: cleared the transient failure counter on `N7816Y_0` caused by this selector timeout.
- Verification:
  - `npm run build` (`tsc -b && vite build`) passed cleanly (`built in 3.48s`).

## Iteration 63 — Fix Search button click blocked by stale aria-disabled="true" and calendar popover

### Last update

`2026-12-20 01:02 IST` · Commit: `pending-manual-commit` — `Handle IndiGo Search button aria-disabled prop and settle date popover before clicking`

### Expected change and Functioning

- Dismiss any leftover date picker popover cleanly after selecting the departure date.
- Wait for `skyplus-button--disabled` to clear on `Search` and pass `{ force: true }` to `click()` so Playwright does not hang 30s on IndiGo's stale `aria-disabled="true"` attribute.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\indigoConnector.mjs`:
  - Closed the `.search-widget-form-body__departure` popover (`Done` / `Escape` + header click) after `_selectDepartureDate`.
  - Updated `Search` locator to check `:not(.skyplus-button--disabled)` and click with `{ force: true, timeout: 10000 }`.
- Neon DB: cleared the transient failure on `N7816Y_0`.
- Verification:
  - `npm run build` (`tsc -b && vite build`) passed cleanly (`built in 3.24s`).

## Iteration 64 — Parse IndiGo Partner API passengerFares array and totalFareAmount cleanly

### Last update

`2026-12-20 12:24 IST` · Commit: `pending-manual-commit` — `Fix IndiGo Partner flightsearch JSON parser to read passengerFares and totalFareAmount`

### Expected change and Functioning

- Parse `api-6epartner-prod.goindigo.in/flightsearch/v1/search` journeys cleanly (`journeysAvailable[].passengerFares[]`, `totalFareAmount`, `paxFares[0].fareAmount`, `fareClass`, `isActive !== false`, `designator` + `segKey` flight fallback) so both `Re-check Now` (`matchWatchFare`) and Meta Search (`parseSearchOffers`) extract live fares accurately and update the Price Watch dashboard.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\fareMatcher.mjs`:
  - Updated `parseDetailedFlightsFromPayload()` to inspect `j.passengerFares` (preferring `totalFareAmount` / `paxFares[0].fareAmount`), filter out `isActive === false` sold-out tiers, read `fareClass` for cabin classification, and extract flight numbers from `segments` or `segKey`.
- `c:\Users\goenk\Desktop\Travelcrm\server\indigoConnector.mjs`:
  - Unified `parseSearchOffers()` to reuse `parseDetailedFlightsFromPayload()` instead of duplicating the old `j.fares` parser.
- Neon DB: cleared the transient failure counter on `SBUBNM_0`.
- Verification:
  - Partner API payload parser & matcher assertions (`HYD→BLR 6E-413` with `passengerFares` + `segKey` + `isActive` filter + corporate-to-Economy mapping) passed.
  - `npm run build` (`tsc -b && vite build`) passed cleanly (`built in 9.03s`).

## Iteration 65 — Fix Partner Login submit selector matching background tab buttons instead of Login

### Last update

`2026-12-20 23:51 IST` · Commit: `pending-manual-commit` — `Target Partner Login button by aria-label instead of background type=submit tabs`

### Expected change and Functioning

- Ensure Playwright clicks the Partner Login modal's `button[aria-label='Login']` (`type="button"`) instead of matching background `6E Fares` / `6E Add-ons` buttons (`type="submit"`).

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\indigoConnector.mjs`:
  - Prioritized `button[aria-label='Login']:not(.skyplus-button--disabled)` and `button:has-text('Login'):not(.skyplus-button--disabled)` with `click({ force: true })` ahead of `type='submit'`, and updated `verifyOtp`'s Verify button similarly.
- Verification:
  - `npm run build` (`tsc -b && vite build`) passed cleanly (`built in 11.52s`).

## Iteration 66 — Handle IndiGo "Something went wrong, please try again." stale-cookie/Akamai login error cleanly

### Last update

`2026-12-20 23:56 IST` · Commit: `pending-manual-commit` — `Detect IndiGo transient login errors and retry once after clearing stale session and Akamai cookies`

### Expected change and Functioning

- Prevent 12-hour-old DB cookies from overwriting live Chrome profile cookies during `startLogin`.
- Detect `"Something went wrong, please try again."` in `_readVisibleLoginError()`, wipe stale localStorage/sessionStorage and Akamai bot cookies (`_resetStalePortalSession`), settle cleanly for fresh Akamai telemetry (`_coldSettleIfNeeded`), and retry login submission once before surfacing the error.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\indigoConnector.mjs`:
  - Added `_resetStalePortalSession()`, increased Akamai warm-profile settle wait to `3.5s`, gated `restoreSessionData` to empty-cookie profiles, and added automatic 1-time retry in `startLogin()` when `"Something went wrong"` / `"please try again"` appears.
  - Extended `_readVisibleLoginError()` regex with `something went wrong|please try again|unable to process`.
- Neon DB: cleared expired `12:02:26` session cookies on `IND137094` (`status = 'awaiting_otp'`, `encrypted_session_data = NULL`).
- Verification:
  - `npm run build` (`tsc -b && vite build`) passed cleanly (`built in 11.23s`).

## Iteration 67 — Revert startLogin Akamai cookie-clearing retry that broke /session/v1/create CORS

### Last update

`2026-12-21 00:07 IST` · Commit: `pending-manual-commit` — `Revert login cookie-clearing retry while preserving Login button, airport input, Search click, and parser fixes`

### Expected change and Functioning

- Restore the clean Iteration 59 (`99374c6`) `startLogin` and `_coldSettleIfNeeded` flow so Akamai `_abck`/`bm_sz` cookies are never stripped before IndiGo's `POST /session/v1/create` call (which caused Akamai edge rejections lacking `Access-Control-Allow-Origin` and the `"Something went wrong, please try again."` banner).
- Preserve all verified fixes: `button[aria-label='Login']`, desktop `[aria-label='sourceCity'] input`, `Search` `:not(.skyplus-button--disabled)`, and `passengerFares` parsing.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\indigoConnector.mjs`:
  - Removed `_resetStalePortalSession` and the loop that wiped `_abck`/`bm_sz` cookies in `startLogin()`, restoring the clean `8000ms` / `1500ms` settle check while keeping the `profileCookies.length === 0` restore guard and `button[aria-label='Login']` selector.
- Verification:
  - Verified live `indigoConnector._ensureBrowser()` startup against `https://access.goindigo.in/?linkNav=partner-login_header`: both `session/v1/agencydetail` (`200`) and `session/v1/create` (`200`, `acao: https://access.goindigo.in`) succeeded cleanly.
  - `npm run build` (`tsc -b && vite build`) passed cleanly (`built in 3.98s`).

## Iteration 68 — Permanent Login Click, Overnight Session Expiry & Restart Architecture Fix

### Last update

`2026-12-21 20:28 IST` · Commit: `pending-manual-commit` — `Fix overnight session injection, blur-before-Login click, search 401 detection, and fetchInPage reuse`

### Expected change and Functioning

- Prevent overnight server restarts from leaving the Partner Login button unclicked or re-injecting expired `savedSessionJson` cookies into fresh logins and re-checks.
- Detect `401`/`403`/`429`/`4xx` responses during flight search immediately instead of hanging until timeout, and reuse `fetchInPage` (`useUiClickSearch: false`) after the initial search captures `User_key`.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\indigoConnector.mjs`:
  - `startLogin()`: clears expired `bw_cntxt_val`, `sessionStart`, and `aj12_lock` keys from `localStorage` without deleting Akamai `_abck`/`bm_sz` cookies; blurs both `User Id` and password inputs with `Tab` after typing; waits for `.popup-modal-with-content button[aria-label='Login'][aria-disabled='false']:not(.skyplus-button--disabled)` instead of force-clicking before validation; verifies an auth network request fires (`1800ms`) with a coordinate `page.mouse.click` / `Enter` fallback; restored `something went wrong|please try again|unable to process` detection in `_readVisibleLoginError(page)`.
  - `_runUiSearchAndCapture`: fails fast on `401` (`PortalSessionExpiredError`), `403`/`429` (rate/WAF block), and `>= 400` search responses.
- `c:\Users\goenk\Desktop\Travelcrm\server\apiHandler.mjs`:
  - `attemptAutoLogin()` passes `savedSessionJson: null` so expired overnight DB session cookies are never re-injected during re-authentication.
  - `POST /api/v1/price-watches/:id/recheck` uses `useUiClickSearch: false` so subsequent checks use direct `fetchInPage` once `User_key` is captured.
- Neon DB cleanup:
  - Reset `DBZ9HM_0` and `FBVJHZ_0` (`status = 'active'`, `consecutive_failures = 0`, `failure_code = NULL`, `failure_reason = NULL`, `last_checked_at = NULL`).
  - Reset `IND137094` (`account_role = 'search_pricing'`) to `status = 'awaiting_otp'`, `encrypted_session_data = NULL`, `last_error = NULL`.
- Verification:
  - `npm run build` (`tsc -b && vite build`) passed cleanly (`1603 modules transformed`, `built in 4.55s`).
  - Live Chrome check against `https://access.goindigo.in/?linkNav=partner-login_header` confirmed `session/v1/create` HTTP `200`, `Tab` blur enables `.popup-modal-with-content button[aria-label='Login'][aria-disabled='false']:not(.skyplus-button--disabled)` with `disabled: false`, and clean non-zero bounding box.

## Iteration 69 — Remove Akamai-flagged JS init hooks (`STEALTH_CAPTURE_SCRIPT`) & Reset Stale Login Profile

### Last update

`2026-12-22 08:32 IST` · Commit: `pending-manual-commit` — `Remove STEALTH_CAPTURE_SCRIPT fetch/XHR prototype hooks and reset dirty login profile automatically`

### Expected change and Functioning

- Stop Akamai Bot Manager (`akam/13/...`) from flagging `POST /session/v1/create` with `net::ERR_FAILED` / `"Something went wrong, please try again."` during Partner Login submission.
- Ensure fresh connects, `error`/`awaiting_otp` reconnects, and Akamai-blocked retries cleanly reset `.playwright_profiles/search_pricing` and surface exact origin credential errors (`nsk-server:Credentials:Failed`) separately from Akamai blocks.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\indigoConnector.mjs`:
  - Removed unused `STEALTH_CAPTURE_SCRIPT` and `await this.context.addInitScript(STEALTH_CAPTURE_SCRIPT)` from `_ensureBrowser()` (Playwright's native `page.on("response", ...)` already captures search request templates/headers cleanly without mutating `window.fetch`, `XMLHttpRequest.prototype`, or `navigator.webdriver`).
  - Added `_resetProfileDir()` and clean-profile retry logic inside `startLogin()` so expired/unconnected sessions start with a clean Chrome profile (`8000ms` Akamai settle) and classify `net::ERR_FAILED` separately from HTTP `>= 400` `nsk-server:Credentials:Failed`.
- `c:\Users\goenk\Desktop\Travelcrm\server\apiHandler.mjs`:
  - Updated `POST /api/v1/connectors/indigo/connect` so `prevSession` is only passed to `startLogin()` when `existing?.status === "connected"`.
- Verification:
  - `node --check server/indigoConnector.mjs`, `node --check server/apiHandler.mjs`, and `npm run build` (`tsc -b && vite build`) passed cleanly (`1603 modules transformed`, `built in 10.80s`).
  - End-to-end live check calling `indigoConnector.startLogin()` with dummy credentials (`IND000001` / `DummyPass@123`) bypassed Akamai completely in `17s` and reached IndiGo's origin Navitaire server (`RESULT_ERROR: IndiGo rejected credentials (nsk-server:Credentials:Failed). Verify Login ID and Password on Suppliers.`).
  - Confirmed Neon `vendor_connections` (`IND137094`) is clean at `status: awaiting_otp`, `last_error: null`.

## Iteration 70 — Fix `fetchInPage` Payload Mutation for `originStationCodes` / `destinationStationCodes`

### Last update

`2026-12-22 10:55 IST` · Commit: `pending-manual-commit` — `Mutate originStationCodes/destinationStationCodes arrays in buildFetchInPageRequest for Partner search`

### Expected change and Functioning

- Ensure fast in-page `POST /flightsearch/v1/search` (`fetchInPage`) searches update the target route (`originStationCodes`, `destinationStationCodes`) and date (`beginDate` / `endDate`) for every PNR check after check #1 captures the template, instead of re-querying the first route (`CCU → GAU`) repeatedly.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\indigoConnector.mjs`:
  - Updated `mutateSearchPayloadNode()` to rewrite `originStationCodes` (`[origin]`), `destinationStationCodes` (`[destination]`), `originStationCode`, `destinationStationCode`, and `endDate` (alongside existing `origin`, `destination`, `departureDate`, `beginDate`, `promotionCode`, and `ADT` passenger count).
  - Updated `buildFetchInPageRequest()` (also exported for verification) to clamp multi-leg `payload.criteria` arrays to a single segment before mutating.
- Neon DB cleanup:
  - Reset `DBZ9HM_0` (`status = 'active'`, `consecutive_failures = 0`, `failure_code = NULL`, `failure_reason = NULL`); verified `IND137094` remains `connected`.
- Verification:
  - `node --check server/indigoConnector.mjs` and `npm run build` (`tsc -b && vite build`) passed cleanly (`1603 modules transformed`, `built in 20.58s`).
  - Verified `buildFetchInPageRequest()` against the captured `.playwright_profiles/search_templates/access.goindigo.in.json` template: `CCU → DED` on `2026-12-25` produced `stations: { originStationCodes: ["CCU"], destinationStationCodes: ["DED"] }`, `dates: { beginDate: "2026-12-25" }`, `ADT count: 1`.

## Iteration 71 — Post-Search Home Reset, Browser Close Recovery & Full Run Price Check Endpoints

### Last update

`2026-12-22 11:42 IST` · Commit: `pending-manual-commit` — `Reset Chrome back to PORTAL_HOME_URL after searches, recover cleanly from manual Chrome close, and implement run-async/scheduler/review endpoints`

### Expected change and Functioning

- Prevent Chrome from staying stranded on `/booking/flight-select` ("price page") after a UI search so subsequent `fetchInPage` and UI searches always execute cleanly from `https://access.goindigo.in/`.
- Allow clicking **Re-check Now** or **Run Price Check** immediately after closing the automated Chrome window without `ProcessSingleton` / dangling-context failures or overwriting live cookies with stale `savedSessionJson` before checking `PORTAL_HOME_URL`.
- Enable **Run Price Check** (deduplicated async background job across unique route+date buckets with live progress + OTP pause/resume + Cancel), **Run Deduplicated Tick**, and **Confirmed** / **Wrong alert** card review buttons.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\indigoConnector.mjs`:
  - `_ensureBrowser()`: closes stale `this.context` whenever no open tab remains, binds `this.context.on("close", ...)` to clear state when Chrome exits, and adds a `900ms` single retry on `ProcessSingleton` while Windows Chrome releases `SingletonLock`.
  - `_fetchRawSearchPayload()`: navigates back to `PORTAL_HOME_URL` whenever on `about:blank` or `/booking/` before running `isPortalAuthenticated` or `restoreSessionData`, and verifies `fetchInPage` responses contain a valid `trips` array (`parsed?.status !== false`) before returning (otherwise falling back cleanly to `_runUiSearchAndCapture`).
  - `_runUiSearchAndCapture()`: navigates back to `PORTAL_HOME_URL` cleanly after capturing search results instead of leaving Chrome stranded on `/booking/flight-select`.
- `c:\Users\goenk\Desktop\Travelcrm\server\importer.mjs`:
  - Added idempotent `ALTER TABLE price_watches ADD COLUMN IF NOT EXISTS` statements in `ensureSchema()` for `review_verdict`, `review_note`, and `reviewed_at`.
- `c:\Users\goenk\Desktop\Travelcrm\server\apiHandler.mjs`:
  - Extracted shared `attemptAutoLoginForConn`, `fetchFlightsWithAutoRelogin`, `saveMatchedWatchResult`, `saveFailedWatchResult`, and `buildRouteDateBuckets` helpers.
  - Added `GET /api/v1/jobs`, `GET /api/v1/jobs/:id`, `POST /api/v1/jobs/:id/cancel`, `POST /api/v1/price-watch/run-async`, `POST /api/v1/price-watches/scheduler/tick`, and `POST /api/v1/price-watches/:id/review`.
- Verification:
  - `node --check server/indigoConnector.mjs`, `server/apiHandler.mjs`, `server/importer.mjs`, and `npm run build` (`tsc -b && vite build`) passed cleanly (`1603 modules transformed`, `built in 9.25s`).
  - Smoke-tested `handleApiRequest` against Neon DB: `/api/v1/health` (`200`), `/api/v1/jobs` (`200`), and `/api/v1/price-watches` (`200`, 30 watches, 4 price drops, `review_verdict` column active).

## Iteration 72 — Catch `fetchInPage` `TypeError: Failed to fetch` and Auto-Fallback to UI Search

### Last update

`2026-12-22 11:49 IST` · Commit: `pending-manual-commit` — `Catch in-page fetch errors cleanly, settle PORTAL_HOME_URL networkidle, and fall back to UI search`

### Expected change and Functioning

- Prevent transient `fetchInPage` network/CORS aborts (`TypeError: Failed to fetch`, observed on `P9FZ8S_0` at `11:46:09 IST` right between `N61WXB_0` and `BCSVTW_0` succeeding) from bubbling out of `page.evaluate()` and failing the watch check.
- Wait for `PORTAL_HOME_URL` `networkidle` settle after navigating back from search results, and on any `fetchError` reload `PORTAL_HOME_URL` cleanly and fall back automatically to `_runUiSearchAndCapture()`.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\indigoConnector.mjs`:
  - Wrapped `fetch()` inside `page.evaluate()` in `try/catch`, returning `{ status: 0, text: "", fetchError }` on failure.
  - On `result?.fetchError`, reloads `PORTAL_HOME_URL` (`networkidle` + `1200ms` settle) and falls through to `_runUiSearchAndCapture()`.
  - Added `waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {})` settle after returning to `PORTAL_HOME_URL`.
- Neon DB cleanup:
  - Reset `P9FZ8S_0` (`status = 'active'`, `consecutive_failures = 0`, `failure_code = NULL`, `failure_reason = NULL`, `last_checked_at = NULL`).
- Verification:
  - `node --check server/indigoConnector.mjs` and `npm run build` (`tsc -b && vite build`) passed cleanly (`1603 modules transformed`, `built in 4.42s`).

## Iteration 73 — Harden Batch `Run Price Check` Concurrency, Connection Refresh & Cooldown Resume

### Last update

`2026-12-22 12:02 IST` · Commit: `pending-manual-commit` — `Prevent duplicate Run Price Check jobs, refresh connection state per bucket, and expose interrupted status on cooldown pause`

### Expected change and Functioning

- Ensure clicking **Run Price Check** checks all eligible active PNRs (> 48 hours to departure, deduplicated by `(origin, destination, depart_date)`) sequentially in the background with live progress, OTP pause/resume, Stop support, and resumable `"interrupted"` status if IndiGo's rate-limit cooldown trips mid-run.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\apiHandler.mjs`:
  - Guarded `POST /api/v1/price-watch/run-async` against launching duplicate concurrent `price_watch` runs when a job is already `"running"`.
  - Updated `executeDeduplicatedJob()` to refresh `getSearchConnection()` before each bucket and set `job.status = "interrupted"` when deferred by `CircuitOpenError` so the UI displays **Resume Remaining** cleanly.
- Verification:
  - Queried Neon DB: `22` eligible active watches across `22` unique route+date buckets (`depart_at > NOW() + 48 hours`).
  - `node --check server/apiHandler.mjs` and `npm run build` (`tsc -b && vite build`) passed cleanly (`1603 modules transformed`, `built in 4.14s`).

## Iteration 74 — Prevent Neon Postgres `ECONNRESET` Unhandled `'error'` Event Crashes

### Last update

`2026-12-22 12:18 IST` · Commit: `pending-manual-commit` — `Handle Neon pg pool/client ECONNRESET errors safely and retry transient disconnects once`

### Expected change and Functioning

- Prevent Node/Vite from crashing with `Unhandled 'error' event (read ECONNRESET)` when Neon serverless closes an idle TCP/TLS connection.
- Automatically discard broken clients (`client.release(true)`) and retry transient `ECONNRESET` / connection-terminated errors once inside `withDb`.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\db.mjs`:
  - Added `sharedPool.on("error", ...)` listener and enabled `keepAlive: true` (`keepAliveInitialDelayMillis: 10000`, `idleTimeoutMillis: 10000`, `connectionTimeoutMillis: 15000`).
- `c:\Users\goenk\Desktop\Travelcrm\server\apiHandler.mjs`:
  - Updated `withDb()` to attach per-checkout `client.on("error", ...)` handlers, release broken sockets with `client.release(true)`, and retry once on transient `ECONNRESET` / connection errors (`isTransientDbError`).
- Verification:
  - Verified simulated `pool.emit('error', ECONNRESET)` logs `[Neon Pool Idle Error] read ECONNRESET` cleanly without crashing Node, followed by `GET /api/v1/health` returning `200 {"status":"ok","database":"neon_postgres"}`.
  - `node --check server/db.mjs`, `node --check server/apiHandler.mjs`, and `npm run build` (`tsc -b && vite build`) passed cleanly (`1603 modules transformed`, `built in 4.96s`).

## Iteration 75 — Fix Cold-Start PostgreSQL `40P01` Deadlock in `ensureSchema()`

### Last update

`2026-12-22 12:28 IST` · Commit: `pending-manual-commit` — `Serialize cold-start ensureSchema() with a single-flight promise to eliminate concurrent DDL deadlocks`

### Expected change and Functioning

- Prevent PostgreSQL `40P01` (`deadlock detected` on `AccessExclusiveLock`) when the frontend fires parallel requests (`/api/v1/price-watches`, `/api/v1/alerts`, `/api/v1/connectors`, `/api/v1/jobs`) right after `npm run dev` starts.
- Serialize `ensureSchema()` via a shared `schemaPromise` so only the first request executes schema checks/DDL while concurrent requests await the same promise cleanly.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\apiHandler.mjs`:
  - Added single-flight `schemaPromise` coordination around `ensureSchema(client)` inside `withDb()`.
- Verification:
  - Fired 5 simultaneous cold-start requests (`/api/v1/price-watches`, `/api/v1/alerts`, `/api/v1/connectors`, `/api/v1/jobs`, `/api/v1/health`) against Neon Postgres: all 5 returned HTTP `200` with zero deadlocks.
  - `node --check server/apiHandler.mjs` and `npm run build` (`tsc -b && vite build`) passed cleanly (`1603 modules transformed`, `built in 4.56s`).

## Iteration 76 — Keep `fetchInPage` Alive on Batch Runs & Fix `0x0` Calendar Arrow + `.no-airport-found` Guard

### Last update

`2026-12-22 13:00 IST` · Commit: `pending-manual-commit` — `Retry fetchInPage after homepage refresh, fix zero-size rdrNextButton click, and exclude no-airport-found nodes`

### Expected change and Functioning

- Keep long 22+ ticket **Run Price Check** batches running via `fetchInPage` by automatically refreshing `PORTAL_HOME_URL` (`networkidle` + `2s`) and retrying `fetchInPage` once on `fetchError` before falling back to UI clicking, with clear diagnostic warnings if fallback occurs.
- Fix UI fallback failures on February/March 2027 dates (`button.rdrNextButton` has `0x0` CSS dimensions so Playwright `.click()` waited 30s) and prevent `_selectAirportField()` from clicking `"No airports found in <CODE>"` (`no-airport-found`) placeholders.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\indigoConnector.mjs`:
  - Added `runFetchInPage()` + one-time `PORTAL_HOME_URL` refresh retry before falling back to UI search, plus diagnostic `console.warn` logging for `fetchError` / non-2xx fallback reasons.
  - Updated `_selectDepartureDate()` to advance months via `page.evaluate(() => btn.click())` on `.search-widget-form-body__departure button.rdrNextButton`.
  - Updated `_selectAirportField()` to skip `.no-airport-found` / `No airports found` placeholders and retry briefly (`800ms`) while options hydrate, and added `networkidle` wait in `_runUiSearchAndCapture()`.
- Neon DB cleanup:
  - Reset `consecutive_failures = 0`, `failure_code = NULL`, `failure_reason = NULL` on the 11 failed watches (`CIVETE`, `P96VFF`, `GEFFFQ`, `DHLM3U`, `N7816Y`, `CJP2NB`, `P96VFF`, `E9IY2P`, `CJV7RB`, `E9IY2P`, `C98FPS`).
- Verification:
  - `node --check server/indigoConnector.mjs` and `npm run build` (`tsc -b && vite build`) passed cleanly (`1603 modules transformed`, `built in 14.42s`).
  - Verified live Chrome calendar navigation through multiple months cleanly selected `Departure Date 4 Mar Thursday` (`selectedMar: true`).

## Iteration 77 — Encrypted Runtime Header Cache, Anti-Burst Pacing, Neon Timeout Retry & Live Checking Card Highlight

### Last update

`2026-12-22 19:12 IST` · Commit: `pending-manual-commit` — `Persist encrypted search headers locally, slow fetchInPage pacing to prevent Akamai drops, fix Neon connect timeouts, and highlight active checking card`

### Expected change and Functioning

- Store encrypted runtime search headers (`user_key`) locally alongside the gitignored search template (`access.goindigo.in.runtime.enc`) so **Run Price Check** reuses an active session directly via `fetchInPage` even after restarting `npm run dev` (without forcing UI search #1 unless the session actually expired).
- Reduce Akamai `Failed to fetch` drops during consecutive `fetchInPage` requests by slowing `SerializedRateLimiter` pacing (`3/min`, `9–13s` base gap + jitter), waiting `8s` after homepage refresh before retrying `fetchInPage`, and avoiding unsolicited `Authorization` header injection when the captured template did not use one.
- Prevent `Connection terminated due to connection timeout` crashes during `pool.connect()` by placing `pool.connect()` inside the `withDb()` retry loop and raising `connectionTimeoutMillis` to `25000ms`.
- Highlight whichever PNR card(s) are currently being checked during **Run Price Check** / **Re-check Now** in a distinct amber shade with an animated `"Checking Price…"` badge.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\indigoGuard.mjs`:
  - Adjusted `SerializedRateLimiter` defaults (`maxPerMinute = 3`, `minGapMs = 9000`, `maxGapMs = 13000`).
  - Encrypted live runtime headers (`encryptSecret` -> `${host}.runtime.enc`) in `saveSearchTemplate()` and restored them cleanly in `loadSearchTemplate()`.
- `c:\Users\goenk\Desktop\Travelcrm\server\indigoConnector.mjs`:
  - Restricted `buildFetchInPageRequest()` `Authorization` storage injection strictly to when `missingRequired.has("authorization")`.
  - Increased homepage refresh cooldown wait on `fetchError` retry from `2s` to `8s` and verified airport trigger selection text updates in `_selectAirportField()`.
- `c:\Users\goenk\Desktop\Travelcrm\server\db.mjs`:
  - Raised `connectionTimeoutMillis` from `15000` to `25000`.
- `c:\Users\goenk\Desktop\Travelcrm\server\apiHandler.mjs`:
  - Moved `pool.connect()` inside `withDb()` retry `try/catch` and expanded `isTransientDbError()` with `connection timeout` / `ECONNREFUSED`.
  - Added `current_watch_ids` and `current_route_label` tracking on `executeDeduplicatedJob()` and `serializeJob()`.
- `c:\Users\goenk\Desktop\Travelcrm\src\lib\api.ts`, `src\components\PriceWatchCard.tsx`, `src\pages\PriceWatchPage.tsx`:
  - Added `current_watch_ids`, faster `1500ms` active job polling, and amber highlighted styling + `"Checking Price…"` badge on cards actively being checked.
- Neon DB cleanup:
  - Reset `consecutive_failures = 0`, `failure_code = NULL`, `failure_reason = NULL` on `P96VFF_0`, `CJP2NB_0`, `E9IY2P_1`, `CJV7RB_0`, `DHLM3U_0`.
- Verification:
  - `node --check server/db.mjs server/indigoGuard.mjs server/indigoConnector.mjs server/apiHandler.mjs` and `npm run build` (`tsc -b && vite build`) passed cleanly (`1603 modules transformed`, `built in 11.86s`).
  - Verified `saveSearchTemplate` + `loadSearchTemplate` encrypts on disk (`user_key: "<redacted>"` in JSON) and restores `liveRuntimeHeaders` cleanly across in-memory clears.

## Iteration 78 — Match Corporate Tickets Against IndiGo `Corporate Plus` (`F`) Column Instead of `Saver fare` (`R`)

### Last update

`2026-12-26 13:31 IST` · Commit: `pending-manual-commit` — `Preserve Corporate Plus (F) fares in parseDetailedFlightsFromPayload and match corporate watches to Corporate Plus instead of Saver`

### Expected change and Functioning

- Verified against IndiGo Partner Portal's live `srp-additional/agent.json` & `SearchResultsApp` bundle (`71e9111de16fafba783259.js`): `productClass: "F"` is **Corporate Plus**, `productClass: "M"` is **Corporate Fare**, `productClass: "R"` is **Saver fare**, and `Corporate Plus (F)` is returned in `passengerFares` with `isActive: false` (greyed out in the UI table) when no corporate promocode is applied.
- Updated only `server/fareMatcher.mjs` so corporate bookings (`is_corporate || corporate_code`) preserve and match `Corporate Plus (F)` first (`mapping_rule: "corporate_plus_f"`), rather than matching `Saver fare (R)`.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\fareMatcher.mjs`:
  - Updated `PRODUCT_CLASS_LABELS` (`F: "Corporate Plus (F)"`, `M: "Corporate Fare (M)"`, `J: "Flexi Plus Fare (J)"`, `O: "IndiGo UpFront (O)"`, `BF: "Stretch Corporate (BF)"`).
  - Updated `parseDetailedFlightsFromPayload()` so `isActive: false` is preserved when `pc === "F"` instead of skipping `Corporate Plus`.
  - Updated `matchWatchFare()` corporate branch to match `productClass === "F"` (`Corporate Plus`) first instead of the lowest Economy (`Saver R`) fare, with fallback to `M` / Economy only if `F` is absent.
- Verification:
  - Tested `parseDetailedFlightsFromPayload()` + `matchWatchFare()` with `{ M: 9180 (active), R: 8559 (active), F: 9283 (isActive: false), J: 10100 }`: corporate watch matched `9283` (`pc: "F"`, `Corporate Plus (F)`, `rule: "corporate_plus_f"`) while non-corporate `R` matched `8559` (`rule: "exact_class"`).
  - `node --check server/fareMatcher.mjs` and `npm run build` (`tsc -b && vite build`) passed cleanly (`1603 modules transformed`, `built in 4.38s`).

## Iteration 79 — Batch CSV Transaction Report Upserts & Eliminate Neon Pool Connection Timeouts

### Last update

`2026-12-29 10:27 IST` · Commit: `pending-manual-commit` — `Batch Transaction Report CSV inserts in chunks of 100, remove write locks from GET endpoints, and retry pool connect timeouts`

### Expected change and Functioning

- Eliminate `Error: timeout exceeded when trying to connect` during large Transaction Report CSV imports (`226+` watches) and parallel frontend refreshes.
- Batch `transaction_report_rows` and `price_watches` upserts in `importTransactionReportCsv()` into chunks of 100 rows (~5–8 SQL queries instead of ~800+ sequential round-trips), remove `DELETE FROM price_watches` write locks from `GET /api/v1/price-watches` and `GET /api/v1/pnr-watches`, increase pool capacity (`max: 10`, `30s` connect timeout), and retry `"timeout exceeded"` / `"trying to connect"` in `withDb()`.

### Edits made

- `c:\Users\goenk\Desktop\Travelcrm\server\importer.mjs`:
  - Rewrote `importTransactionReportCsv()` to deduplicate in memory and execute parameterized 100-row multi-value `INSERT ... ON CONFLICT (id) DO UPDATE` chunks inside `BEGIN ... COMMIT` (skipping redundant `ensureSchema()` inside the transaction lock).
- `c:\Users\goenk\Desktop\Travelcrm\server\apiHandler.mjs`:
  - Removed `DELETE FROM price_watches WHERE depart_at <= NOW() + INTERVAL '48 hours'` from `GET /api/v1/pnr-watches` and `GET /api/v1/price-watches` (keeping `WHERE depart_at > NOW() + INTERVAL '48 hours'` read filters; pruning still runs on CSV import, `run-async`, and `scheduler/tick`).
  - Added `"timeout exceeded"` and `"trying to connect"` to `isTransientDbError()` so `withDb()` retries `pool.connect()` timeouts once cleanly.
- `c:\Users\goenk\Desktop\Travelcrm\server\db.mjs`:
  - Raised Neon `pg.Pool` `max` from `5` to `10` and `connectionTimeoutMillis` from `25000` to `30000`.
- Verification:
  - Confirmed `TransactionReport_All_01Dec2026_27Dec2026_20261228192902.csv` (`226` watches: `185 active`, `26 cancelled`, `15 ancillary_only`) is stored cleanly in Neon.
  - Dry-run batched 250-row / 250-PNR import benchmark completed in `5,702ms` (`5.7s`, rolled back cleanly without modifying production data); parallel `/api/v1/price-watches` (`171KB`), `/api/v1/alerts`, and `/api/v1/connectors` completed in `3,453ms` with HTTP `200`.
  - `node --check server/db.mjs server/apiHandler.mjs server/importer.mjs` and `npm run build` (`tsc -b && vite build`) passed cleanly (`1603 modules transformed`, `built in 4.34s`).
