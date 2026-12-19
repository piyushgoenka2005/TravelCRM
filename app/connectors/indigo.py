import copy
import csv
import io
import json
import logging
import queue
import random
import re
import threading
import uuid
from collections.abc import Callable, Iterator
from concurrent.futures import Future
from contextlib import contextmanager
from contextvars import ContextVar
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
    acquire_auth_lock,
    detect_indigo_block_reason,
    indigo_guard,
    is_whitelisted_indigo_search_url,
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
_LIVE_RUNTIME_HEADERS: dict[str, dict[str, str]] = {}
_FORBIDDEN_FETCH_HEADERS = {
    "host",
    "content-length",
    "cookie",
    "connection",
    "user-agent",
    "origin",
    "referer",
    "accept-encoding",
}
_CAPTURE_INIT_SCRIPT = """
(() => {
  if (window.__twCaptureInstalled) return;
  window.__twCaptureInstalled = true;
  window.__twCapturedSearchReqs = [];
  const isTarget = (u) => {
    const low = String(u || "").toLowerCase();
    return low.includes("flight/search") || low.includes("flightsearch") || low.includes("availability");
  };
  const recordReq = (url, method, headers, body) => {
    try {
      if (!isTarget(url)) return;
      let parsedBody = body;
      if (typeof body === "string") {
        try { parsedBody = JSON.parse(body); } catch { /* keep raw string */ }
      }
      window.__twCapturedSearchReqs.push({
        url: String(url),
        method: String(method || "POST").toUpperCase(),
        headers: headers || {},
        body: parsedBody,
        ts: Date.now(),
      });
      if (window.__twCapturedSearchReqs.length > 10) {
        window.__twCapturedSearchReqs.shift();
      }
    } catch { /* ignore capture hook error */ }
  };
  if (typeof window.fetch === "function") {
    window.fetch = new Proxy(window.fetch, {
      apply(target, thisArg, argList) {
        try {
          const [input, init] = argList;
          const url = typeof input === "string" ? input : (input && input.url) || "";
          const method = (init && init.method) || (input && input.method) || "GET";
          const headers = {};
          const rawH = (init && init.headers) || (input && input.headers);
          if (rawH && typeof rawH.forEach === "function") {
            rawH.forEach((v, k) => { headers[k] = v; });
          } else if (rawH && typeof rawH === "object") {
            for (const [k, v] of Object.entries(rawH)) headers[k] = String(v);
          }
          recordReq(url, method, headers, init && init.body);
        } catch { /* never block page fetch */ }
        return Reflect.apply(target, thisArg, argList);
      },
    });
  }
  const origOpen = XMLHttpRequest.prototype.open;
  const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function(method, url) {
    this.__twMeta = { url: String(url || ""), method: String(method || "GET"), headers: {} };
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.setRequestHeader = function(name, value) {
    if (this.__twMeta) this.__twMeta.headers[String(name)] = String(value);
    return origSetHeader.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function(body) {
    if (this.__twMeta) recordReq(this.__twMeta.url, this.__twMeta.method, this.__twMeta.headers, body);
    return origSend.apply(this, arguments);
  };
})();
"""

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
        parsed = datetime.fromisoformat(raw.strip())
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
    """Type with brief human-like pacing, falling back cleanly to `.fill()` for mocks/fallbacks."""
    try:
        locator.click(timeout=10000)
        locator.fill("", timeout=10000)
        locator.press_sequentially(text, delay=random.randint(55, 130))
        return
    except Exception as exc:  # noqa: BLE001
        logger.debug("Paced typing fallback to .fill(): %s", exc)
    locator.fill(text, timeout=10000)


def _click_control(locator: Any, *, force: bool = False) -> None:
    """Click a control with natural mouse movement when available, falling back to `.click()`."""
    try:
        page = getattr(locator, "page", None)
        box = locator.bounding_box()
        if page is not None and box:
            tx = box["x"] + box["width"] / 2.0 + random.uniform(-2.5, 2.5)
            ty = box["y"] + box["height"] / 2.0 + random.uniform(-2.0, 2.0)
            page.mouse.move(tx, ty, steps=10)
            page.wait_for_timeout(random.randint(60, 140))
    except Exception as exc:  # noqa: BLE001
        logger.debug("Mouse move skipped: %s", exc)
    locator.click(force=force, timeout=10000)


def _drain_captured_events(page: Any) -> list[dict[str, Any]]:
    """Return recent whitelisted diagnostic events without re-tripping on stale history."""
    snap = indigo_guard.snapshot()
    return snap.get("recent_events") or []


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


_AKAMAI_BOT_COOKIES = {"_abck", "bm_sz", "bm_sv", "bm_mi", "ak_bmsc"}


def _clear_akamai_bot_cookies(page: Any) -> None:
    """Clear Akamai WAF bot cookies on HTTP/2 connection resets without wiping session."""
    ctx = getattr(page, "context", None)
    if ctx is None:
        return
    try:
        existing = ctx.cookies()
    except Exception:  # noqa: BLE001
        return
    keep = [
        cookie
        for cookie in existing
        if not (
            cookie.get("name") in _AKAMAI_BOT_COOKIES
            and "goindigo.in" in str(cookie.get("domain") or "").lower()
        )
    ]
    if len(keep) == len(existing):
        return
    try:
        ctx.clear_cookies()
        if keep:
            ctx.add_cookies(keep)
    except Exception as exc:  # noqa: BLE001
        logger.debug("Could not refresh Akamai cookies: %s", exc)


def _goto_resilient(page: Any, url: str, *, timeout: int = 30000) -> Any:
    """Navigate cleanly, recovering from Akamai HTTP/2 resets and SPA redirect races."""
    from playwright.sync_api import Error as PlaywrightError

    try:
        return page.goto(url, wait_until="domcontentloaded", timeout=timeout)
    except PlaywrightError as exc:
        low = str(exc).lower()
        if "interrupted by another navigation" in low:
            logger.info("IndiGo SPA redirected during navigation to %s; settling.", url)
            try:
                page.wait_for_load_state("domcontentloaded", timeout=15000)
            except PlaywrightError:
                pass
            page.wait_for_timeout(600)
            return None
        if "err_http2_protocol_error" not in low:
            raise
        logger.info("IndiGo HTTP/2 connection reset on %s; refreshing Akamai cookies and retrying.", url)
        _clear_akamai_bot_cookies(page)
        return page.goto(url, wait_until="domcontentloaded", timeout=timeout)


def _is_explore_destination_page(url: str) -> bool:
    return urlsplit(url).path.lower().rstrip("/") == "/explore-destination.html"


def _open_flight_search_page(page: Any) -> None:
    from playwright.sync_api import Error as PlaywrightError

    response = _goto_resilient(page, settings.indigo_search_url, timeout=30000)
    _assert_page_not_blocked(page, status_code=response.status if response else None)

    if _is_explore_destination_page(page.url):
        logger.info("IndiGo redirected to Explore Destination; returning to search URL.")
        response = _goto_resilient(page, settings.indigo_search_url or INDIGO_HOME_URL, timeout=30000)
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


def parse_proxy_config(raw_proxy_url: str | None) -> dict[str, str] | None:
    """Parse an HTTP/HTTPS/SOCKS5 sticky proxy URL into Playwright's proxy dict cleanly."""
    cleaned = (raw_proxy_url or "").strip()
    if not cleaned:
        return None
    if "://" not in cleaned:
        cleaned = f"http://{cleaned}"
    parsed = urlsplit(cleaned)
    if not parsed.scheme or not parsed.hostname:
        raise ValueError("Invalid proxy URL (expected e.g. http://user:pass@host:port).")
    server = f"{parsed.scheme}://{parsed.hostname}"
    if parsed.port:
        server = f"{server}:{parsed.port}"
    cfg: dict[str, str] = {"server": server}
    if parsed.username is not None:
        cfg["username"] = parsed.username
    if parsed.password is not None:
        cfg["password"] = parsed.password
    return cfg


def _resolve_profile_dir(tenant_id: str, role: str) -> Path:
    """Scope Playwright persistent profiles per tenant while preserving default_agency legacy path."""
    norm_tenant = (tenant_id or "default_agency").strip() or "default_agency"
    safe_tenant = "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in norm_tenant)
    tenant_dir = PROFILE_ROOT / safe_tenant / role
    if norm_tenant == "default_agency" and not tenant_dir.exists():
        legacy_dir = PROFILE_ROOT / role
        if legacy_dir.exists():
            return legacy_dir
    return tenant_dir


def _context_has_akamai_cookies(context: Any) -> bool:
    """Return True if the browser context already holds Akamai telemetry cookies."""
    try:
        for cookie in context.cookies():
            if (
                cookie.get("name") in {"_abck", "bm_sz"}
                and "goindigo.in" in str(cookie.get("domain") or "").lower()
            ):
                return True
    except Exception:  # noqa: BLE001
        return False
    return False


def _ensure_cold_akamai_settle(context: Any, page: Any) -> None:
    """On cold sessions without Akamai cookies, let sensor JS settle ~12-15s before login/API calls."""
    if _context_has_akamai_cookies(context):
        return
    settle_s = min(15.0, max(0.0, float(settings.indigo_cold_settle_seconds)))
    if settle_s <= 0:
        return
    deadline_ms = int(settle_s * 1000)
    elapsed_ms = 0
    while elapsed_ms < deadline_ms:
        step_ms = min(1500, deadline_ms - elapsed_ms)
        page.wait_for_timeout(step_ms)
        elapsed_ms += step_ms
        if elapsed_ms >= 10000 and _context_has_akamai_cookies(context):
            break


class _PlaywrightRoleActor:
    """Thread-confined, self-healing Playwright browser session for one tenant + IndiGo role."""

    def __init__(
        self, role: str, *, tenant_id: str = "default_agency", proxy_url: str | None = None
    ) -> None:
        self.role = role
        self.tenant_id = (tenant_id or "default_agency").strip() or "default_agency"
        self._proxy_url = (proxy_url or "").strip() or None
        self._pending_relaunch = False
        self._tasks: queue.Queue[
            tuple[Callable[[Any, Any], Any], queue.Queue[tuple[bool, Any]], threading.Event]
        ] = queue.Queue(maxsize=8)
        self._thread = threading.Thread(
            target=self._run_loop, name=f"indigo-pw-{self.tenant_id[:8]}-{role}", daemon=True
        )
        self._thread.start()

    def reconfigure_proxy(self, proxy_url: str | None) -> None:
        cleaned = (proxy_url or "").strip() or None
        if cleaned != self._proxy_url:
            self._proxy_url = cleaned
            self._pending_relaunch = True

    def _open_context(self, pw: Any, profile_dir: Path) -> Any:
        from playwright.sync_api import Error as PlaywrightError

        chrome_args = [
            "--disable-blink-features=AutomationControlled",
            "--window-size=1280,900",
        ]
        launch_kwargs: dict[str, Any] = {
            "user_data_dir": str(profile_dir.resolve()),
            "headless": settings.indigo_headless,
            "accept_downloads": True,
            "ignore_default_args": ["--enable-automation"],
            "args": chrome_args,
            # Keep Chrome's normal security sandbox (Playwright turns it off by default,
            # which shows the "--no-sandbox" warning bar).
            "chromium_sandbox": True,
        }
        proxy_cfg = parse_proxy_config(self._proxy_url)
        if proxy_cfg:
            launch_kwargs["proxy"] = proxy_cfg
        if settings.indigo_browser_channel:
            launch_kwargs["channel"] = settings.indigo_browser_channel
        try:
            context = pw.chromium.launch_persistent_context(**launch_kwargs)
        except PlaywrightError:
            launch_kwargs.pop("channel", None)
            context = pw.chromium.launch_persistent_context(**launch_kwargs)

        try:
            context.add_init_script(_CAPTURE_INIT_SCRIPT)
        except Exception as exc:  # noqa: BLE001
            logger.debug("Skipped search capture init script: %s", exc)
        context.on("response", _record_whitelisted_response)
        return context

    def _ensure_live_page(self, pw: Any, profile_dir: Path, context: Any, page: Any) -> tuple[Any, Any]:
        from playwright.sync_api import Error as PlaywrightError

        if self._pending_relaunch and context is not None:
            self._pending_relaunch = False
            try:
                context.close()
            except Exception as exc:  # noqa: BLE001
                logger.debug("Proxy relaunch close skipped: %s", exc)
            context = None
            page = None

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

        profile_dir = _resolve_profile_dir(self.tenant_id, self.role)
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
                                "Playwright session (%s/%s) closed; relaunching fresh window cleanly.",
                                self.tenant_id,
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


_ACTORS: dict[tuple[str, str], _PlaywrightRoleActor] = {}
_ACTORS_LOCK = threading.Lock()
_ACTOR_CTX_TENANT: ContextVar[str] = ContextVar("indigo_actor_tenant", default="default_agency")
_ACTOR_CTX_PROXY: ContextVar[str | None] = ContextVar("indigo_actor_proxy", default=None)


@contextmanager
def actor_context(
    *, tenant_id: str = "default_agency", proxy_url: str | None = None
) -> Iterator[None]:
    """Bind tenant_id and sticky proxy URL for the current IndiGo portal operation."""
    t_tok = _ACTOR_CTX_TENANT.set((tenant_id or "default_agency").strip() or "default_agency")
    p_tok = _ACTOR_CTX_PROXY.set(proxy_url)
    try:
        yield
    finally:
        _ACTOR_CTX_TENANT.reset(t_tok)
        _ACTOR_CTX_PROXY.reset(p_tok)


def _effective_tenant_proxy(
    tenant_id: str, proxy_url: str | None
) -> tuple[str, str | None]:
    eff_tenant = tenant_id if tenant_id != "default_agency" else _ACTOR_CTX_TENANT.get()
    eff_proxy = proxy_url if proxy_url is not None else _ACTOR_CTX_PROXY.get()
    return eff_tenant, eff_proxy


def _get_actor(
    role: str, *, tenant_id: str = "default_agency", proxy_url: str | None = None
) -> _PlaywrightRoleActor:
    norm_tenant = (tenant_id or "default_agency").strip() or "default_agency"
    key = (norm_tenant, role)
    with _ACTORS_LOCK:
        actor = _ACTORS.get(key)
        if actor is None:
            actor = _PlaywrightRoleActor(role, tenant_id=norm_tenant, proxy_url=proxy_url)
            _ACTORS[key] = actor
        elif proxy_url is not None:
            actor.reconfigure_proxy(proxy_url)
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


_PORTAL_AUTH_TEXT_MARKERS = (
    "log out",
    "logout",
    "sign out",
    "fund upload",
    "view gst invoice",
    "my profile",
)


def _is_portal_authenticated(page: Any, *, allow_agent_bal: bool = True) -> bool:
    from playwright.sync_api import Error as PlaywrightError

    try:
        user_id_inputs = page.locator("input[name='userId'], input[placeholder*='User Id' i]")
        if user_id_inputs.count() > 0 and user_id_inputs.first.is_visible():
            return False
        pwd_inputs = page.locator("input[type='password']")
        if pwd_inputs.count() > 0 and pwd_inputs.first.is_visible():
            return False
        otp_inputs = page.locator(
            "input[placeholder*='OTP' i], input[name*='otp' i], input[id*='otp' i], "
            "input[autocomplete='one-time-code'], input[maxlength='1']"
        )
        if otp_inputs.count() > 0 and otp_inputs.first.is_visible():
            return False
        body = page.inner_text("body").lower()
        if any(
            marker in body
            for marker in ("partner login", "enter otp", "one time password", "resend otp")
        ):
            return False
        if any(marker in body for marker in _PORTAL_AUTH_TEXT_MARKERS) or _has_non_anonymous_token(
            page
        ):
            return True
        # During the first ~3s of ?linkNav=partner-login_header, the blurred shell already
        # contains "Agent Bal" before the login modal mounts; allow it only after settle/OTP.
        return allow_agent_bal and "agent bal" in body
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
    from playwright.sync_api import Error as PlaywrightError

    _dismiss_search_overlays(page)
    field_loc = page.locator(container_sel).first
    try:
        _click_control(field_loc)
    except PlaywrightError:
        body_low = (page.inner_text("body") or "").lower()
        if settings.indigo_search_requires_login and (
            "partner login" in body_low
            or page.locator("input[name='userId']:visible, input[type='password']:visible").count()
            > 0
        ):
            raise PortalSessionExpiredError(
                "The IndiGo search account (secondary agent ID) session expired on access.goindigo.in. "
                "Verify OTP on Suppliers to reconnect it."
            )
        _dismiss_search_overlays(page)
        _click_control(field_loc)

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
    from playwright.sync_api import Error as PlaywrightError

    target_iso = travel_date.isoformat()
    month_year = travel_date.strftime("%B %Y")
    day_num = str(travel_date.day)
    day_exact_re = re.compile(rf"^\s*{day_num}\s*$")

    if page.locator(".search-widget-form-body__departure .rdrMonth:visible").count() == 0:
        _click_control(page.locator(".search-widget-form-body__departure").first)
    try:
        page.locator(
            f".search-widget-form-body__departure .rdrMonth:visible, [data-date='{target_iso}']:visible"
        ).first.wait_for(state="visible", timeout=10000)
    except PlaywrightError:
        page.wait_for_timeout(450)

    for _ in range(14):
        by_attr = page.locator(f"[data-date='{target_iso}']:visible")
        if by_attr.count() > 0:
            _click_control(by_attr.first)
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
                _click_control(day_btn.first)
                return

        next_btn = page.locator(
            ".search-widget-form-body__departure button.rdrNextButton, "
            "button[aria-label='Next Month']"
        )
        if next_btn.count() == 0:
            break
        previous_titles = months.locator(".rdrMonthName").all_text_contents()
        _click_control(next_btn.first)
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


def _has_non_anonymous_token(page: Any, token_info: dict[str, Any] | None = None) -> bool:
    """Return True if IndiGo token/validate or localStorage holds a non-anonymous user session."""
    if token_info:
        role_code = str(token_info.get("roleCode") or "").strip().lower()
        role_name = str(token_info.get("roleName") or "").strip().lower()
        if role_code and role_code != "wwwa" and role_name != "anonymous":
            return True
    try:
        raw_ctx = page.evaluate("() => localStorage.getItem('bw_cntxt_val')")
    except Exception:  # noqa: BLE001
        return False
    if isinstance(raw_ctx, str) and raw_ctx.strip():
        lowered = raw_ctx.lower()
        return '"rolecode":"wwwa"' not in lowered and '"rolename":"anonymous"' not in lowered
    return False


def _ensure_search_account_signed_in(
    page: Any, session_data: str | None, *, token_info: dict[str, Any] | None = None
) -> None:
    """Refuse to search logged-out: corporate/agent fares only show to the signed-in agent."""
    if _is_portal_authenticated(page) or _has_non_anonymous_token(page, token_info):
        return
    if session_data:
        _restore_session_storage(page, session_data)
        page.reload(wait_until="domcontentloaded", timeout=30000)
        page.wait_for_timeout(2500)
        _assert_page_not_blocked(page)
        if _is_portal_authenticated(page) or _has_non_anonymous_token(page, token_info):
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
    trips = data.get("trips") if isinstance(data, dict) else None
    if type(trips) is not list:
        raise ValueError("IndiGo returned an incomplete fare-search response (missing data.trips).")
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
                raw_fc = str(fare.get("FareClass") or fare.get("fareClass") or "").strip()
                low_fc = raw_fc.lower()
                if "business" in low_fc or "stretch" in low_fc:
                    mapped_cabin = "Business"
                elif "economy" in low_fc:
                    mapped_cabin = "Economy"
                else:
                    mapped_cabin = "Unknown"
                pax_fares = fare.get("paxFares")
                pax_disc = (
                    pax_fares[0].get("passengerDiscountCode") or pax_fares[0].get("fareDiscountCode")
                    if isinstance(pax_fares, list) and pax_fares and isinstance(pax_fares[0], dict)
                    else ""
                )
                special_code = str(
                    fare.get("specialFareCode")
                    or fare.get("paxDiscountCode")
                    or fare.get("promoCode")
                    or pax_disc
                    or ""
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


def _extract_storage_map(page: Any) -> dict[str, str]:
    """Read localStorage and sessionStorage string pairs cleanly for token correlation."""
    try:
        raw = page.evaluate(
            """() => {
                const out = {};
                for (const storeName of ['localStorage', 'sessionStorage']) {
                    const st = window[storeName];
                    if (!st) continue;
                    for (let i = 0; i < st.length; i++) {
                        const k = st.key(i);
                        if (k) out[`${storeName}:${k}`] = String(st.getItem(k) || '');
                    }
                }
                return out;
            }"""
        )
        return raw if isinstance(raw, dict) else {}
    except Exception:  # noqa: BLE001
        return {}


def _find_token_in_blob(blob: str) -> str | None:
    """Extract a bearer/JWT/token field from a storage JSON string if present."""
    stripped = (blob or "").strip()
    if not stripped:
        return None
    if stripped.lower().startswith("bearer "):
        return stripped
    if stripped.startswith(("{", "[")):
        try:
            parsed = json.loads(stripped)
        except ValueError:
            parsed = None
        if isinstance(parsed, dict):
            for key in ("accessToken", "access_token", "token", "idToken", "authToken", "jwt"):
                val = parsed.get(key)
                if isinstance(val, str) and len(val) > 20:
                    return val
            nested = parsed.get("data")
            if isinstance(nested, dict):
                for key in ("accessToken", "access_token", "token"):
                    val = nested.get(key)
                    if isinstance(val, str) and len(val) > 20:
                        return val
    return None


def _correlate_auth_sources(storage_map: dict[str, str], headers: dict[str, str]) -> list[str]:
    """Record which storage keys contain non-empty auth tokens seen in outgoing headers."""
    sources: list[str] = []
    auth_val = next((v for k, v in headers.items() if k.lower() == "authorization"), "")
    token_part = auth_val[7:].strip() if auth_val.lower().startswith("bearer ") else auth_val.strip()
    if token_part:
        for store_key, blob in storage_map.items():
            if token_part in blob:
                sources.append(f"{store_key}::bearer" if auth_val.lower().startswith("bearer ") else store_key)
                break
    return sources


def _mutate_search_payload_node(
    node: Any,
    *,
    origin: str,
    destination: str,
    travel_date: date,
    passenger_count: int,
    corporate_code: str | None,
) -> None:
    """Recursively parameterize a captured SkyPlus/Partner JSON search request body."""
    iso_date = travel_date.isoformat()
    corp_upper = corporate_code.strip().upper() if corporate_code else ""
    if isinstance(node, list):
        for item in node:
            _mutate_search_payload_node(
                item,
                origin=origin,
                destination=destination,
                travel_date=travel_date,
                passenger_count=passenger_count,
                corporate_code=corporate_code,
            )
        return
    if not isinstance(node, dict):
        return

    for key in list(node.keys()):
        low = key.lower()
        val = node[key]
        if key == "criteria" and isinstance(val, list) and val:
            _mutate_search_payload_node(
                val[0],
                origin=origin,
                destination=destination,
                travel_date=travel_date,
                passenger_count=passenger_count,
                corporate_code=corporate_code,
            )
            continue
        if low in ("originstationcodes", "originairportcodes") and isinstance(val, list):
            node[key] = [origin]
        elif low in ("destinationstationcodes", "destinationairportcodes") and isinstance(val, list):
            node[key] = [destination]
        elif low in ("origin", "originairportcode", "originstation", "origincode") and isinstance(val, str):
            node[key] = origin
        elif low in ("destination", "destinationairportcode", "destinationstation", "destinationcode") and isinstance(
            val, str
        ):
            node[key] = destination
        elif low in ("begindate", "departuredate", "traveldate", "deptdate") and isinstance(val, str):
            node[key] = iso_date
        elif low in ("promocode", "promotioncode"):
            node[key] = corp_upper
        elif low == "types" and isinstance(val, list):
            for pax_entry in val:
                if isinstance(pax_entry, dict) and str(pax_entry.get("type") or "").upper() in (
                    "ADT",
                    "ADULT",
                    "",
                ):
                    pax_entry["count"] = passenger_count
                    break
        elif isinstance(val, (dict, list)):
            _mutate_search_payload_node(
                val,
                origin=origin,
                destination=destination,
                travel_date=travel_date,
                passenger_count=passenger_count,
                corporate_code=corporate_code,
            )


class IndiGoSearchAdapter:
    """Base adapter building and running `fetchInPage` flight searches without UI clicks."""

    portal_host: str = "access.goindigo.in"

    def build_request(
        self,
        page: Any,
        *,
        origin: str,
        destination: str,
        travel_date: date,
        corporate_code: str | None,
        passenger_count: int,
        template: dict[str, Any],
        runtime_headers: dict[str, str] | None = None,
    ) -> dict[str, Any] | None:
        """Build URL, headers, and parameterized JSON body using live page session auth."""
        url = str(template.get("url") or "").strip()
        raw_body = template.get("body")
        if not url or not is_whitelisted_indigo_search_url(url) or not isinstance(raw_body, dict):
            return None

        headers: dict[str, str] = {"content-type": "application/json", "accept": "application/json"}
        missing_required: set[str] = set()
        for source_map in (template.get("headers") or {}, runtime_headers or {}):
            if not isinstance(source_map, dict):
                continue
            for k, v in source_map.items():
                key_str = str(k)
                key_low = key_str.lower()
                val_str = str(v or "")
                if key_low in _FORBIDDEN_FETCH_HEADERS:
                    continue
                if val_str == "<redacted>":
                    missing_required.add(key_low)
                    continue
                if val_str:
                    headers[key_str] = val_str
                    missing_required.discard(key_low)

        if not any(k.lower() == "authorization" for k in headers):
            storage_map = _extract_storage_map(page)
            resolved_auth: str | None = None
            for src in template.get("auth_sources") or []:
                store_key, _, mode = str(src).partition("::")
                blob = storage_map.get(store_key) or ""
                found = _find_token_in_blob(blob)
                if found:
                    resolved_auth = (
                        found
                        if found.lower().startswith("bearer ") or mode != "bearer"
                        else f"Bearer {found}"
                    )
                    break
            if not resolved_auth:
                for store_key, blob in storage_map.items():
                    if any(tok in store_key.lower() for tok in ("bw_cntxt", "token", "auth", "user")):
                        found = _find_token_in_blob(blob)
                        if found:
                            resolved_auth = (
                                found if found.lower().startswith("bearer ") else f"Bearer {found}"
                            )
                            break
            if resolved_auth:
                headers["authorization"] = resolved_auth
                missing_required.discard("authorization")

        # Never fire fetchInPage if a required gateway header (e.g. User_key) is still redacted.
        present_lower = {k.lower() for k in headers}
        if any(req_key not in present_lower for req_key in missing_required):
            return None

        payload = copy.deepcopy(raw_body)
        _mutate_search_payload_node(
            payload,
            origin=origin.upper(),
            destination=destination.upper(),
            travel_date=travel_date,
            passenger_count=passenger_count,
            corporate_code=corporate_code,
        )
        return {
            "url": url,
            "method": str(template.get("method") or "POST").upper(),
            "headers": headers,
            "body": payload,
        }

    def search_in_page(
        self,
        page: Any,
        *,
        origin: str,
        destination: str,
        travel_date: date,
        corporate_code: str | None,
        passenger_count: int,
        template: dict[str, Any],
        runtime_headers: dict[str, str] | None = None,
    ) -> dict[str, Any] | None:
        """Execute JSON search inside the authenticated browser tab (`fetchInPage`)."""
        req = self.build_request(
            page,
            origin=origin,
            destination=destination,
            travel_date=travel_date,
            corporate_code=corporate_code,
            passenger_count=passenger_count,
            template=template,
            runtime_headers=runtime_headers,
        )
        if req is None:
            return None

        result = page.evaluate(
            """async ({ url, method, headers, body }) => {
                const resp = await fetch(url, {
                    method,
                    headers,
                    body: method === 'GET' ? undefined : JSON.stringify(body),
                    credentials: 'include',
                });
                const text = await resp.text();
                return {
                    status: resp.status,
                    contentType: resp.headers.get('content-type') || '',
                    text,
                };
            }""",
            req,
        )
        if not isinstance(result, dict):
            return None
        status = int(result.get("status") or 0)
        text = str(result.get("text") or "")

        if status in (403, 429) or detect_indigo_block_reason(status_code=status, body_text=text):
            raise indigo_guard.trip_block(status_code=status, body_text=text)
        if status == 401:
            _LIVE_RUNTIME_HEADERS.pop(self.portal_host, None)
            raise PortalSessionExpiredError(
                f"IndiGo session expired (HTTP 401 from {req['url']}). Re-verify OTP on Suppliers."
            )
        if status != 200:
            logger.info(
                "IndiGo fetchInPage returned HTTP %s on %s; falling back to UI capture.",
                status,
                req["url"],
            )
            return None
        try:
            payload = json.loads(text)
        except ValueError:
            return None
        if isinstance(payload, dict) and isinstance((payload.get("data") or {}).get("trips"), list):
            return payload
        return None


class AccessPartnerSearchAdapter(IndiGoSearchAdapter):
    portal_host = "access.goindigo.in"


class RetailSkyPlusSearchAdapter(IndiGoSearchAdapter):
    portal_host = "www.goindigo.in"


def get_search_adapter(portal_url: str | None = None) -> IndiGoSearchAdapter:
    host = (urlsplit(portal_url or settings.indigo_search_url).netloc or "").lower()
    if "access.goindigo.in" in host:
        return AccessPartnerSearchAdapter()
    return RetailSkyPlusSearchAdapter()


def _capture_search_template_from_page(
    page: Any,
    *,
    portal_host: str,
    captured_req: dict[str, Any] | None,
    response_status: int,
) -> None:
    """Save live runtime headers in memory and sanitized request template on guard/disk."""
    js_reqs: list[dict[str, Any]] = []
    try:
        raw_js = page.evaluate("() => window.__twCapturedSearchReqs || []")
        if isinstance(raw_js, list):
            js_reqs = [item for item in raw_js if isinstance(item, dict)]
    except Exception:  # noqa: BLE001
        js_reqs = []

    source = js_reqs[-1] if js_reqs else captured_req
    if not source or not source.get("url"):
        return

    raw_headers = {
        str(k): str(v)
        for k, v in (source.get("headers") or {}).items()
        if str(k).lower() not in _FORBIDDEN_FETCH_HEADERS
    }
    if not raw_headers and captured_req and isinstance(captured_req.get("headers"), dict):
        raw_headers = {
            str(k): str(v)
            for k, v in captured_req["headers"].items()
            if str(k).lower() not in _FORBIDDEN_FETCH_HEADERS
        }

    _LIVE_RUNTIME_HEADERS[portal_host] = raw_headers
    storage_map = _extract_storage_map(page)
    auth_sources = _correlate_auth_sources(storage_map, raw_headers)
    indigo_guard.record_search_template(
        portal_host,
        {
            "url": str(source["url"]),
            "method": str(source.get("method") or "POST").upper(),
            "headers": raw_headers,
            "auth_sources": auth_sources,
            "body": source.get("body"),
            "response_status": response_status,
        },
    )


def _finalize_search_offers(
    search_payload: dict[str, Any],
    *,
    req_orig: str,
    req_dest: str,
    travel_date: date,
    cabin: str,
    corporate_code: str | None,
    flight_number: str | None,
    passenger_count: int,
    promo_applied: bool,
) -> list[FlightOffer]:
    target_iso = travel_date.isoformat()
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


class IndigoConnector(BaseAirlineConnector):
    """IndiGo (6E) connector supporting isolated main_pnr and search_pricing accounts."""

    vendor_code = "indigo"
    display_name = "IndiGo (6E)"

    def start_login(
        self,
        *,
        account_role: str,
        login_id: str,
        password: str,
        tenant_id: str = "default_agency",
        proxy_url: str | None = None,
    ) -> tuple[str, str | None, str | None]:
        """Open IndiGo partner portal and submit credentials to trigger OTP."""
        if settings.indigo_mode == "fixture":
            return ("awaiting_otp", None, None)

        def _do_start(context: Any, page: Any) -> tuple[str, str | None, str | None]:
            resp = _goto_resilient(page, settings.indigo_portal_url, timeout=30000)
            _ensure_cold_akamai_settle(context, page)
            uid_selectors = ["input[name='userId']", "input[placeholder*='User Id' i]"]
            pwd_selectors = ["input[type='password']", "input[placeholder*='Password' i]"]
            for step in range(18):
                page.wait_for_timeout(600)
                _drain_captured_events(page)
                _assert_page_not_blocked(page, status_code=resp.status if resp else None)
                if _page_has_captcha(page):
                    indigo_guard.set_status("needs_user_action", "IndiGo login triggered a CAPTCHA check.")
                    return (
                        "error",
                        None,
                        "IndiGo portal presented a CAPTCHA/bot check. Please verify manually in Chrome.",
                    )
                if _first_visible(page, uid_selectors) is not None and _first_visible(page, pwd_selectors) is not None:
                    break
                # Only treat "Agent Bal" as signed-in after giving the Partner Login modal ~4.2s to mount.
                if _is_portal_authenticated(page, allow_agent_bal=step >= 7):
                    indigo_guard.circuit_breaker.record_success()
                    indigo_guard.set_status("connected", "Authenticated on IndiGo portal.")
                    return ("connected", _export_storage_json(context, page), None)

            _drain_captured_events(page)
            _assert_page_not_blocked(page, status_code=resp.status if resp else None)

            if _is_portal_authenticated(page, allow_agent_bal=True):
                indigo_guard.circuit_breaker.record_success()
                indigo_guard.set_status("connected", "Authenticated on IndiGo portal.")
                return ("connected", _export_storage_json(context, page), None)

            uid_box = _first_visible(page, uid_selectors)
            pwd_box = _first_visible(page, pwd_selectors)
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
            for _ in range(10):
                if login_btn.is_enabled():
                    break
                page.wait_for_timeout(200)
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
                        (
                            "IndiGo showed 'Something went wrong' after Login. Do not retry "
                            "repeatedly (it can lock the account). Check the same User ID and "
                            "password by signing in yourself in normal Chrome: if that works, "
                            "IndiGo is refusing logins from the automated window."
                        ),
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

        eff_tenant, eff_proxy = _effective_tenant_proxy(tenant_id, proxy_url)
        with acquire_auth_lock(eff_tenant, account_role):
            return indigo_guard.run_guarded(
                lambda: _get_actor(
                    account_role, tenant_id=eff_tenant, proxy_url=eff_proxy
                ).run(_do_start, timeout=65.0),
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
        tenant_id: str = "default_agency",
        proxy_url: str | None = None,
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
                for _ in range(10):
                    if verify_btn.is_enabled():
                        break
                    page.wait_for_timeout(200)
                _click_control(verify_btn)

            for attempt in range(25):
                page.wait_for_timeout(800)
                _drain_captured_events(page)
                _assert_page_not_blocked(page)
                if _is_portal_authenticated(page, allow_agent_bal=True):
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
                if attempt == 14 and "partner-login_header" in page.url.lower():
                    # Refresh cleanly onto access.goindigo.in/ without the login modal query param.
                    _goto_resilient(page, "https://access.goindigo.in/", timeout=30000)

            raise RuntimeError(
                f"IndiGo login did not complete after OTP submission (current URL: {page.url})."
            )

        eff_tenant, eff_proxy = _effective_tenant_proxy(tenant_id, proxy_url)
        with acquire_auth_lock(eff_tenant, account_role):
            return indigo_guard.run_guarded(
                lambda: _get_actor(
                    account_role, tenant_id=eff_tenant, proxy_url=eff_proxy
                ).run(_do_verify, timeout=60.0),
                priority=RequestPriority.LIVE_USER,
                apply_pacing=True,
            )

    def session_keepalive(
        self,
        *,
        account_role: str = "search_pricing",
        tenant_id: str = "default_agency",
        proxy_url: str | None = None,
    ) -> tuple[bool, str | None]:
        """Lightweight keepalive check on the authenticated browser session when idle."""
        if settings.indigo_mode == "fixture":
            return True, None
        if indigo_guard.circuit_breaker.is_open():
            return True, None

        def _do_keepalive(context: Any, page: Any) -> tuple[bool, str | None]:
            target_url = settings.indigo_search_url or "https://access.goindigo.in/"
            if not page.url or "goindigo.in" not in page.url.lower():
                _goto_resilient(page, target_url, timeout=25000)
                page.wait_for_timeout(1500)
            else:
                try:
                    status = int(
                        page.evaluate(
                            "async () => (await fetch('/', { credentials: 'include' })).status"
                        )
                    )
                    if status in (403, 429):
                        raise indigo_guard.trip_block(status_code=status)
                except CircuitOpenError:
                    raise
                except Exception:  # noqa: BLE001
                    _goto_resilient(page, target_url, timeout=25000)
                    page.wait_for_timeout(1500)

            _assert_page_not_blocked(page)
            if _is_portal_authenticated(page, allow_agent_bal=True) or _has_non_anonymous_token(page):
                return True, _export_storage_json(context, page)
            return False, None

        eff_tenant, eff_proxy = _effective_tenant_proxy(tenant_id, proxy_url)
        return indigo_guard.run_guarded(
            lambda: _get_actor(
                account_role, tenant_id=eff_tenant, proxy_url=eff_proxy
            ).run(_do_keepalive, timeout=35.0),
            priority=RequestPriority.BACKGROUND,
            apply_pacing=False,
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
        tenant_id: str = "default_agency",
        proxy_url: str | None = None,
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

        def _do_search(context: Any, page: Any) -> list[FlightOffer]:
            token_ready: dict[str, Any] = {"ok": False, "data": None}

            def _track_token(response: Any) -> None:
                if "token/validate" in response.url.lower() and response.status == 200:
                    token_ready["ok"] = True
                    try:
                        payload = response.json()
                        if isinstance(payload, dict) and isinstance(payload.get("data"), dict):
                            token_ready["data"] = payload["data"]
                    except Exception:  # noqa: BLE001
                        token_ready["data"] = None

            page.on("response", _track_token)
            try:
                _open_flight_search_page(page)
                _ensure_cold_akamai_settle(context, page)
                for step in range(12):
                    if token_ready["ok"] or (
                        step >= 3 and _is_portal_authenticated(page, allow_agent_bal=False)
                    ):
                        page.wait_for_timeout(300)
                        break
                    page.wait_for_timeout(400)
                _dismiss_search_overlays(page)
                if settings.indigo_search_requires_login:
                    _ensure_search_account_signed_in(
                        page, session_data, token_info=token_ready.get("data")
                    )

                adapter = get_search_adapter(page.url or settings.indigo_search_url)
                portal_host = adapter.portal_host
                template = indigo_guard.get_search_template(portal_host)
                if template and not indigo_guard.is_diagnostic_capture_enabled():
                    api_payload = adapter.search_in_page(
                        page,
                        origin=req_orig,
                        destination=req_dest,
                        travel_date=travel_date,
                        corporate_code=corporate_code,
                        passenger_count=passenger_count,
                        template=template,
                        runtime_headers=_LIVE_RUNTIME_HEADERS.get(portal_host),
                    )
                    if api_payload is not None:
                        return _finalize_search_offers(
                            api_payload,
                            req_orig=req_orig,
                            req_dest=req_dest,
                            travel_date=travel_date,
                            cabin=cabin,
                            corporate_code=corporate_code,
                            flight_number=flight_number,
                            passenger_count=passenger_count,
                            promo_applied=bool(corporate_code),
                        )

                _select_widget_airport(page, ".search-widget-form-body__from", req_orig)
                _select_widget_airport(page, ".search-widget-form-body__to", req_dest)
                _dismiss_search_overlays(page)
                _select_widget_date(page, travel_date)
                if passenger_count != 1:
                    _select_passenger_count(page, passenger_count)
                promo_applied = _apply_promo_code(page, corporate_code) if corporate_code else False

                _dismiss_search_overlays(page)
                search_btn = _first_visible(
                    page, ["button:has-text('Search')", "button[type='submit']:has-text('Search')"]
                )
                if search_btn is None:
                    raise RuntimeError("Could not locate IndiGo flight Search button.")
                # access.goindigo.in leaves aria-disabled="true" after enabling the button; check DOM disabled & class.
                is_dom_disabled = bool(
                    search_btn.evaluate(
                        "el => !!el.disabled || (el.className || '').toLowerCase().includes('skyplus-button--disabled')"
                    )
                )
                if is_dom_disabled:
                    raise RuntimeError(
                        f"IndiGo Search button stayed disabled for {req_orig}->{req_dest} ({target_iso})."
                    )
                captured: dict[str, Any] = {}

                def _on_search_response(resp: Any) -> None:
                    u = resp.url.lower()
                    if resp.request.method == "OPTIONS":
                        return
                    if not any(
                        token in u for token in ("flight/search", "flightsearch", "availability")
                    ):
                        return
                    if resp.status in (403, 429):
                        captured["block_status"] = resp.status
                        return
                    if resp.status != 200:
                        captured["http_error"] = resp.status
                        return
                    ct = (resp.headers.get("content-type") or "").lower()
                    if ct and "json" not in ct:
                        return
                    try:
                        data = resp.json()
                    except Exception as exc:  # noqa: BLE001
                        logger.debug("Skipped non-JSON availability response (%s): %s", u, exc)
                        return
                    if isinstance(data, dict) and isinstance((data.get("data") or {}).get("trips"), list):
                        captured["json"] = data
                        try:
                            req_body: Any = resp.request.post_data
                            if isinstance(req_body, str):
                                try:
                                    req_body = json.loads(req_body)
                                except ValueError:
                                    pass
                            captured["req"] = {
                                "url": resp.request.url,
                                "method": resp.request.method,
                                "headers": dict(resp.request.headers or {}),
                                "body": req_body,
                            }
                        except Exception:  # noqa: BLE001
                            captured["req"] = None

                page.on("response", _on_search_response)
                try:
                    # access.goindigo.in keeps aria-disabled="true" after enabling the button visually.
                    _click_control(search_btn, force=True)
                    for _ in range(50):
                        if "block_status" in captured:
                            _assert_page_not_blocked(page, status_code=captured["block_status"])
                        if "json" in captured:
                            break
                        _assert_page_not_blocked(page)
                        page.wait_for_timeout(500)
                finally:
                    page.remove_listener("response", _on_search_response)

                if "block_status" in captured:
                    _assert_page_not_blocked(page, status_code=captured["block_status"])
                if "json" not in captured:
                    if "http_error" in captured:
                        raise RuntimeError(
                            "IndiGo fare-search request failed with HTTP "
                            f"{captured['http_error']}; no retry or alternate network route was attempted."
                        )
                    raise RuntimeError(
                        "IndiGo did not return a fare-search response within 25 seconds. "
                        "Confirm the public search widget loaded and try again later."
                    )

                _capture_search_template_from_page(
                    page,
                    portal_host=portal_host,
                    captured_req=captured.get("req"),
                    response_status=200,
                )
                search_payload = captured["json"]

                if _page_has_captcha(page):
                    _assert_page_not_blocked(page)
                    raise RuntimeError(
                        "IndiGo presented a CAPTCHA or human-verification challenge; search stopped."
                    )

                return _finalize_search_offers(
                    search_payload,
                    req_orig=req_orig,
                    req_dest=req_dest,
                    travel_date=travel_date,
                    cabin=cabin,
                    corporate_code=corporate_code,
                    flight_number=flight_number,
                    passenger_count=passenger_count,
                    promo_applied=promo_applied,
                )
            except CircuitOpenError:
                raise
            except Exception as exc:
                _assert_page_not_blocked(page)
                if _page_has_captcha(page):
                    raise RuntimeError(
                        "IndiGo presented a CAPTCHA or human-verification challenge; search stopped."
                    ) from exc
                from playwright.sync_api import Error as PlaywrightError

                try:
                    raise exc
                except PlaywrightError as pw_exc:
                    raise RuntimeError(f"IndiGo flight search failed: {pw_exc}") from pw_exc
            finally:
                page.remove_listener("response", _track_token)

        eff_tenant, eff_proxy = _effective_tenant_proxy(tenant_id, proxy_url)
        key = (
            eff_tenant,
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
            return future.result(timeout=80.0)

        try:
            result = indigo_guard.run_guarded(
                lambda: _get_actor(
                    "search_pricing", tenant_id=eff_tenant, proxy_url=eff_proxy
                ).run(_do_search, timeout=75.0),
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

    def fetch_pnrs(
        self,
        *,
        session_data: str | None = None,
        tenant_id: str = "default_agency",
        proxy_url: str | None = None,
    ) -> list[PnrRecord]:
        return self.fetch_pnr_report(
            session_data=session_data, tenant_id=tenant_id, proxy_url=proxy_url
        ).records

    def fetch_pnr_report(
        self,
        *,
        session_data: str | None = None,
        tenant_id: str = "default_agency",
        proxy_url: str | None = None,
    ) -> TransactionReportSummary:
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
            _goto_resilient(
                page,
                "https://6eagentportal.goindigo.in/redirect-to-agency",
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
                _click_control(tx_link)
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
                    _click_control(submit_btn)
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
            _goto_resilient(
                page,
                "https://access.goindigo.in/account/my-bookings.html",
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

        eff_tenant, eff_proxy = _effective_tenant_proxy(tenant_id, proxy_url)
        return indigo_guard.run_guarded(
            lambda: _get_actor(
                "main_pnr", tenant_id=eff_tenant, proxy_url=eff_proxy
            ).run(_do_fetch, timeout=90.0),
            apply_pacing=True,
        )

    def inspect_manage_booking(
        self,
        *,
        pnr: str,
        last_name: str,
        account_role: str = "main_pnr",
        tenant_id: str = "default_agency",
        proxy_url: str | None = None,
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

        eff_tenant, eff_proxy = _effective_tenant_proxy(tenant_id, proxy_url)
        return indigo_guard.run_guarded(
            lambda: _get_actor(
                account_role, tenant_id=eff_tenant, proxy_url=eff_proxy
            ).run(_do_manage, timeout=60.0),
            priority=RequestPriority.LIVE_USER,
            apply_pacing=True,
        )


CONNECTORS: dict[str, BaseAirlineConnector] = {
    "indigo": IndigoConnector(),
}
