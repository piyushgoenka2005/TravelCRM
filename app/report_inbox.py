"""Auto-import IndiGo Transaction Reports that staff download in their normal Chrome.

IndiGo refuses logins from the automated browser, so the main booking account is never
automated. Staff download the Transaction Report (Agent Portal -> My Report) as usual and
this module picks it up from the Downloads folder: no upload, no IndiGo request.
"""

from __future__ import annotations

import json
import logging
import threading
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from app.connectors.indigo import analyze_transaction_report_csv
from app.db import SessionLocal, settings
from app.monitor import apply_transaction_report

logger = logging.getLogger("report_inbox")

STATE_FILE = Path(".travelwatch") / "report_inbox.json"
_MAX_FILE_BYTES = 50 * 1024 * 1024
_MAX_FILE_AGE = timedelta(days=3)
_lock = threading.Lock()


def inbox_dir() -> Path:
    configured = settings.indigo_report_inbox_dir.strip()
    return Path(configured).expanduser() if configured else Path.home() / "Downloads"


def _load_state(state_file: Path) -> dict[str, Any]:
    try:
        return json.loads(state_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"seen": {}, "last_import": None}


def _save_state(state_file: Path, state: dict[str, Any]) -> None:
    state_file.parent.mkdir(parents=True, exist_ok=True)
    state_file.write_text(json.dumps(state, indent=2), encoding="utf-8")


def _read_text(path: Path) -> str:
    raw = path.read_bytes()
    for encoding in ("utf-8-sig", "cp1252"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def _looks_like_report(path: Path) -> bool:
    try:
        with path.open("rb") as handle:
            head = handle.read(4096)
    except OSError:
        return False
    return b"recordlocator" in head.lower()


def get_status(state_file: Path = STATE_FILE) -> dict[str, Any]:
    return {
        "enabled": settings.indigo_report_inbox_enabled,
        "folder": str(inbox_dir()),
        "last_import": _load_state(state_file).get("last_import"),
    }


def import_new_reports(
    folder: Path | None = None,
    state_file: Path = STATE_FILE,
    now: datetime | None = None,
) -> list[dict[str, Any]]:
    """Import every new or changed Transaction Report CSV in ``folder``; returns results."""
    folder = folder or inbox_dir()
    now = now or datetime.now(UTC)
    if not folder.is_dir():
        return []
    with _lock:
        state = _load_state(state_file)
        seen: dict[str, float] = state.setdefault("seen", {})
        candidates = []
        for path in folder.glob("*.csv"):
            try:
                stat = path.stat()
            except OSError:
                continue
            modified = datetime.fromtimestamp(stat.st_mtime, UTC)
            key = str(path.resolve())
            if (
                seen.get(key) == stat.st_mtime
                or now - modified > _MAX_FILE_AGE
                or stat.st_size > _MAX_FILE_BYTES
            ):
                continue
            candidates.append((stat.st_mtime, path, key))

        results: list[dict[str, Any]] = []
        for mtime, path, key in sorted(candidates):
            seen[key] = mtime  # never retry the same version of a file
            if not _looks_like_report(path):
                continue
            try:
                summary = analyze_transaction_report_csv(_read_text(path))
                if not summary.is_transaction_report:
                    continue
                with SessionLocal() as db:
                    result = apply_transaction_report(db, summary)
            except Exception as exc:  # one bad file must not stop the watcher
                logger.exception("Could not import %s", path.name)
                result = {"error": str(exc)[:300]}
            entry = {
                "file": path.name,
                "imported_at": now.isoformat(),
                **{k: v for k, v in result.items() if k != "warnings"},
                "warnings": result.get("warnings", []),
            }
            state["last_import"] = entry
            results.append(entry)
            logger.info("Imported Transaction Report %s: %s", path.name, entry)
        _save_state(state_file, state)
        return results


class ReportInboxWatcher:
    """Polls the Downloads folder every ``interval_seconds`` on a daemon thread."""

    def __init__(self, interval_seconds: int = 30) -> None:
        self.interval_seconds = max(5, interval_seconds)
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self._thread is not None or not settings.indigo_report_inbox_enabled:
            return
        self._thread = threading.Thread(target=self._loop, name="report-inbox", daemon=True)
        self._thread.start()
        logger.info("Watching %s for IndiGo Transaction Reports.", inbox_dir())

    def stop(self) -> None:
        self._stop.set()

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                import_new_reports()
            except Exception:  # the watcher must keep running
                logger.exception("Report inbox scan failed")
            if self._stop.wait(self.interval_seconds):
                return
