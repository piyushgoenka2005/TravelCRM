"""Travel Price Watch - desktop launcher for the office laptop.

Starts one local process that:
  * serves the dashboard and API at http://127.0.0.1:<port> (this computer only),
  * runs the background Price Watch scheduler (one check every ~1 min, office hours),
  * opens the dashboard in the default browser.

All IndiGo traffic therefore leaves from this laptop, using its normal internet connection.
If the app is already running, launching it again just opens the dashboard.

Run without a console window (used by the Windows shortcuts):
    .venv\\Scripts\\pythonw.exe desktop\\travelwatch_desktop.py
Options:
    --port 8765        local port (default 8765)
    --no-browser       do not open the dashboard (used at Windows start-up)
    --no-scheduler     serve the dashboard only, no background checks
"""

from __future__ import annotations

import argparse
import logging
import os
import socket
import sys
import time
import urllib.request
import webbrowser
from logging.handlers import RotatingFileHandler
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]
HOST = "127.0.0.1"  # never listen on the office network


def _configure_logging() -> Path:
    log_dir = PROJECT_ROOT / "logs"
    log_dir.mkdir(exist_ok=True)
    log_file = log_dir / "desktop.log"
    handler = RotatingFileHandler(log_file, maxBytes=2_000_000, backupCount=5, encoding="utf-8")
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    root = logging.getLogger()
    root.setLevel(logging.INFO)
    root.addHandler(handler)
    if sys.stderr is not None and sys.stderr.isatty():
        root.addHandler(logging.StreamHandler())
    return log_file


def _already_running(port: int) -> bool:
    try:
        with urllib.request.urlopen(f"http://{HOST}:{port}/api/v1/health", timeout=2) as resp:
            return resp.status == 200
    except OSError:
        return False


def _port_free(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        return sock.connect_ex((HOST, port)) != 0


def _open_when_ready(url: str, port: int, timeout_s: float = 30.0) -> None:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        if _already_running(port):
            webbrowser.open(url)
            return
        time.sleep(0.5)


def main() -> int:
    parser = argparse.ArgumentParser(description="Travel Price Watch desktop launcher")
    parser.add_argument("--port", type=int, default=int(os.environ.get("DESKTOP_PORT", "8765")))
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--no-scheduler", action="store_true")
    args = parser.parse_args()

    # The app reads .env and the SQLite path relative to the working directory.
    os.chdir(PROJECT_ROOT)
    sys.path.insert(0, str(PROJECT_ROOT))
    log_file = _configure_logging()
    log = logging.getLogger("desktop")
    url = f"http://{HOST}:{args.port}/"

    if _already_running(args.port):
        log.info("Already running on port %s; opening the dashboard.", args.port)
        if not args.no_browser:
            webbrowser.open(url)
        return 0
    if not _port_free(args.port):
        log.error("Port %s is used by another program. Start with --port <other>.", args.port)
        return 1

    import threading

    import uvicorn

    from app.db import init_db
    from app.desktop import BackgroundScheduler, mount_dashboard
    from app.main import app
    from app.report_inbox import ReportInboxWatcher

    init_db()
    mount_dashboard(app, PROJECT_ROOT / "dist")

    scheduler = None
    if not args.no_scheduler:
        scheduler = BackgroundScheduler(interval_seconds=60)
        scheduler.start()

    # Picks up Transaction Reports downloaded in normal Chrome (no IndiGo traffic).
    inbox = ReportInboxWatcher(interval_seconds=30)
    inbox.start()

    if not args.no_browser:
        threading.Thread(target=_open_when_ready, args=(url, args.port), daemon=True).start()

    log.info("Travel Price Watch running at %s (log: %s)", url, log_file)
    config = uvicorn.Config(app, host=HOST, port=args.port, log_config=None, access_log=False)
    try:
        uvicorn.Server(config).run()
    except KeyboardInterrupt:
        pass
    finally:
        if scheduler is not None:
            scheduler.stop()
        inbox.stop()
        log.info("Travel Price Watch stopped.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
