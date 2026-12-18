"""Pilot report: did a week of live Price Watch checks work well enough to rely on?

Reads the local database (check events, watches, reviews) and prints a go / no-go summary
against the criteria in PILOT.md, and writes the full report to pilot_reports/.

Usage (project root):
    .venv\\Scripts\\python.exe scripts\\pilot_report.py --days 7
"""

from __future__ import annotations

import argparse
import sys
from collections import Counter, defaultdict
from datetime import UTC, datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sqlalchemy import select

from app.db import PriceWatch, PriceWatchCheckEvent, SessionLocal, init_db
from app.monitor import CLOSED_WATCH_STATUSES, IST_TZ

REPORT_DIR = Path("pilot_reports")

# Go / no-go thresholds (keep in step with PILOT.md).
MAX_BLOCKS = 0
MIN_OK_RATE = 0.90
MAX_NO_MATCH_RATE = 0.20
MIN_DAILY_COVERAGE = 0.80
MIN_REVIEWED_DROPS = 5
MIN_ALERT_PRECISION = 0.90


def _aware(value: datetime) -> datetime:
    """SQLite returns naive datetimes; the app stores them in UTC."""
    return value if value.tzinfo else value.replace(tzinfo=UTC)


def _pct(part: int, whole: int) -> str:
    return f"{(100.0 * part / whole):.0f}%" if whole else "n/a"


def build_report(days: int, now: datetime | None = None) -> tuple[str, dict]:
    now = now or datetime.now(UTC)
    since = now - timedelta(days=days)
    with SessionLocal() as db:
        events = db.scalars(
            select(PriceWatchCheckEvent).where(PriceWatchCheckEvent.checked_at >= since)
        ).all()
        watches = db.scalars(select(PriceWatch)).all()

    open_watches = [
        w for w in watches if w.status not in CLOSED_WATCH_STATUSES and _aware(w.depart_at) > since
    ]
    outcomes = Counter(e.outcome for e in events)
    blocks = sum(n for k, n in outcomes.items() if k.startswith("blocked:"))
    ok = outcomes["checked"] + outcomes["price_dropped"]
    no_match = outcomes["no_matching_offer"]
    total = len(events)
    failures = total - ok - no_match - blocks

    by_day: dict[str, set[str]] = defaultdict(set)
    for e in events:
        if e.outcome in ("checked", "price_dropped", "no_matching_offer"):
            by_day[_aware(e.checked_at).astimezone(IST_TZ).date().isoformat()].add(e.watch_id)
    active_ids = {w.id for w in open_watches}
    coverage = {
        day: len(ids & active_ids) / len(active_ids) if active_ids else 0.0
        for day, ids in sorted(by_day.items())
    }
    avg_coverage = sum(coverage.values()) / len(coverage) if coverage else 0.0

    dropped = [w for w in watches if w.status == "price_dropped" or w.review_verdict]
    reviewed = [w for w in dropped if w.review_verdict]
    confirmed = [w for w in reviewed if w.review_verdict == "confirmed"]
    wrong = [w for w in reviewed if w.review_verdict == "wrong_alert"]
    alerts_sent = sum(1 for e in events if e.alert_sent)
    precision = len(confirmed) / len(reviewed) if reviewed else 0.0
    confirmed_savings = sum(max(0, w.price_delta or 0) for w in confirmed) / 100.0

    checks = {
        "No IndiGo blocks": blocks <= MAX_BLOCKS,
        f"Checks that returned fares >= {MIN_OK_RATE:.0%}": total > 0
        and (ok + no_match) / max(1, total - blocks) >= MIN_OK_RATE,
        f"'No matching offer' <= {MAX_NO_MATCH_RATE:.0%} of returned checks": (ok + no_match) > 0
        and no_match / (ok + no_match) <= MAX_NO_MATCH_RATE,
        f"Each watched booking checked daily >= {MIN_DAILY_COVERAGE:.0%} (avg)": avg_coverage
        >= MIN_DAILY_COVERAGE,
        f"At least {MIN_REVIEWED_DROPS} price drops reviewed": len(reviewed) >= MIN_REVIEWED_DROPS,
        f"Reviewed alerts correct >= {MIN_ALERT_PRECISION:.0%}": len(reviewed) > 0
        and precision >= MIN_ALERT_PRECISION,
    }
    verdict = "GO" if all(checks.values()) else "NOT YET"

    failure_codes = Counter(
        e.outcome
        for e in events
        if e.outcome not in ("checked", "price_dropped", "no_matching_offer")
        and not e.outcome.startswith("blocked:")
    )

    lines = [
        f"# Price Watch pilot report - last {days} day(s)",
        "",
        f"Generated {now.astimezone(IST_TZ):%d %b %Y %H:%M} IST. **Verdict: {verdict}**",
        "",
        "## Go / no-go",
        "",
        *[f"- [{'x' if passed else ' '}] {name}" for name, passed in checks.items()],
        "",
        "## Checks",
        "",
        f"- Total check results: {total}",
        f"- Returned fares: {ok + no_match} ({_pct(ok + no_match, total)})",
        f"  - Comparable fare found: {ok}",
        (
            f"  - No matching offer (flight / fare type / corporate code): {no_match} "
            f"({_pct(no_match, ok + no_match)} of returned)"
        ),
        f"- Failures: {failures}",
        *[f"  - {code}: {n}" for code, n in failure_codes.most_common()],
        f"- IndiGo blocks / rate limits: {blocks}",
        "",
        "## Coverage (share of open watches checked per day, IST)",
        "",
        *[f"- {day}: {share:.0%}" for day, share in coverage.items()],
        f"- Open watches now: {len(open_watches)}",
        "",
        "## Price drops and reviews",
        "",
        f"- Watches showing a price drop: {sum(1 for w in watches if w.status == 'price_dropped')}",
        f"- Alerts sent in period: {alerts_sent}",
        (
            f"- Reviewed: {len(reviewed)} (confirmed {len(confirmed)}, wrong {len(wrong)}); "
            f"precision {precision:.0%}"
            if reviewed
            else "- Reviewed: 0"
        ),
        f"- Net savings on confirmed drops: INR {confirmed_savings:,.0f}",
        "",
    ]
    if wrong:
        lines += ["### Wrong alerts", ""]
        lines += [
            f"- {w.pnr} {w.flight_number} {w.origin}-{w.destination} "
            f"{w.depart_at.date()} fare {w.product_class or '-'}: {w.review_note or '(no note)'}"
            for w in wrong
        ]
        lines.append("")
    summary = {
        "verdict": verdict,
        "checks": checks,
        "total": total,
        "blocks": blocks,
        "no_match": no_match,
        "reviewed": len(reviewed),
        "precision": precision,
    }
    return "\n".join(lines), summary


def main() -> int:
    parser = argparse.ArgumentParser(description="Price Watch pilot go/no-go report")
    parser.add_argument("--days", type=int, default=7)
    args = parser.parse_args()
    init_db()
    text, summary = build_report(args.days)
    REPORT_DIR.mkdir(exist_ok=True)
    out = REPORT_DIR / f"pilot_report_{datetime.now(UTC):%Y%m%d_%H%M}.md"
    out.write_text(text, encoding="utf-8")
    print(text)
    print(f"\nSaved to {out}")
    return 0 if summary["verdict"] == "GO" else 1


if __name__ == "__main__":
    raise SystemExit(main())
