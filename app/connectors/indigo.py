import csv
import io
import json
import logging
import queue
import re
import threading
import uuid
from collections.abc import Callable
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from typing import Any

from app.connectors.base import BaseAirlineConnector, FlightOffer, PnrRecord
from app.db import settings

logger = logging.getLogger("indigo")

OTP_PATTERN = re.compile(r"\b(\d{4,8})\b")
PROFILE_ROOT = Path(".playwright_profiles")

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


def _normalize_flight_no(raw: str | None) -> str:
    code = (raw or "").strip().upper().replace(" ", "")
    if not code:
        return ""
    if code.startswith("6E-"):
        return code
    if code.startswith("6E"):
        return f"6E-{code[2:]}"
    return f"6E-{code}"


def _map_cabin(product_class: str | None) -> str:
    pc = (product_class or "").strip().upper()
    if any(tok in pc for tok in ("B", "C", "J", "STRETCH")):
        return "Business"
    return "Economy"


def _extract_surname(full_name: str | None) -> str:
    tokens = (full_name or "").strip().split()
    return tokens[-1].upper() if tokens else ""


def parse_transaction_report_csv(
    csv_text: str, *, reference_date: date | None = None
) -> list[PnrRecord]:
    """Parse an IndiGo Transaction Report CSV into normalized upcoming PnrRecords."""
    today = reference_date or date.today()
    rows = list(csv.DictReader(io.StringIO(csv_text.lstrip("\ufeff"))))
    if not rows:
        return []

    cancelled_pnrs: set[str] = set()
    for row in rows:
        pnr = (row.get("RecordLocator") or "").strip().upper()
        if not pnr:
            continue
        pay_amt = _to_float(row.get("PaymentAmount"))
        cxl_fee = _to_float(row.get("CXL")) + _to_float(row.get("CNX"))
        status = (row.get("PaymentStatus") or "").strip().lower()
        if pay_amt < 0 or cxl_fee > 0 or (status and status not in ("approved", "settled", "paid")):
            cancelled_pnrs.add(pnr)

    records: list[PnrRecord] = []
    seen_keys: set[tuple[str, str, date]] = set()

    for row in rows:
        pnr = (row.get("RecordLocator") or "").strip().upper()
        if not pnr or pnr in cancelled_pnrs:
            continue
        status = (row.get("PaymentStatus") or "").strip().lower()
        if status and status not in ("approved", "settled", "paid"):
            continue

        total = _to_float(row.get("Total")) or _to_float(row.get("PaymentAmount"))
        if total <= 0:
            continue

        pax_count = max(1, int(_to_float(row.get("PaxCount")) or 1))
        addons = sum(_to_float(row.get(col)) for col in _ADDON_COLUMNS)
        airfare_total = (total - addons) if total > addons else total
        per_pax_fare = airfare_total / pax_count

        valid_legs: list[tuple[str, str, str, date]] = []
        for leg_col, flt_col, dt_col in _LEG_COLUMNS:
            route = (row.get(leg_col) or "").strip().upper()
            flt = _normalize_flight_no(row.get(flt_col))
            dep_date = _parse_indigo_dep_date(row.get(dt_col))
            if "-" in route and flt and dep_date is not None:
                orig, dest = [p.strip() for p in route.split("-", 1)]
                if len(orig) == 3 and len(dest) == 3:
                    valid_legs.append((orig, dest, flt, dep_date))

        if not valid_legs:
            continue

        fare_per_leg = round(per_pax_fare / len(valid_legs), 2)
        if fare_per_leg <= 0:
            continue

        surname = _extract_surname(row.get("Name1"))
        cabin = _map_cabin(row.get("ProductClass"))

        for orig, dest, flt, dep_date in valid_legs:
            if dep_date < today:
                continue
            key = (pnr, flt, dep_date)
            if key in seen_keys:
                continue
            seen_keys.add(key)
            records.append(
                PnrRecord(
                    pnr=pnr,
                    passenger_last_name=surname,
                    airline_code="6E",
                    origin=orig,
                    destination=dest,
                    travel_date=dep_date,
                    flight_number=flt,
                    cabin=cabin,
                    paid_fare=fare_per_leg,
                )
            )

    return records


class _PlaywrightRoleActor:
    """Thread-confined Playwright browser session for one IndiGo account role."""

    def __init__(self, role: str) -> None:
        self.role = role
        self._tasks: queue.Queue[
            tuple[Callable[[Any, Any], Any], queue.Queue[tuple[bool, Any]]]
        ] = queue.Queue()
        self._thread = threading.Thread(target=self._run_loop, name=f"indigo-pw-{role}", daemon=True)
        self._thread.start()

    def _run_loop(self) -> None:
        from playwright.sync_api import Error as PlaywrightError
        from playwright.sync_api import sync_playwright

        profile_dir = PROFILE_ROOT / self.role
        profile_dir.mkdir(parents=True, exist_ok=True)

        with sync_playwright() as pw:
            launch_kwargs: dict[str, Any] = {
                "user_data_dir": str(profile_dir.resolve()),
                "headless": settings.indigo_headless,
                "accept_downloads": True,
                "args": ["--disable-blink-features=AutomationControlled"],
            }
            if settings.indigo_browser_channel:
                launch_kwargs["channel"] = settings.indigo_browser_channel
            try:
                context = pw.chromium.launch_persistent_context(**launch_kwargs)
            except PlaywrightError:
                launch_kwargs.pop("channel", None)
                context = pw.chromium.launch_persistent_context(**launch_kwargs)

            page = context.pages[0] if context.pages else context.new_page()
            try:
                while True:
                    fn, reply_q = self._tasks.get()
                    try:
                        if page.is_closed():
                            page = context.new_page()
                        result = fn(context, page)
                        reply_q.put((True, result))
                    except Exception as exc:  # noqa: BLE001
                        reply_q.put((False, exc))
            finally:
                context.close()

    def run(self, fn: Callable[[Any, Any], Any], timeout: float = 45.0) -> Any:
        reply_q: queue.Queue[tuple[bool, Any]] = queue.Queue()
        self._tasks.put((fn, reply_q))
        ok, payload = reply_q.get(timeout=timeout)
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
        user_id_inputs = page.locator("input[name='userId']").count()
        if user_id_inputs > 0 and page.locator("input[name='userId']").first.is_visible():
            return False
        body = page.inner_text("body").lower()
        return "logout" in body or "sign out" in body or "agent bal" in body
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


def _export_storage_json(context: Any) -> str:
    return json.dumps(context.storage_state())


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
            page.goto(settings.indigo_portal_url, wait_until="domcontentloaded", timeout=30000)
            page.wait_for_timeout(3000)

            if _page_has_captcha(page):
                return (
                    "error",
                    None,
                    "IndiGo portal presented a CAPTCHA/bot check. Please verify manually in Chrome.",
                )

            if _is_portal_authenticated(page):
                return ("connected", _export_storage_json(context), None)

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

            uid_box.fill(login_id)
            pwd_box.fill(password)
            login_btn.click()

            otp_selectors = [
                "input[placeholder*='OTP' i]",
                "input[name*='otp' i]",
                "input[id*='otp' i]",
                "input[autocomplete='one-time-code']",
                "input[maxlength='1']",
            ]

            for _ in range(15):
                page.wait_for_timeout(800)
                if _page_has_captcha(page):
                    return (
                        "error",
                        None,
                        "IndiGo login triggered a CAPTCHA check. Automated bypass is disabled.",
                    )
                if _first_visible(page, otp_selectors) is not None:
                    return ("awaiting_otp", None, None)

                body_low = page.inner_text("body").lower()
                if any(k in body_low for k in ("enter otp", "one time password", "otp sent")):
                    return ("awaiting_otp", None, None)

                if any(
                    err in body_low
                    for err in (
                        "invalid user",
                        "invalid password",
                        "incorrect password",
                        "account locked",
                        "something went wrong",
                    )
                ):
                    return (
                        "error",
                        None,
                        "IndiGo rejected login credentials or returned a portal error.",
                    )

                if _is_portal_authenticated(page):
                    return ("connected", _export_storage_json(context), None)

            return ("awaiting_otp", None, None)

        return _get_actor(account_role).run(_do_start, timeout=50.0)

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
                return _export_storage_json(context)

            split_boxes = page.locator("input[maxlength='1']:visible")
            if split_boxes.count() >= len(otp_code) and len(otp_code) >= 4:
                for idx, ch in enumerate(otp_code):
                    split_boxes.nth(idx).fill(ch)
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
                otp_box.fill(otp_code)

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
                verify_btn.click()

            for _ in range(15):
                page.wait_for_timeout(800)
                if _is_portal_authenticated(page):
                    return _export_storage_json(context)
                body_low = page.inner_text("body").lower()
                if any(
                    bad in body_low
                    for bad in ("invalid otp", "incorrect otp", "expired otp", "otp expired")
                ):
                    raise RuntimeError("IndiGo reported invalid or expired OTP. Please try again.")

            raise RuntimeError(
                f"IndiGo login did not complete after OTP submission (current URL: {page.url})."
            )

        return _get_actor(account_role).run(_do_verify, timeout=45.0)

    def search_flights(
        self,
        *,
        origin: str,
        destination: str,
        travel_date: date,
        cabin: str,
        session_data: str | None = None,
    ) -> list[FlightOffer]:
        if settings.indigo_mode == "fixture":
            dep_1 = datetime.combine(travel_date, time(7, 30), tzinfo=UTC)
            dep_2 = datetime.combine(travel_date, time(16, 45), tzinfo=UTC)
            return [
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
                ),
            ]

        def _do_search(_context: Any, page: Any) -> list[FlightOffer]:
            page.goto(settings.indigo_portal_url, wait_until="domcontentloaded", timeout=30000)
            page.wait_for_timeout(3000)
            if not _is_portal_authenticated(page):
                raise RuntimeError(
                    "IndiGo Fare Search session is signed out. Reconnect on Suppliers page."
                )
            raise RuntimeError(
                f"Authenticated at {page.url}; live flight search DOM selectors require tuning "
                "against an active post-login search results page."
            )

        return _get_actor("search_pricing").run(_do_search, timeout=60.0)

    def fetch_pnrs(self, *, session_data: str | None = None) -> list[PnrRecord]:
        if settings.indigo_mode == "fixture":
            upcoming = date.today() + timedelta(days=14)
            return [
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
            ]

        def _do_fetch(_context: Any, page: Any) -> list[PnrRecord]:
            page.goto(settings.indigo_portal_url, wait_until="domcontentloaded", timeout=30000)
            page.wait_for_timeout(3000)
            if not _is_portal_authenticated(page):
                raise RuntimeError(
                    "IndiGo Booking session is signed out. Reconnect on Suppliers page."
                )

            agent_link = _first_visible(
                page, ["a:has-text('Agent Portal')", "button:has-text('Agent Portal')"]
            )
            if agent_link is not None:
                agent_link.click()
                page.wait_for_timeout(2500)

            tx_link = _first_visible(
                page,
                [
                    "a:has-text('Transaction Report')",
                    "button:has-text('Transaction Report')",
                    "text=Transaction Report",
                ],
            )
            if tx_link is None:
                raise RuntimeError(
                    f"Authenticated at {page.url}, but 'Transaction Report' link was not found yet."
                )

            tx_link.click()
            page.wait_for_timeout(2000)

            dl_btn = _first_visible(
                page,
                [
                    "button:has-text('Download')",
                    "button:has-text('Export')",
                    "a:has-text('CSV')",
                    "button:has-text('CSV')",
                ],
            )
            if dl_btn is None:
                raise RuntimeError(
                    f"Opened Transaction Report ({page.url}), "
                    "but download trigger selector needs adjustment."
                )

            with page.expect_download(timeout=30000) as dl_info:
                dl_btn.click()
            download = dl_info.value
            tmp_path = Path(download.path())
            return parse_transaction_report_csv(tmp_path.read_text(encoding="utf-8", errors="ignore"))

        return _get_actor("main_pnr").run(_do_fetch, timeout=60.0)


CONNECTORS: dict[str, BaseAirlineConnector] = {
    "indigo": IndigoConnector(),
}
