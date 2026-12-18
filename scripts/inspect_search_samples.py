"""Check the Phase 3 assumptions against real IndiGo search responses.

Reads the fare responses saved by the search account (.playwright_profiles/search_samples)
and compares IndiGo's fare-type codes (productClass) with the codes on your watched
bookings (from the Transaction Report). Run it after the first day of live checks.

Usage (project root):
    .venv\\Scripts\\python.exe scripts\\inspect_search_samples.py
"""

from __future__ import annotations

import json
import sys
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sqlalchemy import select

from app.connectors.indigo import SEARCH_SAMPLE_DIR
from app.db import PriceWatch, SessionLocal, init_db
from app.monitor import CLOSED_WATCH_STATUSES


def summarize_samples(sample_dir: Path) -> dict[str, Any]:
    classes: Counter[str] = Counter()
    class_names: dict[str, Counter[str]] = defaultdict(Counter)
    special_codes: Counter[str] = Counter()
    fare_keys: Counter[str] = Counter()
    connecting = 0
    files = sorted(sample_dir.glob("*.json"))
    for path in files:
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        for trip in (payload.get("data") or {}).get("trips") or []:
            for journey in trip.get("journeysAvailable") or []:
                if len(journey.get("segments") or []) > 1:
                    connecting += 1
                for fare in journey.get("passengerFares") or []:
                    if not isinstance(fare, dict):
                        continue
                    fare_keys.update(fare.keys())
                    pc = str(fare.get("productClass") or "").strip().upper() or "(none)"
                    classes[pc] += 1
                    class_names[pc][str(fare.get("FareClass") or "").strip() or "(none)"] += 1
                    code = str(fare.get("specialFareCode") or fare.get("paxDiscountCode") or "")
                    if code.strip():
                        special_codes[code.strip().upper()] += 1
    return {
        "files": len(files),
        "classes": classes,
        "class_names": class_names,
        "special_codes": special_codes,
        "fare_keys": fare_keys,
        "connecting_journeys": connecting,
    }


def main() -> int:
    init_db()
    info = summarize_samples(SEARCH_SAMPLE_DIR)
    if not info["files"]:
        print(f"No samples in {SEARCH_SAMPLE_DIR}. Run some live checks with the search account first.")
        return 1

    with SessionLocal() as db:
        watched = Counter(
            (w.product_class or "(none)").upper()
            for w in db.scalars(select(PriceWatch)).all()
            if w.status not in CLOSED_WATCH_STATUSES
        )

    print(f"Samples: {info['files']} search responses, {info['connecting_journeys']} connecting journeys\n")
    print("Fare-type codes IndiGo returned (productClass -> FareClass names):")
    for pc, n in info["classes"].most_common():
        names = ", ".join(f"{name} x{c}" for name, c in info["class_names"][pc].most_common(3))
        print(f"  {pc:6} {n:5}  {names}")
    print("\nCorporate / special fare codes seen:", dict(info["special_codes"]) or "none")
    print("\nFare-type codes on your open watches:")
    for pc, n in watched.most_common():
        print(f"  {pc:6} {n:5}")

    missing = [pc for pc in watched if pc not in info["classes"]]
    print()
    if missing:
        print(
            "WARNING: these booking fare types never appeared in IndiGo's search results: "
            f"{', '.join(missing)}. Those watches will show 'no matching offer' until the codes "
            "are mapped (report codes and search codes differ, or the corporate fare is not "
            "offered to the search account)."
        )
    else:
        print("OK: every booking fare type appears in IndiGo's search results.")
    if "totalFareAmount" not in info["fare_keys"]:
        print("WARNING: 'totalFareAmount' missing from fares; the fare parser needs updating.")
    print("\nAll fare fields seen:", ", ".join(sorted(info["fare_keys"])))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
