# IndiGo Meta-Search & Auto PNR Price Watch

Lightweight **Vite + React + Python FastAPI** repository built for **IndiGo-first Flight Meta-Search** and **Auto PNR Price Watch** (extensible later to Air India, MakeMyTrip, etc. by adding one connector file per vendor).

## Tech Stack (Minimal & Light)

| Layer | Technology | Why |
| :--- | :--- | :--- |
| **Frontend** | **Vite + React + TypeScript + Tailwind CSS** | Lightweight SPA compiled to static files (`dist/`). |
| **Backend API** | **Python + FastAPI** | Fast HTTP/JSON API, OpenAPI docs (`/docs`), single Vercel entrypoint (`api/index.py`). |
| **Database** | **SQLite (local) / Neon Postgres (prod)** | Zero Docker/Alembic/Redis overhead; stores only 4 lightweight tables (`vendor_connections`, `otp_inbox`, `pnr_watches`, `alerts`). |
| **Notifications** | **Telegram Bot / Resend Email / In-App** | Instant deduplicated price-drop alerts when net savings beat threshold. |

## Project Layout

```text
Travelcrm/
├── api/index.py             # Vercel Python serverless entrypoint
├── app/
│   ├── main.py              # FastAPI endpoints (search, connect, OTP webhook, PNR watch, cron)
│   ├── db.py                # 4 tables + Fernet credential encryption (SQLite or Postgres)
│   ├── notifier.py          # Telegram / Resend Email / In-App alert sender
│   └── connectors/
│       ├── base.py          # Standard connector contract (for Air India, MMT, etc. later)
│       └── indigo.py        # IndiGo connector (main_pnr vs search_pricing separation + OTP parser)
├── src/                     # Vite + React UI (Meta-Search, Auto PNR Watch, IndiGo Connectors)
├── tests/test_app.py        # End-to-end API tests
├── vercel.json              # Routes /api/* -> FastAPI, SPA fallback -> /index.html
├── requirements.txt         # Runtime Python deps for Vercel
├── pyproject.toml           # Local Python config, pytest & ruff
└── LOGS.md                  # Iteration changelog
```

## Key Features

1. **Dual-Account IndiGo Separation (`POST /api/v1/connectors/indigo/connect`)**
   - `main_pnr`: Used strictly for low-frequency PNR import (`POST /api/v1/connectors/indigo/sync-pnrs`).
   - `search_pricing`: Used for all live Meta-Search (`POST /api/v1/search/flights`) and scheduled Price Watch checks.
2. **OTP Email Webhook (`POST /api/v1/webhooks/inbound-email`)**
   - Receives forwarded supplier OTP emails, extracts the target `email_id` + OTP code, and completes waiting IndiGo connections automatically.
3. **Auto PNR Watch & Alerts (`/api/v1/pnr-watches`, `POST /api/v1/cron/check-pnrs`, `GET /api/v1/alerts`)**
   - Calculates `Paid Fare - Observed Fare - Est. Reissue Fee >= Min Net Savings` with duplicate-alert suppression.

## Local Quick Start

```powershell
cp .env.example .env
python -m venv .venv
.\.venv\Scripts\pip.exe install -r requirements.txt pytest ruff uvicorn
npm install
```

Run backend & frontend together (FastAPI on `8000` + Vite on `5173`):
```powershell
npm run dev
```

Or run them separately:
```powershell
npm run dev:api
npm run dev:ui
```

Verify tests, linter & build:
```powershell
.\.venv\Scripts\python.exe -m pytest -v
.\.venv\Scripts\ruff.exe check app api tests
npm run build
```
