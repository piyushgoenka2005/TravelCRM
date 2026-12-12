# Travel Agency CRM, Meta-Search & Price Watch Platform

Multi-tenant B2B Travel Agency CRM featuring unified flight meta-search, automated Price Watch monitoring, human-approved reissue workflows, and a realised-savings commission ledger.

## Chosen Tech Stack

| Layer | Technology | Why |
| :--- | :--- | :--- |
| **Frontend** | **Vite + React + TypeScript + Tailwind CSS** | Fast static SPA served directly by Nginx with zero Node.js runtime RAM overhead on the Year-1 VPS, instant dev HMR, and clean typed components for CRM tables & search UI. |
| **Backend API** | **Python 3.11 + FastAPI + Pydantic v2** | Native async concurrency for parallel vendor flight searches, automatic OpenAPI docs, and strict schema/tenant validation. |
| **Database** | **PostgreSQL 16 + SQLAlchemy 2 + Alembic** | ACID-compliant relational storage for multi-tenant agencies, PNRs, price history, and financial commission ledgers. |
| **Queue & Scheduler** | **Redis 7 + Background Worker** | Reliable queued execution for scheduled Price Watch fare checks and rate-limited supplier polling. |
| **Local Infra** | **Docker Compose** | One-command PostgreSQL + Redis setup for local development. |

## Repository Structure

```text
Travelcrm/
├── backend/                  # Python FastAPI API, DB models, connectors & workers
├── frontend/                 # Vite + React + TypeScript + Tailwind CSS CRM UI
├── docker-compose.yml        # Local PostgreSQL 16 + Redis 7
└── Travel_CRM_System_Architecture_and_Milestone_Proposal.pdf
```

## Quick Start (Local Development)

### 1. Start PostgreSQL & Redis
```powershell
docker compose up -d
```

### 2. Backend (FastAPI)
```powershell
cd backend
cp .env.example .env
uv sync --extra dev
uv run uvicorn app.main:app --reload --port 8000
```
API docs will be available at `http://localhost:8000/docs`.

Run backend tests:
```powershell
cd backend
uv run pytest
```

### 3. Frontend (Vite + React)
```powershell
cd frontend
cp .env.example .env
npm install
npm run dev
```
Frontend will be available at `http://localhost:5173`.
