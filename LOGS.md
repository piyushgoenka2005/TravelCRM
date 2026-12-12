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
