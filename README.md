# TravelWatch — Flight Meta-Search & PNR Price Watch (Frontend)

Clean React + TypeScript + Vite + Tailwind CSS v4 frontend ready for a fresh backend integration.

## Pages

- `/` — Home dashboard (active watches, alerts overview, quick actions, supplier status)
- `/search` — Flight Meta-Search across national & international airports
- `/bookings/price-watch` — Price Watch monitor, fare drop alerts, and transaction report import UI
- `/connectors` — IndiGo Search Account supplier configuration & session guard controls

## Development

```powershell
npm install
npm run dev
```

Build production bundle:

```powershell
npm run build
```

> Note: Full-stack backend, NDC API integration, primary portal account, and database were archived on commit `4a51286` before resetting to a clean frontend-only starter.
