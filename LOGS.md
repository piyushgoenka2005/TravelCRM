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
