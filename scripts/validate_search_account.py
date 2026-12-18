"""One-day validation run for the secondary IndiGo search account.

Runs real fare searches for the routes/dates of currently watched bookings, exactly the
way background Price Watch checks run (secondary account only, signed in, 3-5 minutes
apart, office hours only), and records every outcome in a CSV log.

It stops immediately on the first block (403/429/Access Denied) so the account is not
pushed further. Use the log to decide go / no-go before building the desktop app.

Usage (from the project root, with the backend's .env in place):

    .venv\\Scripts\\python.exe scripts\\validate_search_account.py --max-searches 25
"""

from __future__ import annotations

import argparse
import csv
import sys
import time
from datetime import UTC, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sqlalchemy import select

from app.connectors.indigo_guard import (
    CircuitOpenError,
    RequestPriority,
    SearchWindowClosedError,
    get_supplier_guard,
)
from app.db import PriceWatch, SessionLocal, init_db, settings, utc_now
from app.monitor import (
    CLOSED_WATCH_STATUSES,
    PortalOtpRequiredError,
    fetch_live_offers_for_bucket,
)

LOG_DIR = Path("validation_runs")
FIELDS = [
    "started_at_utc",
    "route",
    "travel_date",
    "corporate_code",
    "outcome",
    "offers",
    "corporate_offers",
    "cheapest_fare",
    "seconds",
    "detail",
]


def _lookups(db, limit: int) -> list[tuple[str, str, object, str, str | None]]:
    now = utc_now()
    rows = db.scalars(
        select(PriceWatch)
        .where(PriceWatch.status.not_in(CLOSED_WATCH_STATUSES), PriceWatch.depart_at > now)
        .order_by(PriceWatch.depart_at)
    ).all()
    seen: set[tuple] = set()
    lookups = []
    for pw in rows:
        key = (
            pw.origin,
            pw.destination,
            pw.depart_at.date(),
            pw.cabin_class,
            (pw.corporate_code or "").upper() or None,
        )
        if key not in seen:
            seen.add(key)
            lookups.append(key)
        if len(lookups) >= limit:
            break
    return lookups


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--max-searches", type=int, default=25)
    args = parser.parse_args()

    if not settings.indigo_search_requires_login:
        print("Refusing to run: INDIGO_SEARCH_REQUIRES_LOGIN is off (would search logged out).")
        return 2

    init_db()
    LOG_DIR.mkdir(exist_ok=True)
    log_path = LOG_DIR / f"search_validation_{datetime.now(UTC):%Y%m%dT%H%M%S}.csv"
    guard = get_supplier_guard("indigo_6e")

    with SessionLocal() as db, log_path.open("w", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=FIELDS)
        writer.writeheader()
        lookups = _lookups(db, args.max_searches)
        if not lookups:
            print("No upcoming watched bookings. Import a Transaction Report first.")
            return 1
        print(f"Planned {len(lookups)} searches, logging to {log_path}")

        counts = {"ok": 0, "error": 0}
        for origin, dest, travel_date, cabin, corp in lookups:
            started = time.time()
            row = {
                "started_at_utc": datetime.now(UTC).isoformat(timespec="seconds"),
                "route": f"{origin}-{dest}",
                "travel_date": str(travel_date),
                "corporate_code": corp or "",
            }
            stop = False
            try:
                with guard.priority_scope(RequestPriority.BACKGROUND):
                    offers = fetch_live_offers_for_bucket(
                        db,
                        origin=origin,
                        destination=dest,
                        travel_date=travel_date,
                        cabin=cabin,
                        corporate_code=corp,
                    )
                row.update(
                    outcome="ok",
                    offers=len(offers),
                    corporate_offers=sum(1 for o in offers if o.is_corporate),
                    cheapest_fare=min((o.total_fare for o in offers), default=""),
                )
                counts["ok"] += 1
            except SearchWindowClosedError as exc:
                row.update(outcome="outside_office_hours", detail=str(exc))
                stop = True
            except CircuitOpenError as exc:
                row.update(outcome="BLOCKED", detail=str(exc))
                stop = True
            except PortalOtpRequiredError as exc:
                row.update(outcome="otp_required", detail=str(exc))
                stop = True
            except Exception as exc:  # noqa: BLE001 - every outcome must be logged
                row.update(outcome="error", detail=str(exc)[:400])
                counts["error"] += 1
            row["seconds"] = round(time.time() - started, 1)
            writer.writerow(row)
            fh.flush()
            print(f"{row['started_at_utc']} {row['route']} {row['travel_date']}: {row['outcome']}")
            if stop:
                print(f"Stopped: {row['outcome']}. {row.get('detail', '')}")
                break

    print(f"Done. ok={counts['ok']} errors={counts['error']}. Log: {log_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
