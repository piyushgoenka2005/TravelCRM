"""Desktop (office-laptop) mode: one local process serves the dashboard, the API and the
background Price Watch scheduler, so every IndiGo request leaves from this computer.

Used by ``desktop/travelwatch_desktop.py``. The web/Vercel entry points do not import it.
"""

from __future__ import annotations

import logging
import threading
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse

from app.db import SessionLocal
from app.monitor import run_scheduler_tick, run_session_keepalive_pass

logger = logging.getLogger("desktop")

# Paths the dashboard must never shadow.
_BACKEND_PREFIXES = ("api/", "docs", "redoc", "openapi.json")


def mount_dashboard(app: FastAPI, dist_dir: Path) -> None:
    """Serve the built React dashboard (``npm run build`` output) from the API process."""
    dist_dir = dist_dir.resolve()
    index_file = dist_dir / "index.html"
    if not index_file.is_file():
        raise FileNotFoundError(
            f"Dashboard build not found at {index_file}. Run 'npm run build' first."
        )

    # The API's JSON "/" route would hide the dashboard's home page.
    app.router.routes = [
        route for route in app.router.routes if getattr(route, "path", None) != "/"
    ]

    @app.get("/{full_path:path}", include_in_schema=False)
    def dashboard(full_path: str) -> FileResponse:
        if full_path.startswith(_BACKEND_PREFIXES):
            raise HTTPException(status_code=404)
        candidate = (dist_dir / full_path).resolve()
        if full_path and candidate.is_file() and candidate.is_relative_to(dist_dir):
            return FileResponse(candidate)
        # Client-side routes (/price-watch, /connectors, ...) all load the SPA shell.
        return FileResponse(index_file)


def run_scheduler_once() -> dict | None:
    """One background tick: checks at most one due route (pacing and office hours apply)."""
    try:
        with SessionLocal() as db:
            result = run_scheduler_tick(db, enforce_due=True, trigger="desktop_tick")
            if not result.get("deferred_by_breaker"):
                run_session_keepalive_pass(db)
        if result.get("checked") or result.get("deferred_by_breaker"):
            logger.info(
                "Scheduler tick: checked=%s succeeded=%s failed=%s deferred=%s/%s",
                result.get("checked"),
                result.get("succeeded"),
                result.get("failed"),
                result.get("deferred_by_pacing"),
                result.get("deferred_by_breaker"),
            )
        return result
    except Exception:  # the loop must survive any single failed tick
        logger.exception("Scheduler tick failed")
        return None


class BackgroundScheduler:
    """Runs ``run_scheduler_once`` every ``interval_seconds`` on a daemon thread."""

    def __init__(self, interval_seconds: int = 300, first_delay_seconds: int = 60) -> None:
        self.interval_seconds = max(30, interval_seconds)
        self.first_delay_seconds = max(0, first_delay_seconds)
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(target=self._loop, name="price-watch-scheduler", daemon=True)
        self._thread.start()
        logger.info("Background scheduler started (every %ss).", self.interval_seconds)

    def stop(self) -> None:
        self._stop.set()

    def _loop(self) -> None:
        if self._stop.wait(self.first_delay_seconds):
            return
        while not self._stop.is_set():
            run_scheduler_once()
            if self._stop.wait(self.interval_seconds):
                return
