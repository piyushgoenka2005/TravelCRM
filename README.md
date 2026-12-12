# Flight Meta-Search & Price Watch Platform

Unified **Vite + React + Python FastAPI** repository structured for single-project **Vercel** deployment, focused on **multi-supplier Flight Meta-Search** and **automated Price Watch monitoring**.

> **Scope Note:** Project scope has been narrowed from the full Travel CRM proposal to focus exclusively on **Flight Meta-Search** and **Price Watch**. CRM, multi-agency SaaS, reissue approval workflows, and commission/billing modules are omitted for now (see [Omitted Features](#omitted-features-for-now) below).

## Tech Stack

| Layer | Technology | Why |
| :--- | :--- | :--- |
| **Frontend** | **Vite + React + TypeScript + Tailwind CSS** | Lightweight SPA compiled to static assets (`dist/`) with instant HMR and typed comparison/watch tables. |
| **Backend API** | **Python 3.11+ + FastAPI + Pydantic v2** | Async concurrency for parallel supplier API searches, strict offer normalization, and OpenAPI docs (`/docs`), exposed on Vercel via `api/index.py`. |
| **Database** | **PostgreSQL 16 + SQLAlchemy 2 + Alembic** | Relational storage for supplier connections, Price Watch jobs, price history observations, and fare-drop alerts. |
| **Queue & Scheduler** | **Redis 7 + Background Worker** | Queued background polling for scheduled Price Watch checks within supplier rate limits. |
| **Hosting / Dev Infra** | **Vercel (Prod) + Docker Compose (Local)** | Unified single-repo Vercel deployment (`vercel.json`) and one-command local PostgreSQL/Redis setup. |

## Unified Repository Structure (Vercel-Ready)

```text
Travelcrm/
├── api/
│   └── index.py              # Vercel Python serverless entrypoint (exports FastAPI `app`)
├── app/                      # FastAPI backend package (models, connectors, routes, worker)
├── src/                      # Vite + React + TypeScript + Tailwind CSS frontend
├── tests/                    # Backend pytest suite
├── alembic/                  # Database migrations
├── index.html                # Vite HTML entry
├── package.json              # Frontend scripts & dependencies
├── pyproject.toml            # Python project config, pytest & ruff settings
├── requirements.txt          # Python runtime dependencies for Vercel
├── vercel.json               # Routes /api/* -> FastAPI and SPA routes -> /index.html
├── docker-compose.yml        # Local PostgreSQL 16 + Redis 7
├── LOGS.md                   # Iteration changelog & update history
└── Travel_CRM_System_Architecture_and_Milestone_Proposal.pdf
```

## Included Features (Current Scope)

1. **Flight Meta-Search (`/`, `POST /api/v1/search/flights`)**
   - Unified search form (origin, destination, departure date, passengers, cabin, direct-only preference)
   - Parallel dispatch across enabled authorised supplier adapters (`BaseSupplierAdapter`)
   - Independent per-vendor status reporting (`ok`, `timeout`, `error`, `unsupported`)
   - Normalized flight result structure (`StandardFlightResult`) with fare/baggage/comparison status and lowest-price ranking
   - One-click **Watch Fare** enrollment from any search result

2. **Price Watch Monitoring (`/price-watch`, `/api/v1/price-watch/*`)**
   - Enroll flights/routes with a reference fare, minimum drop threshold, and check interval
   - Pause and resume active watches (`PATCH /api/v1/price-watch/watches/{id}/status`)
   - On-demand and scheduled supplier fare checks (`POST /api/v1/price-watch/watches/{id}/check`)
   - Price observation history & automatic fare-drop alert generation (`GET /api/v1/price-watch/alerts`)

## Omitted Features (For Now)

The following modules from the original full CRM architecture are **intentionally omitted** in the current codebase:

* **Authentication, RBAC & User Management** (login, password reset, roles, user management, activity/audit logs)
* **Multi-Agency SaaS / Tenancy** (`agencies`, `agency_subscriptions`, subscription plans, tenant isolation, Super Admin billing/plans)
* **Customer CRM** (`customers`, passenger profiles, tags, follow-up reminders, duplicate warnings, CSV export)
* **Booking & PNR Management** (`bookings`, `pnrs`, ticket/invoice document uploads, CSV booking import)
* **Reissue Workflow & Human Approval Gate** (`reissue_cases`, `reissue_transactions`, manager approvals, airline penalty verification)
* **Commission & Savings-Share Ledger** (`savings_ledger`, `commission_rules`, `commission_entries`, dispute/reversal tracking, agency reports)
* **Email / Notification Delivery & Reporting Dashboards** (SMTP/email alerts, agency/platform analytics)

## Quick Start (Local Development)

### 1. Start PostgreSQL & Redis (optional for DB/queue work)
```powershell
docker compose up -d
```

### 2. Install Dependencies (Root)
```powershell
cp .env.example .env
uv sync --extra dev
npm install
```

### 3. Run API + Frontend Locally
In terminal 1 (FastAPI on port `8000`):
```powershell
.\.venv\Scripts\uvicorn.exe app.main:app --reload --port 8000
```
In terminal 2 (Vite on port `5173`, proxies `/api` to `8000`):
```powershell
npm run dev
```

### 4. Verify Tests, Linter & Production Build
```powershell
.\.venv\Scripts\python.exe -m pytest -v
.\.venv\Scripts\ruff.exe check app api tests
npm run build
```

## Deploying to Vercel

1. Push this repository to GitHub.
2. Import the project in Vercel with the **root directory** (`./`) — Vercel automatically detects Vite (`dist/`) from `vercel.json` and the Python FastAPI function at `api/index.py` using `requirements.txt`.
3. Configure production environment variables (`DATABASE_URL`, `REDIS_URL`) in Vercel Project Settings when connecting managed PostgreSQL/Redis.
