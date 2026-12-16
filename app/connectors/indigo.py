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
            chrome_args = ["--disable-blink-features=AutomationControlled"]
            if settings.indigo_background_window and not settings.indigo_headless:
                chrome_args.extend(["--window-position=-32000,-32000", "--window-size=1280,900"])
            launch_kwargs: dict[str, Any] = {
                "user_data_dir": str(profile_dir.resolve()),
                "headless": settings.indigo_headless,
                "accept_downloads": True,
                "args": chrome_args,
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
    """Open an IndiGo booking widget airport field, type the IATA code, and click the visible row."""
    field = page.locator(container_sel).first
    field.click()
    page.wait_for_timeout(350)

    inp = page.locator(f"{container_sel} input").first
    inp.fill("")
    inp.press_sequentially(airport_code, delay=45)

    tagged = False
    for _ in range(6):
        page.wait_for_timeout(450)
        tagged = page.evaluate(
            """({containerSel, code}) => {
                const pop = document.querySelector(`${containerSel} .bw-popover__content`);
                if (!pop) return false;
                pop.querySelectorAll('[data-pw-pick]').forEach(el => el.removeAttribute('data-pw-pick'));
                const codeRe = new RegExp(`\\\\b${code}\\\\b`, 'i');
                const candidates = Array.from(pop.querySelectorAll('div, li, span, button'))
                    .filter(el => {
                        if (!(el.offsetWidth > 0 && el.offsetHeight > 0)) return false;
                        if (
                            el.closest(
                                '.city-selection-header, .pop-over-header-mobile, .sr-only, .no-airport-found'
                            )
                        ) {
                            return false;
                        }
                        const txt = (el.innerText || '').trim();
                        if (!txt || txt.length >= 180 || /no airports found/i.test(txt)) {
                            return false;
                        }
                        return codeRe.test(txt);
                    });
                if (candidates.length === 0) return false;
                const exactBadge = candidates.find(
                    el => (el.innerText || '').trim().toUpperCase() === code
                );
                const chosen = exactBadge || candidates[candidates.length - 1];
                const row = chosen.closest('li, [role="option"], [class*="item"], button') || chosen;
                row.setAttribute('data-pw-pick', '1');
                return true;
            }""",
            {"containerSel": container_sel, "code": airport_code},
        )
        if tagged:
            break

    if tagged:
        pick_loc = page.locator(f"{container_sel} .bw-popover__content [data-pw-pick='1']").first
        pick_loc.click()
        page.wait_for_timeout(450)
        return

    raise RuntimeError(f"Could not select airport {airport_code} in IndiGo search widget.")


def _select_widget_date(page: Any, travel_date: date) -> None:
    """Open IndiGo departure date picker and select `travel_date` across retail or partner DOM."""
    target_iso = travel_date.isoformat()
    month_year = travel_date.strftime("%B %Y")
    day_num = str(travel_date.day)
    day_exact_re = re.compile(rf"^\s*{day_num}\s*$")

    page.locator(".search-widget-form-body__departure").first.click()
    page.wait_for_timeout(450)

    for _ in range(14):
        by_attr = page.locator(f"[data-date='{target_iso}']:visible")
        if by_attr.count() > 0:
            by_attr.first.click()
            page.wait_for_timeout(400)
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
                day_btn.first.click()
                page.wait_for_timeout(400)
                return

        next_btn = page.locator(
            ".search-widget-form-body__departure button.rdrNextButton, "
            "button[aria-label='Next Month']"
        )
        if next_btn.count() == 0:
            break
        next_btn.first.dispatch_event("click")
        page.wait_for_timeout(350)

    raise RuntimeError(
        f"Could not select IndiGo departure date {target_iso} in search widget."
    )


class PortalSessionExpiredError(RuntimeError):
    """Raised when an IndiGo Agent Portal browser session has signed out."""


def _parse_flight_search_json(
    payload: dict[str, Any],
    *,
    origin: str,
    destination: str,
    travel_date: date,
    cabin: str,
    corporate_code: str | None = None,
) -> list[FlightOffer]:
    """Normalize IndiGo `flight/search` JSON trips into FlightOffer records."""
    trips = ((payload.get("data") or {}).get("trips")) or []
    offers: list[FlightOffer] = []
    req_orig = origin.upper()
    req_dest = destination.upper()

    for trip in trips:
        for journey in trip.get("journeysAvailable") or []:
            if journey.get("isSold"):
                continue
            segments = journey.get("segments") or []
            if journey.get("stops", 0) != 0 or len(segments) != 1:
                continue

            designator = journey.get("designator") or {}
            orig = str(designator.get("origin") or req_orig).upper()
            dest = str(designator.get("destination") or req_dest).upper()
            if orig != req_orig or dest != req_dest:
                continue

            ident = (segments[0].get("identifier") or {})
            carrier = str(ident.get("carrierCode") or "6E").strip().upper()
            flight_num = _normalize_flight_no(f"{carrier}{ident.get('identifier') or ''}")
            if not flight_num:
                continue

            dep_raw = str(designator.get("departure") or "")
            arr_raw = str(designator.get("arrival") or "")
            try:
                dep_dt = datetime.fromisoformat(dep_raw).replace(tzinfo=UTC)
            except ValueError:
                dep_dt = datetime.combine(travel_date, time(0, 0), tzinfo=UTC)
            try:
                arr_dt = datetime.fromisoformat(arr_raw).replace(tzinfo=UTC)
            except ValueError:
                arr_dt = dep_dt + timedelta(hours=2)

            for fare in journey.get("passengerFares") or []:
                if not fare.get("isActive", True):
                    continue
                total_amt = float(fare.get("totalFareAmount") or 0)
                if total_amt <= 0:
                    continue
                pc = str(fare.get("productClass") or "").strip().upper()
                raw_fc = str(fare.get("FareClass") or cabin).strip()
                mapped_cabin = (
                    "Business"
                    if "business" in raw_fc.lower() or "stretch" in raw_fc.lower()
                    else "Economy"
                )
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
                        fare_family=_FARE_FAMILY_BY_PRODUCT.get(pc, pc or "Standard"),
                        fare_basis=pc or None,
                        corporate_code=special_code or corporate_code,
                        is_corporate=is_corp,
                        baggage="15 kg check-in / 7 kg cabin",
                        refundable=pc in ("R", "J", "BR", "BC"),
                        total_fare=round(total_amt, 2),
                        offer_ref=str(fare.get("fareAvailabilityKey") or uuid.uuid4().hex[:10])[:40],
                    )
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
            page.goto(settings.indigo_portal_url, wait_until="domcontentloaded", timeout=30000)
            page.wait_for_timeout(3000)

            if _page_has_captcha(page):
                return (
                    "error",
                    None,
                    "IndiGo portal presented a CAPTCHA/bot check. Please verify manually in Chrome.",
                )

            if _is_portal_authenticated(page):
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
                    return ("connected", _export_storage_json(context, page), None)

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
                return _export_storage_json(context, page)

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
                    page.wait_for_timeout(1200)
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

        return _get_actor(account_role).run(_do_verify, timeout=45.0)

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

        req_orig = origin.strip().upper()
        req_dest = destination.strip().upper()
        target_iso = travel_date.isoformat()

        def _do_search(_context: Any, page: Any) -> list[FlightOffer]:
            from playwright.sync_api import Error as PlaywrightError

            captured_payload: dict[str, Any] = {}

            def _on_response(resp: Any) -> None:
                u = resp.url.lower()
                if resp.status == 200 and any(
                    k in u for k in ("flight/search", "flightsearch", "availability")
                ):
                    try:
                        data = resp.json()
                        if isinstance(data, dict) and ((data.get("data") or {}).get("trips")):
                            captured_payload["json"] = data
                    except Exception as exc:  # noqa: BLE001
                        logger.debug("Skipped non-JSON flight search response: %s", exc)

            page.on("response", _on_response)
            try:
                page.goto(settings.indigo_portal_url, wait_until="domcontentloaded", timeout=30000)
                page.wait_for_selector(
                    ".search-widget-form-body__from, input[name='userId']", timeout=15000
                )
                page.wait_for_timeout(450)
                if not _is_portal_authenticated(page) and session_data:
                    _restore_session_storage(page, session_data)
                    page.reload(wait_until="domcontentloaded", timeout=30000)
                    page.wait_for_selector(
                        ".search-widget-form-body__from, input[name='userId']", timeout=15000
                    )
                    page.wait_for_timeout(450)

                if not _is_portal_authenticated(page):
                    raise PortalSessionExpiredError(
                        "IndiGo portal session expired or signed out. Re-authenticating."
                    )

                close_btn = _first_visible(
                    page,
                    [
                        "button.popup-modal-with-content__close-overlay-button",
                        "button[aria-label='Close panel']",
                        "button[aria-label='Close']",
                    ],
                )
                if close_btn is not None:
                    close_btn.click(force=True)
                    page.wait_for_timeout(350)

                _select_widget_airport(page, ".search-widget-form-body__from", req_orig)
                _select_widget_airport(page, ".search-widget-form-body__to", req_dest)
                _select_widget_date(page, travel_date)

                search_btn = _first_visible(
                    page, ["button:has-text('Search')", "button[type='submit']:has-text('Search')"]
                )
                if search_btn is None:
                    raise RuntimeError("Could not locate IndiGo flight Search button.")
                search_btn.click()

                for _ in range(25):
                    if "json" in captured_payload:
                        break
                    page.wait_for_timeout(700)

                if "json" not in captured_payload:
                    raise RuntimeError(
                        f"IndiGo flight search for {req_orig}->{req_dest} on {target_iso} "
                        "did not return availability data."
                    )

                return _parse_flight_search_json(
                    captured_payload["json"],
                    origin=req_orig,
                    destination=req_dest,
                    travel_date=travel_date,
                    cabin=cabin,
                    corporate_code=corporate_code,
                )
            except PlaywrightError as exc:
                raise RuntimeError(f"IndiGo portal search interaction failed: {exc}") from exc
            finally:
                page.remove_listener("response", _on_response)

        return _get_actor(account_role).run(_do_search, timeout=75.0)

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
            from playwright.sync_api import Error as PlaywrightError

            # 1) Primary fallback path: Agent Portal -> My Report (/transaction-report CSV)
            page.goto(
                "https://6eagentportal.goindigo.in/redirect-to-agency",
                wait_until="domcontentloaded",
                timeout=30000,
            )
            page.wait_for_timeout(4500)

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
                    try:
                        with page.expect_download(timeout=25000) as dl_info:
                            dl_btn.click()
                        tmp_path = Path(dl_info.value.path())
                        parsed = parse_transaction_report_csv(
                            tmp_path.read_text(encoding="utf-8", errors="ignore")
                        )
                        if parsed:
                            return parsed
                    except PlaywrightError as exc:
                        logger.debug("Agent Portal report download attempt skipped: %s", exc)

            # 2) Secondary fallback path: My Bookings REPORT export & Confirmed table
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

            confirmed_tab = _first_visible(page, ["button:has-text('Confirmed')", "text=Confirmed"])
            if confirmed_tab is not None:
                confirmed_tab.click()
                page.wait_for_timeout(2000)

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
                try:
                    with page.expect_download(timeout=15000) as dl_info:
                        report_btn.click()
                    dl_path = Path(dl_info.value.path())
                    parsed = parse_transaction_report_csv(
                        dl_path.read_text(encoding="utf-8", errors="ignore")
                    )
                    if parsed:
                        return parsed
                except PlaywrightError as exc:
                    logger.debug("My Bookings REPORT download attempt skipped: %s", exc)

            # Wait briefly for skeleton table cells to populate before reading rows
            for _ in range(5):
                table_rows = page.locator("table tbody tr").evaluate_all(
                    """rows => rows.map(r => Array.from(r.querySelectorAll('td')).map(td => td.innerText.trim()))"""
                )
                if any(cols and cols[0] for cols in table_rows):
                    break
                if "no result found" in page.inner_text("body").lower():
                    return []
                page.wait_for_timeout(1200)

            records: list[PnrRecord] = []
            for cols in table_rows:
                if len(cols) < 13 or not cols[0]:
                    continue
                pnr_val = cols[0].strip().upper()
                status_val = cols[1].strip().lower()
                pax_name = cols[3].strip()
                dep_date = _parse_indigo_dep_date(cols[6])
                orig = cols[9].strip().upper()[:3]
                dest = cols[10].strip().upper()[:3]
                flt = _normalize_flight_no(cols[12])
                if (
                    len(pnr_val) >= 5
                    and "cancel" not in status_val
                    and dep_date is not None
                    and dep_date >= date.today()
                    and len(orig) == 3
                    and len(dest) == 3
                    and flt
                ):
                    records.append(
                        PnrRecord(
                            pnr=pnr_val,
                            passenger_last_name=_extract_surname(pax_name),
                            airline_code="6E",
                            origin=orig,
                            destination=dest,
                            travel_date=dep_date,
                            flight_number=flt,
                            cabin="Economy",
                            paid_fare=1.0,
                            source_channel="portal_fallback",
                        )
                    )
            if records:
                return records

            raise RuntimeError(
                f"Authenticated on IndiGo ({page.url}), but neither the Transaction Report CSV "
                "nor populated My Bookings rows could be extracted automatically yet."
            )

        return _get_actor("main_pnr").run(_do_fetch, timeout=75.0)


CONNECTORS: dict[str, BaseAirlineConnector] = {
    "indigo": IndigoConnector(),
}
