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
