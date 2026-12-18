import csv
import io
import json
import logging
import queue
import re
import threading
import uuid
from collections.abc import Callable
from concurrent.futures import Future
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from app.connectors.base import BaseAirlineConnector, FlightOffer, PnrRecord
from app.connectors.indigo_guard import (
    INDIGO_MANAGE_BOOKING_URL,
    CircuitOpenError,
    RequestPriority,
    detect_indigo_block_reason,
    indigo_guard,
    is_whitelisted_indigo_url,
)
from app.db import settings

logger = logging.getLogger("indigo")

OTP_PATTERN = re.compile(r"\b(\d{4,8})\b")
PROFILE_ROOT = Path(".playwright_profiles")
INDIGO_HOME_URL = "https://www.goindigo.in/"
INDIGO_SEARCH_FORM_SELECTOR = ".search-widget-form-body__from"
_SEARCH_INFLIGHT: dict[tuple[Any, ...], Future[list[FlightOffer]]] = {}
_SEARCH_INFLIGHT_LOCK = threading.Lock()

# Optional ancillary fee columns in IndiGo Transaction Reports that inflate total vs. base airfare
_ADDON_COLUMNS = (
    "OtherSSRTotal",
    "SEAT",
    "FFWD",
    "INFT",
    "XBPA",
    "XBPB",
    "CPML",
    "JNML",
    "LCML",
    "UPMA",
    "SRCT",
    "VBIR",
    "AGSW",
    "CJSW",
    "NUSW",
    "PTSW",
    "VCSW",
)

_LEG_COLUMNS = (
    ("First Leg", "First Leg Flight No", "First Leg Dep Date"),
    ("Second Leg", "Second Leg Flight No", "Second Leg Dep Date"),
    ("Third Leg", "Third Leg Flight No", "Third Leg Dep Date"),
    ("Fourth Leg", "Fourth Leg Flight No", "Fourth Leg Dep Date"),
)


def extract_otp_from_email(subject: str, body: str) -> str | None:
    """Extract a 4-to-8 digit OTP code from a forwarded supplier OTP email."""
    combined = f"{subject}\n{body}"
    for line in combined.splitlines():
        low = line.lower()
        if "otp" in low or "verification" in low or "code" in low:
            match = OTP_PATTERN.search(line)
            if match:
                return match.group(1)
    match = OTP_PATTERN.search(combined)
    return match.group(1) if match else None


def _to_float(raw: str | None) -> float:
    if not raw:
        return 0.0
    try:
        return float(str(raw).replace(",", "").strip())
    except ValueError:
        return 0.0


def _parse_indigo_dep_date(raw: str | None) -> date | None:
    if not raw:
        return None
    cleaned = " ".join(raw.strip().split())
    for fmt in (
        "%d-%b-%Y %I:%M:%S %p",
        "%d-%b-%Y %H:%M:%S",
        "%d-%b-%Y",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d",
        "%d/%m/%Y %H:%M:%S",
        "%d/%m/%Y",
    ):
        try:
            return datetime.strptime(cleaned, fmt).date()
        except ValueError:
            continue
    return None


def _parse_search_datetime(raw: Any) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        parsed = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC)


def _parse_search_date(raw: Any) -> date | None:
    if not isinstance(raw, str) or len(raw) < 10:
        return None
    try:
        return date.fromisoformat(raw[:10])
    except ValueError:
        return None


def _normalize_flight_no(raw: str | None) -> str:
    code = (raw or "").strip().upper().replace(" ", "")
    if not code:
        return ""
    if code.startswith("6E-"):
        return code
    if code.startswith("6E"):
        return f"6E-{code[2:]}"
    return f"6E-{code}"


_BUSINESS_PRODUCT_CLASSES = {"BR", "BC"}
_APPROVED_PAYMENT_STATUSES = {"", "approved", "settled", "paid"}


def _map_cabin(product_class: str | None) -> str:
    """Map an IndiGo product-class code to a cabin. Only Stretch codes are Business."""
    pc = (product_class or "").strip().upper()
    if pc in _BUSINESS_PRODUCT_CLASSES or "STRETCH" in pc:
        return "Business"
    return "Economy"


def _extract_surname(full_name: str | None) -> str:
    tokens = (full_name or "").strip().split()
    return tokens[-1].upper() if tokens else ""


def _parse_report_timestamp(row: dict[str, str]) -> datetime:
    """Best-effort ordering key for a Transaction Report row (payment time, else transaction date)."""
    for raw in (row.get("PaymentDtm"), row.get("Transaction Date"), row.get("BookingDate")):
        cleaned = " ".join((raw or "").strip().split())
        if not cleaned:
            continue
        for fmt in ("%d-%b-%Y %I:%M:%S %p", "%d-%b-%Y %H:%M:%S", "%d-%b-%Y"):
            try:
                return datetime.strptime(cleaned, fmt)
            except ValueError:
                continue
    return datetime.min


JOURNEY_FLIGHT_SEPARATOR = "/"
# A next leg is a connection (same journey) only if it leaves from where the previous one
# landed, within this many hours, and does not fly back to the journey's starting point.
_MAX_CONNECTION_GAP_HOURS = 16


@dataclass(frozen=True)
class _ReportLeg:
    origin: str
    destination: str
    flight: str
    departs: datetime


def _parse_indigo_dep_datetime(raw: str | None) -> datetime | None:
    if not raw:
        return None
    cleaned = " ".join(raw.strip().split())
    for fmt in ("%d-%b-%Y %I:%M:%S %p", "%d-%b-%Y %H:%M:%S", "%d-%b-%Y"):
        try:
            return datetime.strptime(cleaned, fmt)
        except ValueError:
            continue
    parsed = _parse_indigo_dep_date(raw)
    return datetime.combine(parsed, time(0, 0)) if parsed else None


def _group_legs_into_journeys(legs: list[_ReportLeg]) -> list[list[_ReportLeg]]:
    """Group report legs into journeys: connecting legs (e.g. RPR-HYD-GOI) are one journey."""
    journeys: list[list[_ReportLeg]] = []
    for leg in sorted(legs, key=lambda item: item.departs):
        if journeys:
            current = journeys[-1]
            prev = current[-1]
            gap_h = (leg.departs - prev.departs).total_seconds() / 3600.0
            if (
                prev.destination == leg.origin
                and leg.destination != current[0].origin
                and 0 < gap_h <= _MAX_CONNECTION_GAP_HOURS
            ):
                current.append(leg)
                continue
        journeys.append([leg])
    return journeys


@dataclass
class TransactionReportSummary:
    """Result of reading an IndiGo Transaction Report: what to watch and what to retire."""

    records: list[PnrRecord] = field(default_factory=list)
    active_pnrs: set[str] = field(default_factory=set)
    cancelled_pnrs: set[str] = field(default_factory=set)
    flown_pnrs: set[str] = field(default_factory=set)
    # PNRs whose original booking is older than the report window (only later adjustments
    # are present), so the paid fare cannot be known from this report.
    unknown_fare_pnrs: set[str] = field(default_factory=set)
    total_rows: int = 0
    is_transaction_report: bool = False
    date_range_applied: bool | None = None

    def as_counts(self) -> dict[str, Any]:
        return {
            "report_rows": self.total_rows,
            "active_pnrs": len(self.active_pnrs),
            "cancelled_pnrs": len(self.cancelled_pnrs),
            "flown_pnrs": len(self.flown_pnrs),
            "unknown_fare_pnrs": len(self.unknown_fare_pnrs),
            "legs_to_watch": len(self.records),
            "date_range_applied": self.date_range_applied,
        }


def analyze_transaction_report_csv(
    csv_text: str, *, reference_date: date | None = None
) -> TransactionReportSummary:
    """Read an IndiGo Transaction Report CSV and work out each PNR's current state.

    The report has one row per payment/charge transaction, so a PNR appears many times
    (booking, add-ons, date changes, refunds). Rows are merged per PNR:
    - the latest row carries the current itinerary, passenger count and product class;
    - net BaseFare <= 0 after a positive base charge means the fare was fully reversed
      (cancelled); a refund row on its own is NOT treated as a cancellation;
    - no positive base charge in the window means the booking predates the report range,
      so its paid fare is unknown and it is not enrolled.
    """
    today = reference_date or date.today()
    reader = csv.DictReader(io.StringIO(csv_text.lstrip("﻿")))
    summary = TransactionReportSummary(
        is_transaction_report="RecordLocator" in (reader.fieldnames or [])
    )
    if not summary.is_transaction_report:
        return summary

    grouped: dict[str, list[tuple[int, dict[str, str]]]] = {}
    for index, row in enumerate(reader):
        summary.total_rows += 1
        pnr = (row.get("RecordLocator") or "").strip().upper()
        if not pnr:
            continue
        status = (row.get("PaymentStatus") or "").strip().lower()
        if status not in _APPROVED_PAYMENT_STATUSES:
            continue  # declined / failed payment attempts never changed the booking
        grouped.setdefault(pnr, []).append((index, row))

    for pnr, indexed_rows in grouped.items():
        rows = [row for _, row in sorted(indexed_rows, key=lambda item: (_parse_report_timestamp(item[1]), item[0]))]
        latest = rows[-1]

        positive_base = sum(v for v in (_to_float(r.get("BaseFare")) for r in rows) if v > 0)
        net_base = sum(_to_float(r.get("BaseFare")) for r in rows)
        net_total = sum(_to_float(r.get("Total")) for r in rows)
        net_addons = sum(_to_float(r.get(col)) for r in rows for col in _ADDON_COLUMNS)

        if positive_base <= 0:
            summary.unknown_fare_pnrs.add(pnr)
            continue
        if net_base <= 0:
            summary.cancelled_pnrs.add(pnr)
            continue

        legs: list[_ReportLeg] = []
        for leg_col, flt_col, dt_col in _LEG_COLUMNS:
            route = (latest.get(leg_col) or "").strip().upper()
            flt = _normalize_flight_no(latest.get(flt_col))
            dep_at = _parse_indigo_dep_datetime(latest.get(dt_col))
            if "-" in route and flt and dep_at is not None:
                orig, dest = [p.strip() for p in route.split("-", 1)]
                if len(orig) == 3 and len(dest) == 3:
                    legs.append(_ReportLeg(orig, dest, flt, dep_at))
        if not legs:
            summary.unknown_fare_pnrs.add(pnr)
            continue

        journeys = _group_legs_into_journeys(legs)
        upcoming = [j for j in journeys if j[0].departs.date() >= today]
        if not upcoming:
            summary.flown_pnrs.add(pnr)
            continue

        pax_count = max(1, int(_to_float(latest.get("PaxCount")) or 1))
        airfare_total = net_total - net_addons if net_total > net_addons else net_total
        # The report has one total per PNR. A one-journey PNR (direct or connecting) gets its
        # exact per-passenger fare; with several journeys (return / multi-city) the split is an
        # estimate, and those watches never raise automatic alerts.
        fare_per_journey = round(airfare_total / pax_count / len(journeys), 2)
        if fare_per_journey <= 0:
            summary.unknown_fare_pnrs.add(pnr)
            continue
        fare_is_estimated = len(journeys) > 1

        promo = (latest.get("BookingPromoCode") or "").strip().upper() or None
        product_classes = [
            pc.strip().upper() for pc in (latest.get("ProductClass") or "").split("/") if pc.strip()
        ]
        surname = _extract_surname(latest.get("Name1"))
        summary.active_pnrs.add(pnr)

        leg_index = 0
        for journey in journeys:
            first = journey[0]
            product_class = (
                product_classes[leg_index]
                if len(product_classes) == len(legs)
                else (product_classes[0] if product_classes else None)
            )
            leg_index += len(journey)
            if first.departs.date() < today:
                continue
            summary.records.append(
                PnrRecord(
                    pnr=pnr,
                    passenger_last_name=surname,
                    airline_code="6E",
                    origin=first.origin,
                    destination=journey[-1].destination,
                    travel_date=first.departs.date(),
                    flight_number=JOURNEY_FLIGHT_SEPARATOR.join(leg.flight for leg in journey),
                    cabin=_map_cabin(product_class),
                    paid_fare=fare_per_journey,
                    fare_family=product_class,
                    corporate_code=promo,
                    is_corporate=promo is not None,
                    pax_count=pax_count,
                    fare_is_estimated=fare_is_estimated,
                )
            )

    return summary


def parse_transaction_report_csv(
    csv_text: str, *, reference_date: date | None = None
) -> list[PnrRecord]:
    """Parse an IndiGo Transaction Report CSV into upcoming, still-active PNR journeys."""
    return analyze_transaction_report_csv(csv_text, reference_date=reference_date).records


def _record_whitelisted_response(resp: Any) -> None:
    """Passively log whitelisted IndiGo API responses without mutating JS fetch/XHR prototypes."""
    try:
        if not is_whitelisted_indigo_url(resp.url):
            return
        indigo_guard.record_captured_event(
            {
                "url": resp.url,
                "method": resp.request.method,
                "status": resp.status,
                "transport": resp.request.resource_type or "fetch",
            }
        )
    except Exception as exc:  # noqa: BLE001
        logger.debug("Skipped whitelisted response capture: %s", exc)


def _fill_field(locator: Any, text: str) -> None:
    """Fill a visible supplier form field using Playwright's standard locator action."""
    locator.fill(text, timeout=10000)


def _click_control(locator: Any, *, force: bool = False) -> None:
    """Click a supplier control using Playwright's standard actionability checks."""
    locator.click(force=force, timeout=10000)


def _drain_captured_events(page: Any) -> list[dict[str, Any]]:
    """Inspect recent captured events on the guard for any HTTP 403/429 blocks."""
    snap = indigo_guard.snapshot()
    events = snap.get("recent_events") or []
    for ev in events:
        if int(ev.get("status") or 0) in (403, 429):
            raise indigo_guard.trip_block(status_code=int(ev.get("status")))
    return events


def _assert_page_not_blocked(page: Any, *, status_code: int | None = None) -> None:
    """Trip the circuit breaker immediately on HTTP 403/429 or WAF body markers."""
    from playwright.sync_api import Error as PlaywrightError

    body_text = ""
    try:
        body_text = page.inner_text("body")
    except PlaywrightError:
        body_text = ""
    reason = detect_indigo_block_reason(status_code=status_code, body_text=body_text)
    if reason is None and _page_has_captcha(page):
        reason = "IndiGo presented a CAPTCHA or human-verification challenge."
    if reason:
        raise indigo_guard.trip_block(
            status_code=status_code, body_text=body_text, reason=reason
        )


def _is_explore_destination_page(url: str) -> bool:
    return urlsplit(url).path.lower().rstrip("/") == "/explore-destination.html"


def _open_flight_search_page(page: Any) -> None:
    from playwright.sync_api import Error as PlaywrightError

    response = page.goto(settings.indigo_search_url, wait_until="domcontentloaded", timeout=30000)
    _assert_page_not_blocked(page, status_code=response.status if response else None)

    if _is_explore_destination_page(page.url):
        logger.info("IndiGo redirected to Explore Destination; returning to the homepage.")
        response = page.goto(INDIGO_HOME_URL, wait_until="domcontentloaded", timeout=30000)
        _assert_page_not_blocked(page, status_code=response.status if response else None)

    try:
        page.locator(INDIGO_SEARCH_FORM_SELECTOR).wait_for(state="visible", timeout=15000)
    except PlaywrightError:
        book_tab = _first_visible(
            page,
            [
                "[role='tab']:has-text('Book')",
                "button:has-text('Book')",
                "a:has-text('Book')",
            ],
        )
        if book_tab is None:
            raise RuntimeError(
                f"IndiGo flight-search form did not load at {page.url}; "
                "the public Book tab was not available."
            )
        _dismiss_search_overlays(page)
        book_tab.click(timeout=10000)
        try:
            page.locator(INDIGO_SEARCH_FORM_SELECTOR).wait_for(state="visible", timeout=15000)
        except PlaywrightError as retry_exc:
            raise RuntimeError(
                f"IndiGo flight-search form did not load after selecting Book at {page.url}."
            ) from retry_exc


def _select_passenger_count(page: Any, passenger_count: int) -> None:
    from playwright.sync_api import TimeoutError as PlaywrightTimeoutError

    if not 1 <= passenger_count <= 9:
        raise ValueError("IndiGo public search supports between 1 and 9 passengers.")

    selector = page.get_by_role("combobox", name="Pax Selection")
    selector.wait_for(state="visible", timeout=10000)
    selector.click(timeout=10000)
    adult_controls = page.get_by_role(
        "button", name=re.compile(r"^\d+ Adult Add$", re.IGNORECASE)
    )
    adult_controls.first.wait_for(state="visible", timeout=5000)

    current_count = next(
        (
            count
            for count in range(1, 10)
            if page.get_by_role("button", name=f"{count} Adult Add", exact=True).count()
        ),
        None,
    )
    if current_count is None:
        raise RuntimeError("Could not read the adult passenger count in IndiGo's selector.")

    while current_count < passenger_count:
        page.get_by_role(
            "button", name=f"{current_count} Adult Add", exact=True
        ).click(timeout=10000)
        current_count += 1
        page.get_by_role("button", name=f"{current_count} Adult Add", exact=True).wait_for(
            state="visible", timeout=5000
        )

    while current_count > passenger_count:
        plus_button = page.get_by_role(
            "button", name=f"{current_count} Adult Add", exact=True
        )
        minus_button = plus_button.locator("xpath=../button[1]")
        minus_button.click(timeout=10000)
        current_count -= 1
        page.get_by_role("button", name=f"{current_count} Adult Add", exact=True).wait_for(
            state="visible", timeout=5000
        )

    continue_button = page.get_by_role(
        "button", name=f"{passenger_count} Passenger, Continue", exact=True
    )
    try:
        continue_button.wait_for(state="visible", timeout=5000)
    except PlaywrightTimeoutError as exc:
        raise RuntimeError(
            "IndiGo's passenger selector does not match the requested total after setting "
            "adults. Existing child, senior or infant selections may need clearing."
        ) from exc
    continue_button.click(timeout=10000)


def _is_target_closed_error(exc: BaseException) -> bool:
    """Return True if an exception (or its cause) indicates Playwright browser/context closed."""
    cur: BaseException | None = exc
    while cur is not None:
        msg = str(cur).lower()
        if (
            "target page, context or browser has been closed" in msg
            or "target closed" in msg
            or "browser has been closed" in msg
            or "context has been closed" in msg
        ):
            return True
        cur = cur.__cause__
    return False


class _PlaywrightRoleActor:
    """Thread-confined, self-healing Playwright browser session for one IndiGo account role."""

    def __init__(self, role: str) -> None:
        self.role = role
        self._tasks: queue.Queue[
            tuple[Callable[[Any, Any], Any], queue.Queue[tuple[bool, Any]], threading.Event]
        ] = queue.Queue(maxsize=8)
        self._thread = threading.Thread(target=self._run_loop, name=f"indigo-pw-{role}", daemon=True)
        self._thread.start()

    def _open_context(self, pw: Any, profile_dir: Path) -> Any:
        from playwright.sync_api import Error as PlaywrightError

        chrome_args = ["--window-size=1280,900"]
        launch_kwargs: dict[str, Any] = {
            "user_data_dir": str(profile_dir.resolve()),
            "headless": settings.indigo_headless,
            "accept_downloads": True,
            "args": chrome_args,
            # Keep Chrome's normal security sandbox (Playwright turns it off by default,
            # which shows the "--no-sandbox" warning bar).
            "chromium_sandbox": True,
        }
        if settings.indigo_browser_channel:
            launch_kwargs["channel"] = settings.indigo_browser_channel
        try:
            context = pw.chromium.launch_persistent_context(**launch_kwargs)
        except PlaywrightError:
            launch_kwargs.pop("channel", None)
            context = pw.chromium.launch_persistent_context(**launch_kwargs)

        context.on("response", _record_whitelisted_response)
        return context

    def _ensure_live_page(self, pw: Any, profile_dir: Path, context: Any, page: Any) -> tuple[Any, Any]:
        from playwright.sync_api import Error as PlaywrightError

        if context is not None:
            try:
                if page is None or page.is_closed():
                    page = context.pages[0] if context.pages else context.new_page()
                return context, page
            except PlaywrightError:
                try:
                    context.close()
                except Exception as exc:  # noqa: BLE001
                    logger.debug("Cleanup of closed context skipped: %s", exc)
        new_ctx = self._open_context(pw, profile_dir)
        new_page = new_ctx.pages[0] if new_ctx.pages else new_ctx.new_page()
        return new_ctx, new_page

    def _run_loop(self) -> None:
        from playwright.sync_api import sync_playwright

        profile_dir = PROFILE_ROOT / self.role
        profile_dir.mkdir(parents=True, exist_ok=True)

        with sync_playwright() as pw:
            context = None
            page = None
            context, page = self._ensure_live_page(pw, profile_dir, context, page)
            try:
                while True:
                    fn, reply_q, cancelled = self._tasks.get()
                    if cancelled.is_set():
                        continue
                    try:
                        context, page = self._ensure_live_page(pw, profile_dir, context, page)
                        try:
                            result = fn(context, page)
                        except Exception as exc:
                            if not _is_target_closed_error(exc):
                                raise
                            logger.info(
                                "Playwright session (%s) closed; relaunching fresh window cleanly.",
                                self.role,
                            )
                            try:
                                if context is not None:
                                    context.close()
                            except Exception as close_exc:  # noqa: BLE001
                                logger.debug("Stale context close skipped: %s", close_exc)
                            context = None
                            page = None
                            context, page = self._ensure_live_page(pw, profile_dir, context, page)
                            result = fn(context, page)
                        reply_q.put((True, result))
                    except Exception as exc:  # noqa: BLE001
                        reply_q.put((False, exc))
            finally:
                if context is not None:
                    try:
                        context.close()
                    except Exception as exc:  # noqa: BLE001
                        logger.debug("Final context close skipped: %s", exc)

    def run(self, fn: Callable[[Any, Any], Any], timeout: float = 45.0) -> Any:
        reply_q: queue.Queue[tuple[bool, Any]] = queue.Queue()
        cancelled = threading.Event()
        try:
            self._tasks.put_nowait((fn, reply_q, cancelled))
        except queue.Full as exc:
            raise RuntimeError("IndiGo browser request queue is full; retry later.") from exc
        try:
            ok, payload = reply_q.get(timeout=timeout)
        except queue.Empty as exc:
            cancelled.set()
            raise TimeoutError(
                f"IndiGo browser request exceeded its {timeout:.0f}-second execution limit."
            ) from exc
        if ok:
            return payload
        raise payload


_ACTORS: dict[str, _PlaywrightRoleActor] = {}
_ACTORS_LOCK = threading.Lock()


def _get_actor(role: str) -> _PlaywrightRoleActor:
    with _ACTORS_LOCK:
        actor = _ACTORS.get(role)
        if actor is None:
            actor = _PlaywrightRoleActor(role)
            _ACTORS[role] = actor
        return actor


def _page_has_captcha(page: Any) -> bool:
    from playwright.sync_api import Error as PlaywrightError

    try:
        if page.locator("iframe[src*='recaptcha' i], iframe[src*='turnstile' i]").count() > 0:
            return True
        body = page.inner_text("body").lower()
        return any(
            phrase in body
            for phrase in (
                "verify you are human",
                "checking your browser",
                "captcha",
                "access denied",
            )
        )
    except PlaywrightError:
        return False


def _is_portal_authenticated(page: Any) -> bool:
    from playwright.sync_api import Error as PlaywrightError

    try:
        user_id_inputs = page.locator("input[name='userId']")
        if user_id_inputs.count() > 0 and user_id_inputs.first.is_visible():
            return False
        otp_inputs = page.locator(
            "input[placeholder*='OTP' i], input[name*='otp' i], input[id*='otp' i]"
        )
        if otp_inputs.count() > 0 and otp_inputs.first.is_visible():
            return False
        body = page.inner_text("body").lower()
        if "partner login" in body:
            return False
        return "log out" in body or "logout" in body or "sign out" in body or "agent bal" in body
    except PlaywrightError:
        return False


def _first_visible(page: Any, selectors: list[str]) -> Any | None:
    from playwright.sync_api import Error as PlaywrightError

    for sel in selectors:
        loc = page.locator(sel)
        if loc.count() > 0:
            for idx in range(min(loc.count(), 5)):
                item = loc.nth(idx)
                try:
                    if item.is_visible():
                        return item
                except PlaywrightError as exc:
                    logger.debug("Selector check failed for %s: %s", sel, exc)
    return None


def _dismiss_search_overlays(page: Any) -> None:
    from playwright.sync_api import Error as PlaywrightError

    selectors = [
        "button:has-text('Accept All')",
        "#acceptAllBtn",
        "button.popup-modal-with-content__close-overlay-button",
        "button[aria-label='Close panel']",
        "button[aria-label='Close']",
    ]
    for _ in range(3):
        close_btn = _first_visible(page, selectors)
        if close_btn is None:
            return
        try:
            _click_control(close_btn, force=True)
            if close_btn.is_visible():
                raise RuntimeError("IndiGo search overlay remained visible after dismissal.")
        except PlaywrightError as exc:
            raise RuntimeError(f"Could not dismiss an IndiGo search overlay: {exc}") from exc


def _export_storage_json(context: Any, page: Any | None = None) -> str:
    state = context.storage_state()
    if page is not None:
        from playwright.sync_api import Error as PlaywrightError

        try:
            ss = page.evaluate("() => Object.entries(sessionStorage)")
            state["sessionStorage"] = ss
        except PlaywrightError:
            state["sessionStorage"] = []
    return json.dumps(state)


def _restore_session_storage(page: Any, session_data: str | None) -> None:
    if not session_data:
        return
    try:
        parsed = json.loads(session_data)
    except ValueError:
        return
    entries = parsed.get("sessionStorage")
    if not entries or not isinstance(entries, list):
        return
    from playwright.sync_api import Error as PlaywrightError

    try:
        page.evaluate(
            """entries => {
                for (const [k, v] of entries) {
                    if (typeof k === 'string' && typeof v === 'string') {
                        sessionStorage.setItem(k, v);
                    }
                }
            }""",
            entries,
        )
    except PlaywrightError:
        pass


_FARE_FAMILY_BY_PRODUCT = {
    "B": "Saver",
    "R": "Flexi Plus",
    "J": "Super 6E",
    "O": "Flexi Plus",
    "F": "Standard",
    "Y": "Economy",
    "BR": "Stretch",
    "BC": "Stretch+",
}


def _select_widget_airport(page: Any, container_sel: str, airport_code: str) -> None:
    """Open an IndiGo booking widget airport field, type IATA code cleanly, and click match."""
    _dismiss_search_overlays(page)
    _click_control(page.locator(container_sel).first)

    inp = page.locator(f"{container_sel} input").first
    _fill_field(inp, airport_code)

    badge_re = re.compile(rf"^\s*{re.escape(airport_code)}\s*$", re.IGNORECASE)
    row = (
        page.locator(f"{container_sel} .city-selection__list .city-selection__list-item:visible")
        .filter(has=page.locator(".city-selection__list-item--info__right", has_text=badge_re))
        .first
    )
    row.wait_for(state="visible", timeout=10000)
    _dismiss_search_overlays(page)
    _click_control(row)


def _select_widget_date(page: Any, travel_date: date) -> None:
    """Open IndiGo departure date picker and select `travel_date` across retail or partner DOM."""
    target_iso = travel_date.isoformat()
    month_year = travel_date.strftime("%B %Y")
    day_num = str(travel_date.day)
    day_exact_re = re.compile(rf"^\s*{day_num}\s*$")

    page.locator(".search-widget-form-body__departure").first.click(timeout=10000)

    for _ in range(14):
        by_attr = page.locator(f"[data-date='{target_iso}']:visible")
        if by_attr.count() > 0:
            by_attr.first.click(timeout=10000)
            return

        months = page.locator(".search-widget-form-body__departure .rdrMonth")
        month_count = months.count()
        for idx in range(month_count):
            month_loc = months.nth(idx)
            title = month_loc.locator(".rdrMonthName").first.inner_text().strip()
            if title.lower() != month_year.lower():
                continue
            day_btn = month_loc.locator(
                "button.rdrDay:not(.rdrDayPassive):not(.rdrDayDisabled)"
            ).filter(has=page.locator(".date", has_text=day_exact_re))
            if day_btn.count() == 0:
                day_btn = month_loc.locator(
                    "button.rdrDay:not(.rdrDayPassive):not(.rdrDayDisabled)"
                ).filter(has_text=day_exact_re)
            if day_btn.count() > 0:
                day_btn.first.click(timeout=10000)
                return

        next_btn = page.locator(
            ".search-widget-form-body__departure button.rdrNextButton, "
            "button[aria-label='Next Month']"
        )
        if next_btn.count() == 0:
            break
        previous_titles = months.locator(".rdrMonthName").all_text_contents()
        next_btn.first.click(timeout=10000)
        page.wait_for_function(
            """({selector, previous}) => {
                const current = Array.from(document.querySelectorAll(selector))
                    .map((node) => node.textContent.trim());
                return current.join("|") !== previous.join("|");
            }""",
            arg={
                "selector": ".search-widget-form-body__departure .rdrMonthName",
                "previous": previous_titles,
            },
            timeout=5000,
        )

    raise RuntimeError(
        f"Could not select IndiGo departure date {target_iso} in search widget."
    )


_REPORT_FROM_DATE_SELECTORS = [
    "input[formcontrolname*='from' i]",
    "input[name*='from' i]",
    "input[id*='from' i]",
    "input[placeholder*='from' i]",
]
_REPORT_TO_DATE_SELECTORS = [
    "input[formcontrolname*='todate' i]",
    "input[name*='todate' i]",
    "input[id*='todate' i]",
    "input[placeholder*='to date' i]",
    "input[formcontrolname='to' i]",
    "input[name='to' i]",
]


def _fill_report_date(page: Any, selectors: list[str], value: date) -> bool:
    """Type a date into a report filter input; True only if the input kept a value."""
    field_locator = _first_visible(page, selectors)
    if field_locator is None:
        return False
    try:
        input_type = (field_locator.get_attribute("type") or "").lower()
        text = value.isoformat() if input_type == "date" else value.strftime("%d-%b-%Y")
        field_locator.fill(text)
        field_locator.press("Tab")
        return bool((field_locator.input_value() or "").strip())
    except Exception as exc:  # noqa: BLE001
        logger.info("Could not set Transaction Report date (%s): %s", selectors[0], exc)
        return False


def _apply_report_date_range(page: Any, start: date, end: date) -> bool:
    """Set the Transaction Report From/To filter. Returns False when the portal's default
    range had to be used, so the sync can warn that older bookings may be missing."""
    applied_from = _fill_report_date(page, _REPORT_FROM_DATE_SELECTORS, start)
    applied_to = _fill_report_date(page, _REPORT_TO_DATE_SELECTORS, end)
    if not (applied_from and applied_to):
        logger.warning(
            "Transaction Report date range %s..%s could not be set (from=%s, to=%s); "
            "the portal default range was used.",
            start,
            end,
            applied_from,
            applied_to,
        )
    return applied_from and applied_to


class PortalSessionExpiredError(RuntimeError):
    """Raised when an IndiGo Agent Portal browser session has signed out."""


_PROMO_INPUT_SELECTORS = [
    "input[placeholder*='promo' i]",
    "input[name*='promo' i]",
    "input[id*='promo' i]",
    "input[formcontrolname*='promo' i]",
    "input[placeholder*='corporate code' i]",
]
_PROMO_TOGGLE_SELECTORS = [
    "button:has-text('Promo code')",
    "a:has-text('Promo code')",
    "span:has-text('Promo code')",
    "button:has-text('Add promo')",
    "label:has-text('Promo')",
]
SEARCH_SAMPLE_DIR = PROFILE_ROOT / "search_samples"
_MAX_SEARCH_SAMPLES = 40


def _ensure_search_account_signed_in(page: Any, session_data: str | None) -> None:
    """Refuse to search logged-out: corporate/agent fares only show to the signed-in agent."""
    if _is_portal_authenticated(page):
        return
    if session_data:
        _restore_session_storage(page, session_data)
        page.reload(wait_until="domcontentloaded", timeout=30000)
        page.wait_for_timeout(2500)
        _assert_page_not_blocked(page)
        if _is_portal_authenticated(page):
            return
    raise PortalSessionExpiredError(
        "The IndiGo search account (secondary agent ID) is signed out, so corporate fares "
        "are not visible. Reconnect it on the Suppliers page."
    )


def _apply_promo_code(page: Any, code: str) -> bool:
    """Type the booking's corporate/promo code into the search form. True if it stuck."""
    from playwright.sync_api import Error as PlaywrightError

    wanted = code.strip().upper()
    try:
        box = _first_visible(page, _PROMO_INPUT_SELECTORS)
        if box is None:
            toggle = _first_visible(page, _PROMO_TOGGLE_SELECTORS)
            if toggle is None:
                logger.info("IndiGo search form has no promo/corporate code field.")
                return False
            _click_control(toggle)
            page.wait_for_timeout(700)
            box = _first_visible(page, _PROMO_INPUT_SELECTORS)
            if box is None:
                return False
        _fill_field(box, wanted)
        apply_btn = _first_visible(page, ["button:has-text('Apply')"])
        if apply_btn is not None:
            _click_control(apply_btn)
            page.wait_for_timeout(900)
        if _first_visible(page, ["text=/invalid promo/i", "text=/promo code is not valid/i"]):
            logger.info("IndiGo rejected promo/corporate code %s.", wanted)
            return False
        return (box.input_value() or "").strip().upper() == wanted
    except PlaywrightError as exc:
        logger.info("Could not apply promo/corporate code %s: %s", wanted, exc)
        return False


def _save_search_sample(
    payload: dict[str, Any], *, origin: str, destination: str, travel_date: date, promo: str | None
) -> None:
    """Keep recent raw fare responses (fares only) so product classes can be verified later."""
    if not settings.indigo_capture_search_samples:
        return
    try:
        SEARCH_SAMPLE_DIR.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S")
        name = f"{stamp}_{origin}-{destination}_{travel_date.isoformat()}_{promo or 'nopromo'}.json"
        (SEARCH_SAMPLE_DIR / name).write_text(json.dumps(payload), encoding="utf-8")
        samples = sorted(SEARCH_SAMPLE_DIR.glob("*.json"))
        for old in samples[:-_MAX_SEARCH_SAMPLES]:
            old.unlink(missing_ok=True)
    except OSError as exc:
        logger.debug("Search sample not saved: %s", exc)


def _parse_flight_search_json(
    payload: dict[str, Any],
    *,
    origin: str,
    destination: str,
    travel_date: date,
    cabin: str,
    corporate_code: str | None = None,
    flight_number: str | None = None,
    passenger_count: int = 1,
) -> list[FlightOffer]:
    """Normalize observed IndiGo search response fields without inventing missing values."""
    data = payload.get("data")
    if not isinstance(data, dict) or not isinstance(data.get("trips"), list):
        raise ValueError("IndiGo returned an incomplete fare-search response (missing data.trips).")
    trips = data["trips"]
    offers: list[FlightOffer] = []
    req_orig = origin.upper()
    req_dest = destination.upper()
    req_flight = (
        JOURNEY_FLIGHT_SEPARATOR.join(
            _normalize_flight_no(part) for part in flight_number.split(JOURNEY_FLIGHT_SEPARATOR)
        )
        if flight_number
        else None
    )
    rejected_incomplete = 0

    for trip in trips:
        if not isinstance(trip, dict):
            rejected_incomplete += 1
            continue
        for journey in trip.get("journeysAvailable") or []:
            if not isinstance(journey, dict) or journey.get("isSold"):
                continue
            segments = journey.get("segments") or []
            if not segments or not all(isinstance(seg, dict) for seg in segments):
                continue

            designator = journey.get("designator") or {}
            if not isinstance(designator, dict):
                rejected_incomplete += 1
                continue
            orig = str(designator.get("origin") or "").strip().upper()
            dest = str(designator.get("destination") or "").strip().upper()
            if orig != req_orig or dest != req_dest:
                continue

            # One flight number per segment; a connecting journey becomes "6E-7556/6E-311",
            # matching how journeys are stored from the Transaction Report.
            segment_flights: list[str] = []
            carrier = ""
            for seg in segments:
                ident = seg.get("identifier") or {}
                if not isinstance(ident, dict):
                    segment_flights = []
                    break
                carrier = str(ident.get("carrierCode") or "").strip().upper()
                raw_number = str(ident.get("identifier") or "").strip()
                if carrier != "6E" or not raw_number:
                    segment_flights = []
                    break
                raw_flight_number = (
                    raw_number if raw_number.upper().startswith("6E") else f"{carrier}{raw_number}"
                )
                segment_flights.append(_normalize_flight_no(raw_flight_number))
            if not segment_flights or not all(segment_flights):
                continue
            flight_num = JOURNEY_FLIGHT_SEPARATOR.join(segment_flights)
            if req_flight and flight_num != req_flight:
                continue

            dep_raw = str(designator.get("departure") or "")
            arr_raw = str(designator.get("arrival") or "")
            dep_dt = _parse_search_datetime(dep_raw)
            arr_dt = _parse_search_datetime(arr_raw)
            dep_date = _parse_search_date(dep_raw)
            if (
                dep_dt is None
                or arr_dt is None
                or dep_date != travel_date
                or arr_dt <= dep_dt
            ):
                rejected_incomplete += 1
                continue

            for fare in journey.get("passengerFares") or []:
                if not isinstance(fare, dict):
                    rejected_incomplete += 1
                    continue
                if not fare.get("isActive", True):
                    continue
                try:
                    total_amt = float(fare["totalFareAmount"])
                except (KeyError, TypeError, ValueError):
                    rejected_incomplete += 1
                    continue
                if total_amt <= 0:
                    rejected_incomplete += 1
                    continue
                pc = str(fare.get("productClass") or "").strip().upper()
                raw_fc = str(fare.get("FareClass") or "").strip()
                low_fc = raw_fc.lower()
                if "business" in low_fc or "stretch" in low_fc:
                    mapped_cabin = "Business"
                elif "economy" in low_fc:
                    mapped_cabin = "Economy"
                else:
                    mapped_cabin = "Unknown"
                special_code = str(
                    fare.get("specialFareCode") or fare.get("paxDiscountCode") or ""
                ).strip()
                is_corp = bool(special_code) or bool(
                    corporate_code and pc in ("O", "CORP", "SME")
                )
                offers.append(
                    FlightOffer(
                        vendor_code="indigo",
                        vendor_name="IndiGo (6E Portal)",
                        airline_code=carrier or "6E",
                        airline_name="IndiGo",
                        flight_number=flight_num,
                        origin=orig,
                        destination=dest,
                        departure_time=dep_dt,
                        arrival_time=arr_dt,
                        cabin=mapped_cabin,
                        fare_family=_FARE_FAMILY_BY_PRODUCT.get(pc),
                        fare_basis=(
                            str(fare["fareBasis"]).strip()
                            if fare.get("fareBasis") is not None
                            else None
                        ),
                        corporate_code=special_code or corporate_code,
                        is_corporate=is_corp,
                        baggage=None,
                        refundable=None,
                        base_fare=None,
                        taxes=None,
                        total_fare=round(total_amt, 2),
                        offer_ref=(
                            str(fare["fareAvailabilityKey"])
                            if fare.get("fareAvailabilityKey") is not None
                            else None
                        ),
                        comparison_status=(
                            "comparable"
                            if mapped_cabin.lower() == cabin.lower()
                            and pc
                            and passenger_count == 1
                            else "incomplete"
                        ),
                        product_class=pc or None,
                    )
                )

    if rejected_incomplete:
        logger.info(
            "IndiGo fare response rejected %d incomplete flight/fare record(s)",
            rejected_incomplete,
        )
    offers.sort(key=lambda item: item.total_fare)
    return offers


class IndigoConnector(BaseAirlineConnector):
    """IndiGo (6E) connector supporting isolated main_pnr and search_pricing accounts."""

    vendor_code = "indigo"
    display_name = "IndiGo (6E)"

    def start_login(
        self, *, account_role: str, login_id: str, password: str
    ) -> tuple[str, str | None, str | None]:
        """Open IndiGo partner portal and submit credentials to trigger OTP."""
        if settings.indigo_mode == "fixture":
            return ("awaiting_otp", None, None)

        def _do_start(context: Any, page: Any) -> tuple[str, str | None, str | None]:
            resp = page.goto(settings.indigo_portal_url, wait_until="domcontentloaded", timeout=30000)
            page.wait_for_timeout(3000)
            _drain_captured_events(page)
            _assert_page_not_blocked(page, status_code=resp.status if resp else None)

            if _page_has_captcha(page):
                indigo_guard.set_status("needs_user_action", "IndiGo login triggered a CAPTCHA check.")
                return (
                    "error",
                    None,
                    "IndiGo portal presented a CAPTCHA/bot check. Please verify manually in Chrome.",
                )

            if _is_portal_authenticated(page):
                indigo_guard.circuit_breaker.record_success()
                indigo_guard.set_status("connected", "Authenticated on IndiGo portal.")
                return ("connected", _export_storage_json(context, page), None)

            uid_box = _first_visible(
                page, ["input[name='userId']", "input[placeholder*='User Id' i]"]
            )
            pwd_box = _first_visible(
                page, ["input[type='password']", "input[placeholder*='Password' i]"]
            )
            login_btn = _first_visible(
                page,
                [
                    "button:has-text('Login')",
                    "button[type='submit']",
                    "input[type='submit']",
                ],
            )
            if uid_box is None or pwd_box is None or login_btn is None:
                snippet = page.inner_text("body")[:240].replace("\n", " ").strip()
                return (
                    "error",
                    None,
                    f"Could not locate IndiGo partner login form at {page.url}: {snippet}",
                )

            _fill_field(uid_box, login_id)
            _fill_field(pwd_box, password)
            _click_control(login_btn)

            otp_selectors = [
                "input[placeholder*='OTP' i]",
                "input[name*='otp' i]",
                "input[id*='otp' i]",
                "input[autocomplete='one-time-code']",
                "input[maxlength='1']",
            ]

            for _ in range(15):
                page.wait_for_timeout(800)
                _drain_captured_events(page)
                _assert_page_not_blocked(page)
                if _page_has_captcha(page):
                    indigo_guard.set_status("needs_user_action", "IndiGo login triggered CAPTCHA.")
                    return (
                        "error",
                        None,
                        "IndiGo login triggered a CAPTCHA check. Automated bypass is disabled.",
                    )
                if _first_visible(page, otp_selectors) is not None:
                    indigo_guard.set_status("awaiting_otp", "Waiting for manual OTP entry.")
                    return ("awaiting_otp", None, None)

                body_low = page.inner_text("body").lower()
                if any(k in body_low for k in ("enter otp", "one time password", "otp sent")):
                    indigo_guard.set_status("awaiting_otp", "Waiting for manual OTP entry.")
                    return ("awaiting_otp", None, None)

                if "something went wrong" in body_low:
                    indigo_guard.set_status("needs_user_action", "IndiGo refused the login.")
                    return (
                        "error",
                        None,
                        "IndiGo showed 'Something went wrong' after Login. Do not retry "
                        "repeatedly (it can lock the account). Check the same User ID and "
                        "password by signing in yourself in normal Chrome: if that works, "
                        "IndiGo is refusing logins from the automated window.",
                    )
                if any(
                    err in body_low
                    for err in (
                        "invalid user",
                        "invalid password",
                        "incorrect password",
                        "account locked",
                    )
                ):
                    return (
                        "error",
                        None,
                        "IndiGo rejected the User ID or password.",
                    )

                if _is_portal_authenticated(page):
                    indigo_guard.circuit_breaker.record_success()
                    indigo_guard.set_status("connected", "Authenticated on IndiGo portal.")
                    return ("connected", _export_storage_json(context, page), None)

            indigo_guard.set_status("awaiting_otp", "Waiting for manual OTP entry.")
            return ("awaiting_otp", None, None)

        return indigo_guard.run_guarded(
            lambda: _get_actor(account_role).run(_do_start, timeout=50.0),
            priority=RequestPriority.LIVE_USER,
            apply_pacing=True,
        )

    def verify_login_with_otp(
        self,
        *,
        login_id: str,
        password: str,
        otp_code: str,
        account_role: str = "search_pricing",
    ) -> str:
        """Submit caught/entered OTP into the open Playwright session and capture cookies."""
        if settings.indigo_mode == "fixture":
            session_payload = {
                "login_id": login_id,
                "verified_with_otp": otp_code,
                "session_token": f"6e_sess_{uuid.uuid4().hex[:12]}",
                "issued_at": datetime.now(UTC).isoformat(),
            }
            return json.dumps(session_payload)

        def _do_verify(context: Any, page: Any) -> str:
            if _is_portal_authenticated(page):
                return _export_storage_json(context, page)

            split_boxes = page.locator("input[maxlength='1']:visible")
            if split_boxes.count() >= len(otp_code) and len(otp_code) >= 4:
                for idx, ch in enumerate(otp_code):
                    _fill_field(split_boxes.nth(idx), ch)
            else:
                otp_box = _first_visible(
                    page,
                    [
                        "input[placeholder*='OTP' i]",
                        "input[name*='otp' i]",
                        "input[id*='otp' i]",
                        "input[autocomplete='one-time-code']",
                        "input[type='tel']",
                        "input[type='number']",
                        "input[type='text']",
                    ],
                )
                if otp_box is None:
                    raise RuntimeError(
                        "No active OTP prompt found in the browser. "
                        "Click 'Update Credentials' on Suppliers to start a fresh IndiGo login."
                    )
                _fill_field(otp_box, otp_code)

            verify_btn = _first_visible(
                page,
                [
                    "button:has-text('Verify')",
                    "button:has-text('Submit')",
                    "button:has-text('Confirm')",
                    "button:has-text('Continue')",
                    "button:has-text('Login')",
                    "button[type='submit']",
                ],
            )
            if verify_btn is not None:
                _click_control(verify_btn)

            for _ in range(15):
                page.wait_for_timeout(800)
                _drain_captured_events(page)
                _assert_page_not_blocked(page)
                if _is_portal_authenticated(page):
                    page.wait_for_timeout(1200)
                    indigo_guard.circuit_breaker.record_success()
                    indigo_guard.set_status("connected", "Verified via manual OTP.")
                    return _export_storage_json(context, page)
                body_low = page.inner_text("body").lower()
                if any(
                    bad in body_low
                    for bad in ("invalid otp", "incorrect otp", "expired otp", "otp expired")
                ):
                    raise RuntimeError("IndiGo reported invalid or expired OTP. Please try again.")

            raise RuntimeError(
                f"IndiGo login did not complete after OTP submission (current URL: {page.url})."
            )

        return indigo_guard.run_guarded(
            lambda: _get_actor(account_role).run(_do_verify, timeout=45.0),
            priority=RequestPriority.LIVE_USER,
            apply_pacing=True,
        )

    def search_flights(
        self,
        *,
        origin: str,
        destination: str,
        travel_date: date,
        cabin: str,
        session_data: str | None = None,
        account_role: str = "search_pricing",
        corporate_code: str | None = None,
        flight_number: str | None = None,
        passenger_count: int = 1,
    ) -> list[FlightOffer]:
        if account_role != "search_pricing":
            raise ValueError(
                "Fare searches must use the secondary search account; the main booking "
                "account is never used for searching."
            )
        if not 1 <= passenger_count <= 9:
            raise ValueError("IndiGo public search supports between 1 and 9 passengers.")
        if settings.indigo_mode == "fixture":
            dep_1 = datetime.combine(travel_date, time(7, 30), tzinfo=UTC)
            dep_2 = datetime.combine(travel_date, time(16, 45), tzinfo=UTC)
            fixture_offers = [
                FlightOffer(
                    vendor_code=self.vendor_code,
                    vendor_name=self.display_name,
                    airline_code="6E",
                    airline_name="IndiGo",
                    flight_number="6E-204",
                    origin=origin.upper(),
                    destination=destination.upper(),
                    departure_time=dep_1,
                    arrival_time=dep_1 + timedelta(hours=2, minutes=20),
                    cabin=cabin,
                    fare_family="Saver",
                    baggage="15 kg check-in / 7 kg cabin",
                    refundable=False,
                    total_fare=4850.0,
                    offer_ref=f"6e_{uuid.uuid4().hex[:8]}",
                    comparison_status=(
                        "comparable" if passenger_count == 1 else "incomplete"
                    ),
                ),
                FlightOffer(
                    vendor_code=self.vendor_code,
                    vendor_name=self.display_name,
                    airline_code="6E",
                    airline_name="IndiGo",
                    flight_number="6E-618",
                    origin=origin.upper(),
                    destination=destination.upper(),
                    departure_time=dep_2,
                    arrival_time=dep_2 + timedelta(hours=2, minutes=25),
                    cabin=cabin,
                    fare_family="Flexi Plus",
                    baggage="15 kg check-in / 7 kg cabin",
                    refundable=True,
                    total_fare=5490.0,
                    offer_ref=f"6e_{uuid.uuid4().hex[:8]}",
                    comparison_status=(
                        "comparable" if passenger_count == 1 else "incomplete"
                    ),
                ),
            ]
            if flight_number:
                target_flight = _normalize_flight_no(flight_number)
                fixture_offers = [
                    offer
                    for offer in fixture_offers
                    if _normalize_flight_no(offer.flight_number) == target_flight
                ]
            return fixture_offers

        req_orig = origin.strip().upper()
        req_dest = destination.strip().upper()
        target_iso = travel_date.isoformat()

        def _do_search(_context: Any, page: Any) -> list[FlightOffer]:
            from playwright.sync_api import TimeoutError as PlaywrightTimeoutError

            try:
                _open_flight_search_page(page)
                _dismiss_search_overlays(page)
                if settings.indigo_search_requires_login:
                    _ensure_search_account_signed_in(page, session_data)

                _select_widget_airport(page, ".search-widget-form-body__from", req_orig)
                _select_widget_airport(page, ".search-widget-form-body__to", req_dest)
                _dismiss_search_overlays(page)
                _select_widget_date(page, travel_date)
                _select_passenger_count(page, passenger_count)
                promo_applied = _apply_promo_code(page, corporate_code) if corporate_code else False

                _dismiss_search_overlays(page)
                search_btn = _first_visible(
                    page, ["button:has-text('Search')", "button[type='submit']:has-text('Search')"]
                )
                if search_btn is None:
                    raise RuntimeError("Could not locate IndiGo flight Search button.")
                if not search_btn.is_enabled() or search_btn.get_attribute("aria-disabled") == "true":
                    raise RuntimeError(
                        f"IndiGo Search button stayed disabled for {req_orig}->{req_dest} ({target_iso})."
                    )
                try:
                    with page.expect_response(
                        lambda response: any(
                            token in response.url.lower()
                            for token in ("flight/search", "flightsearch", "availability")
                        ),
                        timeout=25000,
                    ) as response_info:
                        _click_control(search_btn)
                except PlaywrightTimeoutError as exc:
                    _assert_page_not_blocked(page)
                    raise RuntimeError(
                        "IndiGo did not return a fare-search response within 25 seconds. "
                        "Confirm the public search widget loaded and try again later."
                    ) from exc

                search_response = response_info.value
                _assert_page_not_blocked(page, status_code=search_response.status)
                if search_response.status != 200:
                    raise RuntimeError(
                        "IndiGo fare-search request failed with HTTP "
                        f"{search_response.status}; no retry or alternate network route was attempted."
                    )
                try:
                    search_payload = search_response.json()
                except Exception as exc:  # noqa: BLE001
                    _assert_page_not_blocked(page)
                    raise RuntimeError(
                        "IndiGo fare-search response was not valid JSON."
                    ) from exc

                if _page_has_captcha(page):
                    _assert_page_not_blocked(page)
                    raise RuntimeError(
                        "IndiGo presented a CAPTCHA or human-verification challenge; search stopped."
                    )

                offers = _parse_flight_search_json(
                    search_payload,
                    origin=req_orig,
                    destination=req_dest,
                    travel_date=travel_date,
                    cabin=cabin,
                    corporate_code=corporate_code,
                    flight_number=flight_number,
                    passenger_count=passenger_count,
                )
                if corporate_code and promo_applied:
                    applied_code = corporate_code.strip().upper()
                    for offer in offers:
                        offer.is_corporate = True
                        offer.corporate_code = applied_code
                _save_search_sample(
                    search_payload,
                    origin=req_orig,
                    destination=req_dest,
                    travel_date=travel_date,
                    promo=corporate_code.strip().upper() if promo_applied and corporate_code else None,
                )
                if flight_number and not offers:
                    raise RuntimeError(
                        "IndiGo returned availability, but no complete fare matched the exact "
                        f"flight {flight_number} on {req_orig}->{req_dest} for {target_iso}."
                    )
                indigo_guard.circuit_breaker.record_success()
                return offers
            except CircuitOpenError:
                raise
            except Exception:
                _assert_page_not_blocked(page)
                if _page_has_captcha(page):
                    raise RuntimeError(
                        "IndiGo presented a CAPTCHA or human-verification challenge; search stopped."
                    )
                raise

        key = (
            req_orig,
            req_dest,
            target_iso,
            cabin.lower(),
            _normalize_flight_no(flight_number) if flight_number else None,
            passenger_count,
            corporate_code,
        )
        with _SEARCH_INFLIGHT_LOCK:
            future = _SEARCH_INFLIGHT.get(key)
            is_owner = future is None
            if future is None:
                future = Future()
                _SEARCH_INFLIGHT[key] = future

        if not is_owner:
            return future.result(timeout=70.0)

        try:
            result = indigo_guard.run_guarded(
                lambda: _get_actor("search_pricing").run(_do_search, timeout=60.0),
                apply_pacing=True,
            )
        except BaseException as exc:
            future.set_exception(exc)
            raise
        else:
            future.set_result(result)
            return result
        finally:
            with _SEARCH_INFLIGHT_LOCK:
                if _SEARCH_INFLIGHT.get(key) is future:
                    del _SEARCH_INFLIGHT[key]

    def fetch_pnrs(self, *, session_data: str | None = None) -> list[PnrRecord]:
        return self.fetch_pnr_report(session_data=session_data).records

    def fetch_pnr_report(self, *, session_data: str | None = None) -> TransactionReportSummary:
        """Download the main account's Transaction Report and summarise current PNR state.

        Only the Transaction Report CSV is trusted: it is the one source that carries the
        paid amount, passenger count and corporate code. The old My Bookings table scrape
        (which stored a placeholder fare of 1.0) is intentionally gone.
        """
        if settings.indigo_mode == "fixture":
            upcoming = date.today() + timedelta(days=14)
            return TransactionReportSummary(
                records=[
                    PnrRecord(
                        pnr="AB12CD",
                        passenger_last_name="SHARMA",
                        airline_code="6E",
                        origin="CCU",
                        destination="DEL",
                        travel_date=upcoming,
                        flight_number="6E-204",
                        cabin="Economy",
                        paid_fare=5800.0,
                    )
                ],
                active_pnrs={"AB12CD"},
                is_transaction_report=True,
                date_range_applied=True,
            )

        report_end = date.today()
        report_start = report_end - timedelta(days=max(1, settings.indigo_report_lookback_days))

        def _download_report(page: Any, button: Any, *, date_range_applied: bool | None) -> TransactionReportSummary | None:
            from playwright.sync_api import Error as PlaywrightError

            try:
                with page.expect_download(timeout=25000) as dl_info:
                    button.click()
                csv_text = Path(dl_info.value.path()).read_text(encoding="utf-8", errors="ignore")
            except PlaywrightError as exc:
                logger.info("Transaction Report download attempt failed: %s", exc)
                return None
            summary = analyze_transaction_report_csv(csv_text)
            if not summary.is_transaction_report:
                logger.info("Downloaded file is not an IndiGo Transaction Report (no RecordLocator column).")
                return None
            summary.date_range_applied = date_range_applied
            return summary

        def _do_fetch(_context: Any, page: Any) -> TransactionReportSummary:
            # 1) Agent Portal -> My Report (/transaction-report CSV)
            page.goto(
                "https://6eagentportal.goindigo.in/redirect-to-agency",
                wait_until="domcontentloaded",
                timeout=30000,
            )
            page.wait_for_timeout(4500)
            _drain_captured_events(page)
            _assert_page_not_blocked(page)

            ap_body = page.inner_text("body").lower()
            tx_link = _first_visible(
                page,
                [
                    "a[href='/transaction-report']",
                    "a:has-text('My Report')",
                    "a:has-text('Transaction Report')",
                ],
            )
            if tx_link is not None and "agency login" not in ap_body:
                tx_link.click()
                page.wait_for_timeout(3500)
                date_range_applied = _apply_report_date_range(page, report_start, report_end)

                submit_btn = _first_visible(
                    page,
                    [
                        "button:has-text('Search')",
                        "button:has-text('Submit')",
                        "button:has-text('Generate')",
                        "button:has-text('Get Report')",
                    ],
                )
                if submit_btn is not None:
                    submit_btn.click()
                    page.wait_for_timeout(2500)

                dl_btn = _first_visible(
                    page,
                    [
                        "button:has-text('Download')",
                        "a:has-text('Download')",
                        "button:has-text('Export')",
                        "button:has-text('CSV')",
                        "a:has-text('CSV')",
                        ".icon-download",
                    ],
                )
                if dl_btn is not None:
                    summary = _download_report(page, dl_btn, date_range_applied=date_range_applied)
                    if summary is not None:
                        indigo_guard.circuit_breaker.record_success()
                        return summary

            # 2) My Bookings -> REPORT export (same CSV format when available)
            page.goto(
                "https://access.goindigo.in/account/my-bookings.html",
                wait_until="domcontentloaded",
                timeout=30000,
            )
            _restore_session_storage(page, session_data)
            page.reload(wait_until="domcontentloaded", timeout=30000)
            page.wait_for_timeout(5000)

            if not _is_portal_authenticated(page):
                raise PortalSessionExpiredError(
                    "IndiGo Agent Portal session expired (~15-30 min timeout). "
                    "Attempting automatic re-login via saved credentials."
                )

            report_btn = _first_visible(
                page,
                [
                    "button:has-text('REPORT')",
                    "a:has-text('REPORT')",
                    "p:has-text('REPORT')",
                    ".icon-download",
                    "button:has-text('Download')",
                ],
            )
            if report_btn is not None:
                summary = _download_report(page, report_btn, date_range_applied=None)
                if summary is not None:
                    indigo_guard.circuit_breaker.record_success()
                    return summary

            raise RuntimeError(
                f"Signed in to IndiGo ({page.url}), but the Transaction Report CSV could not be "
                "downloaded automatically. Download it from Agent Portal -> My Report and use "
                "'Import Transaction Report' on the Price Watch page instead."
            )

        return indigo_guard.run_guarded(
            lambda: _get_actor("main_pnr").run(_do_fetch, timeout=90.0),
            apply_pacing=True,
        )

    def inspect_manage_booking(
        self, *, pnr: str, last_name: str, account_role: str = "main_pnr"
    ) -> dict[str, Any]:
        """Inspect IndiGo Edit-Booking page with in-page Proxy API capture for whitelisted origins."""
        norm_pnr = pnr.strip().upper()
        norm_last = last_name.strip().upper()
        if settings.indigo_mode == "fixture":
            return {
                "pnr": norm_pnr,
                "last_name": norm_last,
                "url": INDIGO_MANAGE_BOOKING_URL,
                "captured_events": [],
            }

        def _do_manage(_context: Any, page: Any) -> dict[str, Any]:
            resp = page.goto(INDIGO_MANAGE_BOOKING_URL, wait_until="domcontentloaded", timeout=30000)
            page.wait_for_timeout(2000)
            _drain_captured_events(page)
            _assert_page_not_blocked(page, status_code=resp.status if resp else None)

            pnr_input = _first_visible(
                page,
                [
                    "input[name*='pnr' i]",
                    "input[placeholder*='PNR' i]",
                    "input[placeholder*='Booking' i]",
                ],
            )
            last_input = _first_visible(
                page,
                [
                    "input[name*='lastName' i]",
                    "input[name*='email' i]",
                    "input[placeholder*='Last Name' i]",
                    "input[placeholder*='Email' i]",
                ],
            )
            submit_btn = _first_visible(
                page,
                [
                    "button:has-text('Get Itinerary')",
                    "button:has-text('Retrieve')",
                    "button:has-text('Search')",
                    "button[type='submit']",
                ],
            )
            if pnr_input is not None and last_input is not None and submit_btn is not None:
                _fill_field(pnr_input, norm_pnr)
                _fill_field(last_input, norm_last)
                _click_control(submit_btn)
                for _ in range(12):
                    page.wait_for_timeout(600)
                    events = _drain_captured_events(page)
                    _assert_page_not_blocked(page)
                    if events:
                        break

            indigo_guard.circuit_breaker.record_success()
            return {
                "pnr": norm_pnr,
                "last_name": norm_last,
                "url": page.url,
                "captured_events": indigo_guard.snapshot()["recent_events"],
            }

        return indigo_guard.run_guarded(
            lambda: _get_actor(account_role).run(_do_manage, timeout=60.0),
            priority=RequestPriority.LIVE_USER,
            apply_pacing=True,
        )


CONNECTORS: dict[str, BaseAirlineConnector] = {
    "indigo": IndigoConnector(),
}
