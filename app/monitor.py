import json
import logging
import random
import threading
import time as py_time
import uuid
from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

import httpx
from sqlalchemy import desc, or_, select
from sqlalchemy.orm import Session

import app.db as db_module
from app.connectors.base import FlightOffer, PnrRecord
from app.connectors.indigo import (
    CONNECTORS,
    IndigoConnector,
    PortalSessionExpiredError,
    TransactionReportSummary,
    actor_context,
)
from app.connectors.indigo_guard import (
    CircuitOpenError,
    RequestPriority,
    acquire_auth_lock,
    get_supplier_guard,
    indigo_guard,
    normalize_supplier_code,
)
from app.connectors.indigo_ndc import ndc_connector
from app.db import (
    AgencyTenant,
    AlertLog,
    Booking,
    FareHistory,
    JobRun,
    NdcConnection,
    OtpInbox,
    PnrWatch,
    PriceWatch,
    PriceWatchCheckEvent,
    PriceWatchSnapshot,
    VendorConnection,
    decrypt_secret,
    encrypt_secret,
    ensure_default_tenant,
    settings,
    utc_now,
)
from app.imap_otp import fetch_recent_indigo_otp
from app.notifier import send_price_drop_notification

logger = logging.getLogger("monitor")

IST_TZ = ZoneInfo("Asia/Kolkata")
IST_MONITOR_HOURS = (6, 14, 22)


class PortalOtpRequiredError(RuntimeError):
    """Raised when an Agent Portal login triggered an OTP that requires manual entry."""

    def __init__(
        self,
        *,
        account_role: str,
        otp_email_id: str,
        login_id: str,
        message: str,
        challenge_id: str | None = None,
        expires_at: datetime | None = None,
    ) -> None:
        super().__init__(message)
        self.account_role = account_role
        self.otp_email_id = otp_email_id
        self.login_id = login_id
        self.challenge_id = challenge_id
        self.expires_at = expires_at


CLOSED_WATCH_STATUSES = ("cancelled", "changed", "flown")


def is_portal_connection_usable(conn: VendorConnection | None) -> bool:
    """Return True if portal connection is active or previously verified and re-authenticable."""
    if conn is None:
        return False
    return (
        conn.status == "connected"
        or conn.encrypted_imap_app_password is not None
        or (conn.encrypted_session_data is not None and conn.status == "awaiting_otp")
    )


def next_ist_check_slot(now: datetime | None = None) -> datetime:
    """Return the next 06:00, 14:00, or 22:00 Asia/Kolkata check slot as UTC datetime."""
    base_utc = now or utc_now()
    if base_utc.tzinfo is None:
        base_utc = base_utc.replace(tzinfo=UTC)
    now_ist = base_utc.astimezone(IST_TZ)
    for hour in IST_MONITOR_HOURS:
        candidate = now_ist.replace(hour=hour, minute=0, second=0, microsecond=0)
        if candidate > now_ist:
            return candidate.astimezone(UTC)
    next_day = (now_ist + timedelta(days=1)).replace(
        hour=IST_MONITOR_HOURS[0], minute=0, second=0, microsecond=0
    )
    return next_day.astimezone(UTC)


def to_minor_units(amount_major: float) -> int:
    """Convert major currency units (e.g. INR/USD) into integer minor units (paise/cents)."""
    return round(float(amount_major) * 100)


def from_minor_units(amount_minor: int | None) -> float | None:
    """Convert integer minor units back to major decimal currency units."""
    if amount_minor is None:
        return None
    return round(amount_minor / 100.0, 2)


def compute_adaptive_next_check_at(
    depart_at: datetime,
    now: datetime | None = None,
    *,
    apply_jitter: bool = True,
) -> datetime:
    """Schedule checks every 4-6h within 7d of departure, else every 12-24h, with jitter."""
    ref_now = now or utc_now()
    if ref_now.tzinfo is None:
        ref_now = ref_now.replace(tzinfo=UTC)
    dep = depart_at if depart_at.tzinfo is not None else depart_at.replace(tzinfo=UTC)
    horizon = dep - ref_now

    if horizon <= timedelta(days=7):
        base_minutes = random.randint(240, 360) if apply_jitter else 300
        jitter_minutes = random.randint(-15, 25) if apply_jitter else 0
    else:
        base_minutes = random.randint(720, 1440) if apply_jitter else 1080
        jitter_minutes = random.randint(-30, 45) if apply_jitter else 0

    total_minutes = max(15, base_minutes + jitter_minutes)
    return ref_now + timedelta(minutes=total_minutes)


def deduplicate_price_watch_rows(watches: list[PriceWatch]) -> list[PriceWatch]:
    """Keep the freshest record for each tenant-scoped PNR flight leg."""
    canonical: dict[tuple[str, str, str, str, str, date], PriceWatch] = {}

    def timestamp(value: datetime | None) -> float:
        if value is None:
            return float("-inf")
        if value.tzinfo is None:
            value = value.replace(tzinfo=UTC)
        return value.timestamp()

    for watch in watches:
        key = (
            watch.tenant_id,
            watch.pnr.strip().upper(),
            watch.flight_number.strip().upper(),
            watch.origin.strip().upper(),
            watch.destination.strip().upper(),
            watch.depart_at.date(),
        )
        current = canonical.get(key)
        if current is None or (
            timestamp(watch.last_checked_at),
            timestamp(watch.created_at),
            watch.id,
        ) > (
            timestamp(current.last_checked_at),
            timestamp(current.created_at),
            current.id,
        ):
            canonical[key] = watch

    return list(canonical.values())


def ensure_price_watch_for_pnr_record(
    db: Session,
    *,
    tenant: AgencyTenant,
    pnr: str,
    passenger_last_name: str,
    supplier_code: str,
    origin: str,
    destination: str,
    travel_date: date,
    flight_number: str,
    cabin: str,
    paid_fare: float,
    corporate_code: str | None = None,
    is_corporate: bool = False,
    pax_count: int = 1,
    booking_ref: str | None = None,
    service_type: str = "flight",
    currency: str = "INR",
    product_class: str | None = None,
    fare_is_estimated: bool = False,
) -> PriceWatch:
    """Create canonical Booking + PriceWatch records idempotently when a PNR watch is enrolled."""
    norm_pnr = pnr.strip().upper()
    norm_flt = flight_number.strip().upper()
    norm_supplier = normalize_supplier_code(supplier_code)
    depart_dt = datetime.combine(travel_date, time(9, 0), tzinfo=UTC)
    arrive_dt = depart_dt + timedelta(hours=2)

    existing_rows = db.scalars(
        select(PriceWatch).where(
            PriceWatch.tenant_id == tenant.id,
            PriceWatch.pnr == norm_pnr,
            PriceWatch.flight_number == norm_flt,
            PriceWatch.origin == origin.upper(),
            PriceWatch.destination == destination.upper(),
        )
        .order_by(desc(PriceWatch.last_checked_at), desc(PriceWatch.created_at))
    ).all()
    existing = next(
        (watch for watch in existing_rows if watch.depart_at.date() == travel_date),
        None,
    )
    if existing is not None:
        existing.pax_count = pax_count
        existing.product_class = product_class or existing.product_class
        existing.booked_fare_estimated = fare_is_estimated
        # Keep the watch in step with the latest report (add-ons, pax changes, corporate code).
        existing.booked_amount = to_minor_units(paid_fare)
        if corporate_code:
            existing.corporate_code = corporate_code.strip().upper()
            existing.is_corporate = True
        elif is_corporate:
            existing.is_corporate = True
        if existing.status in CLOSED_WATCH_STATUSES:
            existing.status = "active"
            existing.next_check_at = utc_now()
        return existing

    booked_minor = to_minor_units(paid_fare)
    ref = (booking_ref or f"BK-{norm_pnr}").strip().upper()

    booking = db.scalar(
        select(Booking).where(
            Booking.tenant_id == tenant.id,
            Booking.booking_ref == ref,
            Booking.pnr == norm_pnr,
            Booking.flight_number == norm_flt,
            Booking.origin == origin.upper(),
            Booking.destination == destination.upper(),
            Booking.depart_at == depart_dt,
        )
    )
    if booking is None:
        booking = Booking(
            tenant_id=tenant.id,
            booking_ref=ref,
            service_type=service_type,
            supplier_code=norm_supplier,
            pnr=norm_pnr,
            passenger_last_name=passenger_last_name.strip().upper(),
            flight_number=norm_flt,
            origin=origin.upper(),
            destination=destination.upper(),
            depart_at=depart_dt,
            arrive_at=arrive_dt,
            cabin_class=cabin,
            corporate_code=corporate_code.strip().upper() if corporate_code else None,
            is_corporate=is_corporate or bool(corporate_code),
            pax_count=pax_count,
            booked_amount=booked_minor,
            currency=currency.upper(),
        )
        db.add(booking)
        db.flush()

    pw = PriceWatch(
        tenant_id=tenant.id,
        booking_id=booking.id,
        booking_ref=booking.booking_ref,
        service_type=booking.service_type,
        supplier_code=booking.supplier_code,
        pnr=booking.pnr,
        passenger_last_name=booking.passenger_last_name,
        flight_number=booking.flight_number,
        origin=booking.origin,
        destination=booking.destination,
        depart_at=booking.depart_at,
        arrive_at=booking.arrive_at,
        cabin_class=booking.cabin_class,
        corporate_code=booking.corporate_code,
        is_corporate=booking.is_corporate,
        pax_count=pax_count,
        product_class=product_class,
        booked_fare_estimated=fare_is_estimated,
        booked_amount=booked_minor,
        currency=booking.currency,
        status="active",
        next_check_at=utc_now(),
    )
    db.add(pw)
    db.flush()
    return pw


def upsert_pnr_records(db: Session, records: list[PnrRecord]) -> tuple[int, int]:
    """Insert new upcoming PNR watches and linked SaaS PriceWatches without duplicates."""
    tenant = ensure_default_tenant(db)
    added = 0
    for record in records:
        exists = db.scalar(
            select(PnrWatch).where(
                PnrWatch.pnr == record.pnr,
                PnrWatch.flight_number == record.flight_number,
                PnrWatch.travel_date == record.travel_date,
            )
        )
        if exists is not None:
            exists.paid_fare = record.paid_fare
            exists.pax_count = record.pax_count
            if record.corporate_code:
                exists.corporate_code = record.corporate_code
                exists.is_corporate = True
            if record.fare_family:
                exists.fare_family = record.fare_family
            if exists.status in CLOSED_WATCH_STATUSES:
                exists.status = "active"
        if exists is None:
            db.add(
                PnrWatch(
                    pnr=record.pnr,
                    passenger_last_name=record.passenger_last_name,
                    vendor_code="indigo",
                    source_channel=record.source_channel,
                    ndc_order_id=record.ndc_order_id,
                    airline_code=record.airline_code,
                    origin=record.origin,
                    destination=record.destination,
                    travel_date=record.travel_date,
                    flight_number=record.flight_number,
                    cabin=record.cabin,
                    fare_family=record.fare_family,
                    fare_basis=record.fare_basis,
                    corporate_code=record.corporate_code,
                    is_corporate=record.is_corporate,
                    pax_count=record.pax_count,
                    paid_fare=record.paid_fare,
                    estimated_reissue_fee=settings.indigo_estimated_rebook_cost_per_pax,
                    interval_minutes=480,
                )
            )
            added += 1
        ensure_price_watch_for_pnr_record(
            db,
            tenant=tenant,
            pnr=record.pnr,
            passenger_last_name=record.passenger_last_name,
            supplier_code="indigo_6e",
            origin=record.origin,
            destination=record.destination,
            travel_date=record.travel_date,
            flight_number=record.flight_number,
            cabin=record.cabin,
            paid_fare=record.paid_fare,
            corporate_code=record.corporate_code,
            is_corporate=record.is_corporate,
            pax_count=record.pax_count,
            product_class=record.fare_family,
            fare_is_estimated=record.fare_is_estimated,
        )
    db.commit()
    return len(records), added


def _build_ndc_session_payload(ndc_conn: NdcConnection, token: str) -> str:
    api_key = decrypt_secret(ndc_conn.encrypted_api_key) if ndc_conn.encrypted_api_key else None
    return json.dumps(
        {
            "access_token": token,
            "api_key": api_key,
            "base_url": ndc_conn.base_url or settings.ndc_base_url,
            "agency_code": ndc_conn.agency_code,
            "environment": ndc_conn.environment,
        }
    )


def sync_ndc_orders_for_conn(db: Session, ndc_conn: NdcConnection) -> tuple[int, int]:
    """Fetch accessible active PNRs via IndiGo NDC API with automatic token renewal."""
    token = ndc_connector.ensure_valid_token(ndc_conn)
    session_data = _build_ndc_session_payload(ndc_conn, token)
    records = ndc_connector.fetch_pnrs(session_data=session_data)
    fetched, added = upsert_pnr_records(db, records)
    ndc_conn.last_synced_at = utc_now()
    ndc_conn.last_error = None
    db.commit()
    return fetched, added


def wait_and_capture_otp(
    db: Session,
    conn: VendorConnection,
    *,
    started_at: datetime,
    max_wait_seconds: int = 75,
) -> str | None:
    """Capture a fresh OTP from OtpInbox webhooks or configured Gmail IMAP App Password."""
    cutoff = started_at - timedelta(seconds=90)
    imap_secret = (
        decrypt_secret(conn.encrypted_imap_app_password)
        if conn.encrypted_imap_app_password
        else None
    )
    use_imap_polling = bool(imap_secret and settings.indigo_mode != "fixture")
    attempts = max(1, max_wait_seconds // 4) if use_imap_polling else 1

    for attempt in range(attempts):
        now = utc_now()
        otp_row = db.scalar(
            select(OtpInbox)
            .where(
                OtpInbox.email_id == conn.otp_email_id.lower(),
                OtpInbox.is_used.is_(False),
                OtpInbox.expires_at >= now,
                OtpInbox.received_at >= cutoff,
            )
            .order_by(desc(OtpInbox.received_at))
        )
        if otp_row is not None:
            otp_row.is_used = True
            db.flush()
            return otp_row.otp_code

        if use_imap_polling and imap_secret:
            imap_code = fetch_recent_indigo_otp(
                conn.otp_email_id, imap_secret, since_utc=started_at
            )
            if imap_code:
                return imap_code

        if attempt + 1 < attempts:
            py_time.sleep(4)

    return None


def _proxy_for_conn(conn: VendorConnection) -> str | None:
    if not conn.encrypted_proxy_url:
        return None
    try:
        return decrypt_secret(conn.encrypted_proxy_url)
    except Exception:  # noqa: BLE001
        return None


def auto_relogin_portal_connection(db: Session, conn: VendorConnection) -> str:
    """Re-authenticate an expired IndiGo portal session under a single-flight lock."""
    connector = CONNECTORS["indigo"]
    assert isinstance(connector, IndigoConnector)
    password = decrypt_secret(conn.encrypted_password)
    proxy_url = _proxy_for_conn(conn)
    pre_lock_session = conn.encrypted_session_data
    pre_lock_verified_at = conn.last_verified_at

    with acquire_auth_lock(conn.tenant_id, conn.account_role):
        db.refresh(conn)
        now = utc_now()
        if (
            conn.status == "connected"
            and conn.encrypted_session_data
            and (
                conn.encrypted_session_data != pre_lock_session
                or (
                    conn.last_verified_at is not None
                    and conn.last_verified_at != pre_lock_verified_at
                )
            )
        ):
            return decrypt_secret(conn.encrypted_session_data)

        if (
            conn.status == "awaiting_otp"
            and conn.otp_challenge_id
            and conn.otp_challenge_expires_at is not None
        ):
            exp = conn.otp_challenge_expires_at
            if exp.tzinfo is None:
                exp = exp.replace(tzinfo=UTC)
            if exp > now:
                msg = (
                    f"IndiGo session expired. OTP already sent to {conn.otp_email_id} "
                    "— enter OTP to continue."
                )
                raise PortalOtpRequiredError(
                    account_role=conn.account_role,
                    otp_email_id=conn.otp_email_id,
                    login_id=conn.login_id,
                    message=msg,
                    challenge_id=conn.otp_challenge_id,
                    expires_at=exp,
                )

        started_at = utc_now()
        with actor_context(tenant_id=conn.tenant_id, proxy_url=proxy_url):
            login_status, session_json, err_msg = connector.start_login(
                account_role=conn.account_role,
                login_id=conn.login_id,
                password=password,
            )
            if login_status == "connected" and session_json:
                conn.encrypted_session_data = encrypt_secret(session_json)
                conn.status = "connected"
                conn.otp_challenge_id = None
                conn.otp_challenge_expires_at = None
                conn.last_error = None
                conn.last_verified_at = utc_now()
                db.commit()
                return session_json

            if login_status == "error":
                msg = err_msg or "IndiGo automatic login failed."
                conn.status = "error"
                conn.otp_challenge_id = None
                conn.otp_challenge_expires_at = None
                conn.last_error = msg
                db.commit()
                raise RuntimeError(msg)

            otp_code = indigo_guard.otp_provider.auto_capture_otp(
                account_role=conn.account_role,
                login_id=conn.login_id,
                email_id=conn.otp_email_id,
            ) or wait_and_capture_otp(db, conn, started_at=started_at, max_wait_seconds=75)
            if not otp_code:
                challenge_id = uuid.uuid4().hex[:16]
                expires_at = utc_now() + timedelta(seconds=180)
                conn.status = "awaiting_otp"
                conn.otp_challenge_id = challenge_id
                conn.otp_challenge_expires_at = expires_at
                msg = (
                    f"IndiGo session expired. OTP sent to {conn.otp_email_id} "
                    "— enter OTP to continue."
                )
                conn.last_error = msg
                db.commit()
                raise PortalOtpRequiredError(
                    account_role=conn.account_role,
                    otp_email_id=conn.otp_email_id,
                    login_id=conn.login_id,
                    message=msg,
                    challenge_id=challenge_id,
                    expires_at=expires_at,
                )

            fresh_session = connector.verify_login_with_otp(
                login_id=conn.login_id,
                password=password,
                otp_code=otp_code,
                account_role=conn.account_role,
            )
        conn.encrypted_session_data = encrypt_secret(fresh_session)
        conn.status = "connected"
        conn.otp_challenge_id = None
        conn.otp_challenge_expires_at = None
        conn.last_error = None
        conn.last_verified_at = utc_now()
        db.commit()
        return fresh_session


def retire_closed_pnr_watches(
    db: Session, summary: TransactionReportSummary, *, today: date | None = None
) -> dict[str, int]:
    """Stop watching legs that the main-account report shows as cancelled, changed or flown.

    PNRs that are absent from the report are left alone: they may simply be older than the
    report's date window.
    """
    ref_today = today or datetime.now(IST_TZ).date()
    current_legs = {
        (r.pnr, r.flight_number.upper(), r.origin, r.destination, r.travel_date)
        for r in summary.records
    }
    counts = {"cancelled": 0, "changed": 0, "flown": 0}

    def _closing_status(pnr: str, flight: str, origin: str, dest: str, travel: date) -> str | None:
        if pnr in summary.cancelled_pnrs:
            return "cancelled"
        if travel < ref_today or pnr in summary.flown_pnrs:
            return "flown"
        if pnr in summary.active_pnrs and (pnr, flight.upper(), origin, dest, travel) not in current_legs:
            return "changed"
        return None

    for legacy in db.scalars(
        select(PnrWatch).where(PnrWatch.status.not_in(CLOSED_WATCH_STATUSES))
    ).all():
        new_status = _closing_status(
            legacy.pnr, legacy.flight_number, legacy.origin, legacy.destination, legacy.travel_date
        )
        if new_status:
            legacy.status = new_status

    for watch in db.scalars(
        select(PriceWatch).where(PriceWatch.status.not_in(CLOSED_WATCH_STATUSES))
    ).all():
        new_status = _closing_status(
            watch.pnr, watch.flight_number, watch.origin, watch.destination, watch.depart_at.date()
        )
        if new_status:
            watch.status = new_status
            counts[new_status] += 1

    db.commit()
    return counts


def apply_transaction_report(db: Session, summary: TransactionReportSummary) -> dict:
    """Enrol active legs from a Transaction Report and retire closed ones."""
    fetched, added = upsert_pnr_records(db, summary.records)
    retired = retire_closed_pnr_watches(db, summary)
    result: dict = {
        "fetched": fetched,
        "newly_enrolled": added,
        "retired": retired,
        **summary.as_counts(),
        "warnings": [],
    }
    if summary.date_range_applied is False:
        result["warnings"].append(
            "The report date range could not be set automatically, so IndiGo's default range "
            "was used. Bookings made before that range are missing: download a wider "
            "Transaction Report from Agent Portal -> My Report and import it."
        )
    if summary.unknown_fare_pnrs:
        result["warnings"].append(
            f"{len(summary.unknown_fare_pnrs)} PNR(s) were booked before the report's date range, "
            "so their paid fare is unknown and they are not watched. Use a wider report range."
        )
    return result


def sync_portal_report_for_conn(db: Session, main_conn: VendorConnection) -> dict:
    """Fetch the main account's Transaction Report (with auto-relogin) and apply it."""
    connector = CONNECTORS["indigo"]
    proxy_url = _proxy_for_conn(main_conn)
    session_data = (
        decrypt_secret(main_conn.encrypted_session_data)
        if main_conn.encrypted_session_data
        else None
    )
    with actor_context(tenant_id=main_conn.tenant_id, proxy_url=proxy_url):
        try:
            if main_conn.status != "connected":
                session_data = auto_relogin_portal_connection(db, main_conn)
            summary = connector.fetch_pnr_report(session_data=session_data)
        except PortalSessionExpiredError:
            session_data = auto_relogin_portal_connection(db, main_conn)
            summary = connector.fetch_pnr_report(session_data=session_data)
    return apply_transaction_report(db, summary)


def run_session_keepalive_pass(db: Session, *, force: bool = False) -> list[dict]:
    """Ping idle connected IndiGo portal sessions to prevent silent 15-30 min expiry."""
    if indigo_guard.circuit_breaker.is_open():
        return []
    connector = CONNECTORS["indigo"]
    assert isinstance(connector, IndigoConnector)
    now = utc_now()
    interval = max(120, int(settings.indigo_keepalive_interval_seconds))
    conns = db.scalars(
        select(VendorConnection).where(
            VendorConnection.vendor_code == "indigo",
            VendorConnection.status == "connected",
        )
    ).all()
    outcomes: list[dict] = []
    for conn in conns:
        last_ping = conn.last_keepalive_at or conn.last_verified_at
        if not force and last_ping is not None:
            ref = last_ping if last_ping.tzinfo is not None else last_ping.replace(tzinfo=UTC)
            if (now - ref).total_seconds() < interval:
                continue
        try:
            alive, fresh_session = connector.session_keepalive(
                account_role=conn.account_role,
                tenant_id=conn.tenant_id,
                proxy_url=_proxy_for_conn(conn),
            )
            conn.last_keepalive_at = now
            if alive:
                if fresh_session:
                    conn.encrypted_session_data = encrypt_secret(fresh_session)
                outcomes.append({"role": conn.account_role, "status": "alive"})
            else:
                conn.status = "awaiting_otp"
                conn.last_error = "IndiGo portal session expired during keepalive; re-verify OTP."
                outcomes.append({"role": conn.account_role, "status": "expired"})
        except CircuitOpenError as exc:
            outcomes.append({"role": conn.account_role, "status": "cooldown", "detail": str(exc)})
            break
        except (RuntimeError, ValueError) as exc:
            outcomes.append({"role": conn.account_role, "status": "error", "detail": str(exc)})
    db.commit()
    return outcomes


def sync_portal_pnrs_for_conn(db: Session, main_conn: VendorConnection) -> tuple[int, int]:
    """Backward-compatible wrapper returning (legs fetched, newly enrolled)."""
    result = sync_portal_report_for_conn(db, main_conn)
    return result["fetched"], result["newly_enrolled"]


def is_offer_comparable(watch: PnrWatch, offer: FlightOffer) -> bool:
    """Filter strictly for comparable flight, cabin, and corporate fare eligibility."""
    if offer.comparison_status != "comparable":
        return False
    if offer.flight_number.upper() != watch.flight_number.upper():
        return False
    if offer.cabin.lower() != watch.cabin.lower():
        return False
    if (
        watch.fare_family
        and len(watch.fare_family) <= 3
        and (not offer.product_class or offer.product_class.upper() != watch.fare_family.upper())
    ):
        return False
    if watch.is_corporate:
        if not offer.is_corporate:
            return False
        if (
            watch.corporate_code
            and offer.corporate_code
            and watch.corporate_code.upper() != offer.corporate_code.upper()
        ):
            return False
    elif offer.is_corporate:
        return False
    return True


def evaluate_watch_against_offers(
    db: Session, watch: PnrWatch, offers: list[FlightOffer], now: datetime
) -> dict:
    """Compare a monitored PNR against live offers, log history, and trigger deduped alert."""
    matching = [offer for offer in offers if is_offer_comparable(watch, offer)]
    matching.sort(key=lambda offer: offer.total_fare)
    best = matching[0] if matching else None

    watch.last_checked_at = now
    watch.next_check_at = next_ist_check_slot(now)
    watch.last_error = None

    if best is None:
        db.commit()
        return {"watch_id": watch.id, "pnr": watch.pnr, "status": "no_matching_offer"}

    watch.last_observed_fare = best.total_fare
    # Per-passenger fares; net of the estimated cancel-and-rebook cost, for all passengers.
    price_diff = round(
        (watch.paid_fare - best.total_fare - (watch.estimated_reissue_fee or 0.0))
        * max(1, watch.pax_count or 1),
        2,
    )

    db.add(
        FareHistory(
            pnr_watch_id=watch.id,
            observed_fare=best.total_fare,
            fare_family=best.fare_family,
            fare_basis=best.fare_basis,
            is_corporate=best.is_corporate,
            price_difference=price_diff,
            checked_at=now,
        )
    )

    already_notified_lower = (
        watch.last_notified_fare is not None and best.total_fare >= watch.last_notified_fare
    )
    alert_sent = False

    if price_diff >= watch.min_savings_alert and not already_notified_lower:
        checked_label = now.astimezone(IST_TZ).strftime("%d %b %Y %H:%M IST")
        channel = send_price_drop_notification(
            pnr=watch.pnr,
            route=f"{watch.origin}-{watch.destination}",
            flight_number=watch.flight_number,
            old_fare=watch.paid_fare,
            new_fare=best.total_fare,
            net_savings=price_diff,
            passenger_last_name=watch.passenger_last_name,
            travel_date=str(watch.travel_date),
            checked_at=checked_label,
            notify_target=watch.notify_target,
        )
        db.add(
            AlertLog(
                pnr_watch_id=watch.id,
                pnr=watch.pnr,
                route=f"{watch.origin}-{watch.destination}",
                flight_number=watch.flight_number,
                vendor_code=best.vendor_code or watch.vendor_code,
                is_corporate=watch.is_corporate,
                corporate_code=watch.corporate_code,
                old_fare=watch.paid_fare,
                new_fare=best.total_fare,
                net_savings=price_diff,
                channel=channel,
                checked_at=now,
                sent_at=now,
            )
        )
        watch.last_notified_fare = best.total_fare
        alert_sent = True

    db.commit()
    return {
        "watch_id": watch.id,
        "pnr": watch.pnr,
        "observed_fare": best.total_fare,
        "price_difference": price_diff,
        "net_savings": price_diff,
        "alert_sent": alert_sent,
    }


def fetch_live_offers_for_bucket(
    db: Session,
    *,
    origin: str,
    destination: str,
    travel_date: date,
    cabin: str,
    corporate_code: str | None = None,
    flight_number: str | None = None,
    passenger_count: int = 1,
) -> list[FlightOffer]:
    """Prefer configured NDC for single-passenger lookups; otherwise search the public site."""
    if settings.ndc_monitoring_enabled and passenger_count == 1:
        ndc_conn = db.scalar(
            select(NdcConnection)
            .where(NdcConnection.provider == "indigo_ndc", NdcConnection.status == "connected")
            .order_by(desc(NdcConnection.updated_at))
        )
        if ndc_conn is not None:
            token = ndc_connector.ensure_valid_token(ndc_conn)
            session_data = _build_ndc_session_payload(ndc_conn, token)
            db.commit()
            offers = ndc_connector.search_flights(
                origin=origin,
                destination=destination,
                travel_date=travel_date,
                cabin=cabin,
                session_data=session_data,
                corporate_code=corporate_code,
                flight_number=flight_number,
                passenger_count=passenger_count,
            )
            return offers

    search_kwargs: dict = {
        "origin": origin,
        "destination": destination,
        "travel_date": travel_date,
        "cabin": cabin,
        "corporate_code": corporate_code,
        "flight_number": flight_number,
        "passenger_count": passenger_count,
    }
    if not settings.indigo_search_requires_login:
        return CONNECTORS["indigo"].search_flights(**search_kwargs)

    # Strict live mode: only the secondary search account, signed in, ever searches.
    search_conn = db.scalar(
        select(VendorConnection).where(
            VendorConnection.vendor_code == "indigo",
            VendorConnection.account_role == "search_pricing",
        )
    )
    if search_conn is None or not is_portal_connection_usable(search_conn):
        raise RuntimeError(
            "The secondary IndiGo search account is not connected. Connect the "
            "'Search & Pricing' account on the Suppliers page; the main booking account "
            "is never used for fare searches."
        )
    session_data = (
        decrypt_secret(search_conn.encrypted_session_data)
        if search_conn.encrypted_session_data
        else None
    )
    connector = CONNECTORS["indigo"]
    with actor_context(tenant_id=search_conn.tenant_id, proxy_url=_proxy_for_conn(search_conn)):
        try:
            offers = connector.search_flights(
                **search_kwargs, session_data=session_data, account_role="search_pricing"
            )
        except PortalSessionExpiredError:
            session_data = auto_relogin_portal_connection(db, search_conn)
            offers = connector.search_flights(
                **search_kwargs, session_data=session_data, account_role="search_pricing"
            )

    if corporate_code and not any(offer.is_corporate for offer in offers):
        raise RuntimeError(
            f"IndiGo returned no corporate fares for code {corporate_code.upper()} "
            "(promo/corporate code field missing or code rejected). Fares were not compared, "
            "to avoid a false price-drop alert."
        )
    return offers


_JOB_LOCK = threading.Lock()
_ACTIVE_JOB_ID: str | None = None
_ACTIVE_THREAD: threading.Thread | None = None
_CANCEL_EVENTS: dict[str, threading.Event] = {}


def mark_interrupted_jobs(db: Session) -> int:
    """Clean up orphaned 'running' jobs left behind after a server restart."""
    with _JOB_LOCK:
        active_id = (
            _ACTIVE_JOB_ID if (_ACTIVE_THREAD is not None and _ACTIVE_THREAD.is_alive()) else None
        )
    stale_jobs = db.scalars(select(JobRun).where(JobRun.status == "running")).all()
    updated = 0
    now = utc_now()
    for job in stale_jobs:
        if active_id and job.id == active_id:
            continue
        job.status = "interrupted"
        job.current_step = "Interrupted by server restart"
        job.error_summary = (
            "Interrupted by server restart — click Run Price Check to resume remaining flights."
        )
        job.finished_at = now
        updated += 1
    if updated:
        db.commit()
    return updated


def _resolve_resume_cutoff(db: Session, resume_job_id: str | None) -> datetime | None:
    """Walk consecutive recent incomplete manual runs so multi-pause resumes skip completed work."""
    if not resume_job_id:
        return None
    target = db.get(JobRun, resume_job_id)
    if target is None:
        return None
    cutoff = target.started_at
    window_floor = utc_now() - timedelta(hours=3)
    recent = db.scalars(
        select(JobRun)
        .where(
            JobRun.job_type == "fare_monitor",
            JobRun.trigger == "manual",
            JobRun.started_at >= window_floor,
            JobRun.started_at <= target.started_at,
        )
        .order_by(desc(JobRun.started_at))
        .limit(10)
    ).all()
    for row in recent:
        if row.id == target.id:
            continue
        if row.status in ("awaiting_otp", "interrupted", "cancelled"):
            cutoff = min(cutoff, row.started_at)
        else:
            break
    return cutoff


def run_monitoring_cycle(
    db: Session,
    *,
    trigger: str = "manual",
    enforce_due: bool = True,
    include_sync: bool = True,
    existing_job_id: str | None = None,
    skip_checked_since: datetime | None = None,
    cancel_event: threading.Event | None = None,
    use_price_watches: bool = False,
) -> dict:
    """Sync active PNRs (optional), check clubbed route+date buckets, and persist live progress."""
    if existing_job_id:
        job = db.get(JobRun, existing_job_id)
        if job is None:
            raise RuntimeError(f"JobRun {existing_job_id} not found")
    else:
        job = JobRun(
            job_type="fare_monitor",
            trigger=trigger,
            status="running",
            current_step="Initializing price check...",
            started_at=utc_now(),
        )
        db.add(job)
        db.commit()
        db.refresh(job)

    synced_fetched = 0
    synced_new = 0
    sync_error: str | None = None

    try:
        if include_sync:
            job.current_step = "Syncing active PNRs from IndiGo..."
            db.commit()
            ndc_conn = db.scalar(
                select(NdcConnection)
                .where(NdcConnection.provider == "indigo_ndc", NdcConnection.status == "connected")
                .order_by(desc(NdcConnection.updated_at))
            )
            if ndc_conn is not None:
                try:
                    synced_fetched, synced_new = sync_ndc_orders_for_conn(db, ndc_conn)
                except (httpx.HTTPError, RuntimeError, ValueError) as exc:
                    sync_error = str(exc)
            elif settings.portal_fallback_enabled:
                main_conn = db.scalar(
                    select(VendorConnection).where(
                        VendorConnection.vendor_code == "indigo",
                        VendorConnection.account_role == "main_pnr",
                    )
                )
                if is_portal_connection_usable(main_conn):
                    try:
                        synced_fetched, synced_new = sync_portal_pnrs_for_conn(db, main_conn)  # type: ignore[arg-type]
                    except PortalOtpRequiredError as exc:
                        job.status = "awaiting_otp"
                        job.otp_account_role = exc.account_role
                        job.otp_email_id = exc.otp_email_id
                        job.otp_login_id = exc.login_id
                        job.current_step = f"Awaiting OTP sent to {exc.otp_email_id}"
                        job.error_summary = str(exc)
                        job.finished_at = utc_now()
                        db.commit()
                        raise
                    except (httpx.HTTPError, RuntimeError, ValueError) as exc:
                        sync_error = str(exc)

        now = utc_now()
        tenants_by_id: dict[str, AgencyTenant] = {}
        buckets: dict[
            tuple[str, str, str, str, date, str, str | None, int], list[PriceWatch | PnrWatch]
        ] = {}
        if use_price_watches:
            stmt = (
                select(PriceWatch, AgencyTenant)
                .join(AgencyTenant, PriceWatch.tenant_id == AgencyTenant.id)
                .where(
                    PriceWatch.status.in_(("active", "failing", "price_dropped")),
                    PriceWatch.depart_at > now,
                    AgencyTenant.price_watch_enabled.is_(True),
                    AgencyTenant.subscription_status != "unpaid",
                )
            )
            if enforce_due:
                stmt = stmt.where(PriceWatch.next_check_at <= now)
            if skip_checked_since is not None:
                stmt = stmt.where(
                    or_(
                        PriceWatch.last_checked_at.is_(None),
                        PriceWatch.last_checked_at < skip_checked_since,
                        PriceWatch.failure_code.is_not(None),
                    )
                )
            matched_rows = db.execute(stmt).all()
            tenants_by_id = {tenant.id: tenant for _, tenant in matched_rows}
            due_watches: list[PriceWatch | PnrWatch] = deduplicate_price_watch_rows(
                [watch for watch, _ in matched_rows]
            )
            for watch in due_watches:
                corp_key = watch.corporate_code.upper() if watch.corporate_code else None
                key = (
                    watch.tenant_id,
                    watch.supplier_code,
                    watch.origin.upper(),
                    watch.destination.upper(),
                    watch.depart_at.date(),
                    watch.cabin_class,
                    corp_key,
                    1,  # search 1 seat: fares compared per passenger
                )
                buckets.setdefault(key, []).append(watch)
        else:
            stmt = select(PnrWatch).where(
                PnrWatch.status == "active",
                PnrWatch.travel_date >= date.today(),
            )
            if enforce_due:
                stmt = stmt.where(PnrWatch.next_check_at <= now)
            if skip_checked_since is not None:
                stmt = stmt.where(
                    or_(
                        PnrWatch.last_checked_at.is_(None),
                        PnrWatch.last_checked_at < skip_checked_since,
                        PnrWatch.last_error.is_not(None),
                    )
                )
            due_watches = db.scalars(stmt).all()
            for watch in due_watches:
                corp_key = watch.corporate_code.upper() if watch.corporate_code else None
                key = (
                    "legacy",
                    watch.vendor_code,
                    watch.origin.upper(),
                    watch.destination.upper(),
                    watch.travel_date,
                    watch.cabin,
                    corp_key,
                    1,  # search 1 seat: fares compared per passenger
                )
                buckets.setdefault(key, []).append(watch)

        ordered_buckets = sorted(
            buckets.items(),
            key=lambda item: (item[0][4], item[0][2], item[0][3]),
        )

        job.items_total = len(due_watches)
        job.route_date_searches = len(ordered_buckets)
        job.buckets_total = len(ordered_buckets)
        job.buckets_completed = 0
        job.current_step = (
            f"Prepared {len(ordered_buckets)} route+date check(s)..."
            if ordered_buckets
            else "No due PNRs to check."
        )
        db.commit()

        results: list[dict] = []
        succeeded = 0
        failed = 0
        first_error: str | None = None

        for (
            _,
            _,
            origin,
            destination,
            travel_date,
            cabin,
            corp_code,
            passenger_count,
        ), bucket_watches in ordered_buckets:
            db.refresh(job)
            if job.cancel_requested or (cancel_event is not None and cancel_event.is_set()):
                job.status = "cancelled"
                job.current_step = (
                    f"Stopped at {job.buckets_completed}/{len(ordered_buckets)} route+dates."
                )
                job.error_summary = (
                    f"Cancelled by user after {job.buckets_completed}/{len(ordered_buckets)} checks."
                )
                job.finished_at = utc_now()
                db.commit()
                return {
                    "job_id": job.id,
                    "synced_fetched": synced_fetched,
                    "synced_new": synced_new,
                    "sync_error": sync_error,
                    "route_date_searches": len(ordered_buckets),
                    "checked": len(results),
                    "succeeded": succeeded,
                    "failed": failed,
                    "first_error": first_error,
                    "cancelled": True,
                    "results": results,
                }

            job.current_step = f"Checking {origin} → {destination} ({travel_date})"
            db.commit()

            try:
                offers = fetch_live_offers_for_bucket(
                    db,
                    origin=origin,
                    destination=destination,
                    travel_date=travel_date,
                    cabin=cabin,
                    corporate_code=corp_code,
                    passenger_count=passenger_count,
                )
            except PortalOtpRequiredError as exc:
                job.items_total = len(due_watches)
                job.items_succeeded = succeeded
                job.items_failed = failed
                job.route_date_searches = len(ordered_buckets)
                job.buckets_total = len(ordered_buckets)
                job.status = "awaiting_otp"
                job.otp_account_role = exc.account_role
                job.otp_email_id = exc.otp_email_id
                job.otp_login_id = exc.login_id
                job.current_step = (
                    f"Paused at {job.buckets_completed}/{len(ordered_buckets)} "
                    f"— awaiting OTP for {exc.otp_email_id}"
                )
                job.error_summary = str(exc)
                job.finished_at = utc_now()
                db.commit()
                raise
            except CircuitOpenError as exc:
                if exc.status_label != "outside_office_hours":
                    for blocked in bucket_watches:
                        if isinstance(blocked, PriceWatch):
                            record_check_event(
                                db, blocked, f"blocked:{exc.status_label}", detail=str(exc)
                            )
                job.items_total = len(due_watches)
                job.items_succeeded = succeeded
                job.items_failed = failed
                job.route_date_searches = len(ordered_buckets)
                job.buckets_total = len(ordered_buckets)
                job.status = exc.status_label
                job.current_step = (
                    f"Cooldown active ({max(1, exc.remaining_seconds // 60)}m) — stopped safely"
                )
                job.error_summary = str(exc)
                job.finished_at = utc_now()
                db.commit()
                return {
                    "job_id": job.id,
                    "synced_fetched": synced_fetched,
                    "synced_new": synced_new,
                    "sync_error": sync_error,
                    "route_date_searches": len(ordered_buckets),
                    "checked": len(results),
                    "succeeded": succeeded,
                    "failed": failed,
                    "first_error": str(exc),
                    "rate_limited": True,
                    "results": results,
                }
            except (httpx.HTTPError, RuntimeError, ValueError) as exc:
                err_msg = str(exc)
                if first_error is None:
                    first_error = err_msg
                failure_code, failure_reason = classify_watch_failure(err_msg)
                for watch in bucket_watches:
                    if isinstance(watch, PriceWatch):
                        record_price_watch_failure(
                            db,
                            watch,
                            failure_code=failure_code,
                            failure_reason=failure_reason,
                            now=now,
                        )
                    else:
                        watch.last_checked_at = now
                        watch.last_error = err_msg
                    failed += 1
                    results.append(
                        {"watch_id": watch.id, "pnr": watch.pnr, "status": "error", "error": err_msg}
                    )
                job.items_failed = failed
                job.buckets_completed += 1
                db.commit()
                continue

            for watch in bucket_watches:
                if isinstance(watch, PriceWatch):
                    res = evaluate_price_watch_against_offers(
                        db,
                        watch,
                        offers,
                        now=now,
                        tenant=tenants_by_id[watch.tenant_id],
                    )
                else:
                    res = evaluate_watch_against_offers(db, watch, offers, now)
                succeeded += 1
                results.append(res)

            job.items_succeeded = succeeded
            job.items_failed = failed
            job.buckets_completed += 1
            db.commit()

        job.items_total = len(due_watches)
        job.items_succeeded = succeeded
        job.items_failed = failed
        job.route_date_searches = len(ordered_buckets)
        job.buckets_total = len(ordered_buckets)
        job.current_step = f"Completed {len(ordered_buckets)}/{len(ordered_buckets)} route+dates"
        job.error_summary = first_error or sync_error
        job.status = "completed" if failed == 0 else ("completed_with_errors" if succeeded > 0 else "failed")
        job.finished_at = utc_now()
        db.commit()

        return {
            "job_id": job.id,
            "synced_fetched": synced_fetched,
            "synced_new": synced_new,
            "sync_error": sync_error,
            "route_date_searches": len(ordered_buckets),
            "checked": len(results),
            "succeeded": succeeded,
            "failed": failed,
            "first_error": first_error,
            "results": results,
        }
    except PortalOtpRequiredError:
        raise
    except Exception as exc:
        job.status = "failed"
        job.current_step = "Price check failed"
        job.error_summary = str(exc)
        job.finished_at = utc_now()
        db.commit()
        raise


def start_async_monitoring_job(
    db: Session,
    *,
    enforce_due: bool = False,
    include_sync: bool = False,
    resume_job_id: str | None = None,
) -> JobRun:
    """Start a single-flight background price check job and return immediately."""
    global _ACTIVE_JOB_ID, _ACTIVE_THREAD

    mark_interrupted_jobs(db)
    with _JOB_LOCK:
        if _ACTIVE_JOB_ID and _ACTIVE_THREAD is not None and _ACTIVE_THREAD.is_alive():
            existing = db.get(JobRun, _ACTIVE_JOB_ID)
            if existing is not None and existing.status == "running":
                return existing

        skip_since = _resolve_resume_cutoff(db, resume_job_id)
        job = JobRun(
            job_type="fare_monitor",
            trigger="manual",
            status="running",
            current_step="Queued background price check...",
            started_at=utc_now(),
        )
        db.add(job)
        db.commit()
        db.refresh(job)

        cancel_evt = threading.Event()
        _CANCEL_EVENTS[job.id] = cancel_evt
        _ACTIVE_JOB_ID = job.id
        job_id = job.id

        def _worker() -> None:
            global _ACTIVE_JOB_ID, _ACTIVE_THREAD
            worker_db = db_module.SessionLocal()
            try:
                run_monitoring_cycle(
                    worker_db,
                    trigger="manual",
                    enforce_due=enforce_due,
                    include_sync=include_sync,
                    existing_job_id=job_id,
                    skip_checked_since=skip_since,
                    cancel_event=cancel_evt,
                    use_price_watches=True,
                )
            except PortalOtpRequiredError:
                # Job state and OTP challenge metadata already committed cleanly.
                logger.info("Background price check %s paused for manual OTP entry.", job_id)
            except Exception as exc:  # noqa: BLE001
                logger.warning("Background price check %s ended with error: %s", job_id, exc)
            finally:
                worker_db.close()
                with _JOB_LOCK:
                    _CANCEL_EVENTS.pop(job_id, None)
                    if _ACTIVE_JOB_ID == job_id:
                        _ACTIVE_JOB_ID = None
                        _ACTIVE_THREAD = None

        thread = threading.Thread(target=_worker, name=f"price-watch-{job_id}", daemon=True)
        _ACTIVE_THREAD = thread
        thread.start()
        return job


def cancel_monitoring_job(db: Session, job_id: str) -> JobRun | None:
    """Signal an active background monitoring job to stop after its current route check."""
    job = db.get(JobRun, job_id)
    if job is None:
        return None
    job.cancel_requested = True
    evt = _CANCEL_EVENTS.get(job_id)
    if evt is not None:
        evt.set()
    if job.status != "running":
        db.commit()
        return job
    with _JOB_LOCK:
        is_live = _ACTIVE_JOB_ID == job_id and _ACTIVE_THREAD is not None and _ACTIVE_THREAD.is_alive()
    if not is_live:
        job.status = "cancelled"
        job.current_step = "Stopped by user"
        job.finished_at = utc_now()
    db.commit()
    db.refresh(job)
    return job


# ==================== SAAS PRICE WATCH EVALUATION & SCHEDULER ====================


def classify_watch_failure(reason: str) -> tuple[str, str]:
    """Map an error string cleanly into a canonical PriceWatch failure code and reason."""
    low = reason.lower()
    if "search account is not connected" in low or ("search account" in low and "signed out" in low):
        return ("SEARCH_ACCOUNT_NOT_CONNECTED", reason)
    if "no corporate fares" in low:
        return ("CORPORATE_FARE_UNAVAILABLE", reason)
    if any(
        tok in low
        for tok in (
            "429",
            "too many requests",
            "rate limit",
            "rate-limit",
            "rate_limited",
            "cooldown active",
        )
    ):
        return ("RATE_LIMITED", reason)
    if any(
        tok in low
        for tok in (
            "403",
            "access denied",
            "access forbidden",
            "your access has been restricted",
            "akamai",
            "err_http2_protocol_error",
            "captcha",
            "verify you are human",
        )
    ):
        return ("AKAMAI_BLOCKED", reason)
    if "otp" in low or "verification" in low or "2fa" in low:
        return ("OTP_REQUIRED", reason)
    if "credential" in low or "password" in low or "login" in low or "unauthorized" in low:
        return ("CREDENTIALS_EXPIRED", reason)
    if "invalid pnr" in low or "not found" in low or "pnr" in low:
        return ("INVALID_PNR", reason)
    return ("SUPPLIER_ERROR", reason)


def record_check_event(
    db: Session,
    watch: PriceWatch,
    outcome: str,
    *,
    detail: str | None = None,
    checked_amount: int | None = None,
    price_delta: int | None = None,
    alert_sent: bool = False,
    now: datetime | None = None,
) -> None:
    """Append one pilot-tracking row for a price check (caller commits)."""
    db.add(
        PriceWatchCheckEvent(
            watch_id=watch.id,
            pnr=watch.pnr,
            outcome=outcome,
            detail=(detail or "")[:1000] or None,
            checked_amount=checked_amount,
            price_delta=price_delta,
            alert_sent=alert_sent,
            checked_at=now or utc_now(),
        )
    )


def record_price_watch_failure(
    db: Session,
    watch: PriceWatch,
    *,
    failure_code: str,
    failure_reason: str,
    now: datetime | None = None,
) -> None:
    """Increment failure streak and transition to `failing` after 3 consecutive failures."""
    ref_now = now or utc_now()
    watch.consecutive_failures += 1
    watch.failure_code = failure_code
    watch.failure_reason = failure_reason
    watch.last_checked_at = ref_now
    watch.next_check_at = compute_adaptive_next_check_at(watch.depart_at, ref_now)
    if watch.consecutive_failures >= 3:
        watch.status = "failing"
    record_check_event(db, watch, failure_code, detail=failure_reason, now=ref_now)
    db.commit()


def is_saas_offer_comparable(watch: PriceWatch, offer: FlightOffer) -> bool:
    """Filter live offers for matching flight, cabin class, and corporate fare segment."""
    if offer.comparison_status != "comparable":
        return False
    if watch.flight_number and offer.flight_number.upper() != watch.flight_number.upper():
        return False
    if offer.cabin.lower() != watch.cabin_class.lower():
        return False
    if watch.product_class and (
        not offer.product_class or offer.product_class.upper() != watch.product_class.upper()
    ):
        return False  # different fare type (e.g. corporate vs retail): not like-for-like
    if watch.is_corporate:
        if not offer.is_corporate:
            return False
        if (
            watch.corporate_code
            and offer.corporate_code
            and watch.corporate_code.upper() != offer.corporate_code.upper()
        ):
            return False
    elif offer.is_corporate:
        return False
    return True


def evaluate_price_watch_against_offers(
    db: Session,
    watch: PriceWatch,
    offers: list[FlightOffer],
    now: datetime | None = None,
    *,
    tenant: AgencyTenant | None = None,
) -> dict:
    """Normalize fare in minor units, compute price_delta, snapshot JSONB meta, and alert."""
    ref_now = now or utc_now()
    if tenant is None:
        tenant = db.get(AgencyTenant, watch.tenant_id) or ensure_default_tenant(db)

    matching = [offer for offer in offers if is_saas_offer_comparable(watch, offer)]
    matching.sort(key=lambda offer: offer.total_fare)
    best = matching[0] if matching else None

    watch.last_checked_at = ref_now
    watch.next_check_at = compute_adaptive_next_check_at(watch.depart_at, ref_now)

    if best is None:
        record_check_event(
            db,
            watch,
            "no_matching_offer",
            detail=f"{len(offers)} live offer(s), none with the same flight / fare type "
            f"{watch.product_class or '-'} / corporate code",
            now=ref_now,
        )
        db.commit()
        return {"watch_id": watch.id, "pnr": watch.pnr, "status": "no_matching_offer"}

    # Both amounts are per passenger (watches store the per-pax paid fare and searches use
    # one seat). Real savings = (booked - live) minus the cost to cancel and rebook,
    # for every passenger on the booking.
    checked_amount = to_minor_units(best.total_fare)
    pax = max(1, watch.pax_count or 1)
    rebook_cost_minor = to_minor_units(settings.indigo_estimated_rebook_cost_per_pax)
    gross_per_pax = watch.booked_amount - checked_amount
    price_delta = (gross_per_pax - rebook_cost_minor) * pax

    watch.current_amount = checked_amount
    watch.price_delta = price_delta
    watch.consecutive_failures = 0
    watch.failure_code = None
    watch.failure_reason = None

    snapshot = PriceWatchSnapshot(
        watch_id=watch.id,
        checked_amount=checked_amount,
        currency=watch.currency,
        raw_fare_meta={
            "vendor_code": best.vendor_code,
            "vendor_name": best.vendor_name,
            "flight_number": best.flight_number,
            "fare_family": best.fare_family,
            "fare_basis": best.fare_basis,
            "is_corporate": best.is_corporate,
            "corporate_code": best.corporate_code,
            "refundable": best.refundable,
            "offer_ref": best.offer_ref,
            "total_fare_major": best.total_fare,
            "product_class": best.product_class,
            "pax_count": pax,
            "gross_saving_per_pax_major": round(gross_per_pax / 100.0, 2),
            "rebook_cost_per_pax_major": round(rebook_cost_minor / 100.0, 2),
            "net_saving_total_major": round(price_delta / 100.0, 2),
            "booked_fare_estimated": watch.booked_fare_estimated,
        },
        checked_at=ref_now,
    )
    db.add(snapshot)

    pct_threshold = round(watch.booked_amount * pax * (tenant.default_min_savings_pct / 100.0))
    threshold_minor = max(tenant.default_min_savings_amount, pct_threshold)

    alert_sent = False
    if price_delta >= threshold_minor:
        watch.status = "price_dropped"
        already_notified_lower = (
            watch.last_notified_amount is not None and checked_amount >= watch.last_notified_amount
        )
        # A multi-journey PNR's booked fare is an even split, so the saving is only indicative:
        # show it on the card, but do not send an automatic alert.
        if not already_notified_lower and not watch.booked_fare_estimated:
            checked_label = ref_now.astimezone(IST_TZ).strftime("%d %b %Y %H:%M IST")
            net_savings_major = round(price_delta / 100.0, 2)
            booked_major = round(watch.booked_amount / 100.0, 2)
            current_major = round(checked_amount / 100.0, 2)
            send_price_drop_notification(
                pnr=watch.pnr,
                route=f"{watch.origin}-{watch.destination}",
                flight_number=watch.flight_number,
                old_fare=booked_major,
                new_fare=current_major,
                net_savings=net_savings_major,
                passenger_last_name=watch.passenger_last_name,
                travel_date=str(watch.depart_at.date()),
                checked_at=checked_label,
            )
            watch.last_notified_amount = checked_amount
            alert_sent = True

            # Record on AlertLog if a legacy PnrWatch is linked by PNR+flight
            legacy = db.scalar(
                select(PnrWatch).where(
                    PnrWatch.pnr == watch.pnr,
                    PnrWatch.flight_number == watch.flight_number,
                )
            )
            if legacy is not None:
                legacy.last_observed_fare = current_major
                legacy.last_notified_fare = current_major
                legacy.last_checked_at = ref_now
                db.add(
                    AlertLog(
                        pnr_watch_id=legacy.id,
                        pnr=watch.pnr,
                        route=f"{watch.origin}-{watch.destination}",
                        flight_number=watch.flight_number,
                        vendor_code=best.vendor_code or "indigo",
                        is_corporate=watch.is_corporate,
                        corporate_code=watch.corporate_code,
                        old_fare=booked_major,
                        new_fare=current_major,
                        net_savings=net_savings_major,
                        channel="in_app",
                        checked_at=ref_now,
                        sent_at=ref_now,
                    )
                )
    elif watch.status in ("price_dropped", "failing"):
        watch.status = "active"

    record_check_event(
        db,
        watch,
        "price_dropped" if watch.status == "price_dropped" else "checked",
        detail=(
            "booked fare estimated (multi-journey): alert suppressed"
            if watch.status == "price_dropped" and watch.booked_fare_estimated
            else None
        ),
        checked_amount=checked_amount,
        price_delta=price_delta,
        alert_sent=alert_sent,
        now=ref_now,
    )
    db.commit()
    return {
        "watch_id": watch.id,
        "pnr": watch.pnr,
        "status": watch.status,
        "current_amount": checked_amount,
        "price_delta": price_delta,
        "alert_sent": alert_sent,
    }


def run_scheduler_tick(
    db: Session,
    *,
    tenant_id: str | None = None,
    enforce_due: bool = True,
    trigger: str = "scheduler_tick",
) -> dict:
    """Select due PriceWatches, deduplicate by route/date, run low-priority checks cleanly."""
    now = utc_now()
    stmt = (
        select(PriceWatch, AgencyTenant)
        .join(AgencyTenant, PriceWatch.tenant_id == AgencyTenant.id)
        .where(
            PriceWatch.status.in_(("active", "failing")),
            PriceWatch.depart_at > now,
            AgencyTenant.price_watch_enabled.is_(True),
            AgencyTenant.subscription_status != "unpaid",
        )
    )
    if tenant_id:
        stmt = stmt.where(PriceWatch.tenant_id == tenant_id)
    if enforce_due:
        stmt = stmt.where(PriceWatch.next_check_at <= now)

    matched_rows = db.execute(stmt).all()
    tenants_by_id = {tenant.id: tenant for _, tenant in matched_rows}
    watches = deduplicate_price_watch_rows([watch for watch, _ in matched_rows])
    rows = [(watch, tenants_by_id[watch.tenant_id]) for watch in watches]

    buckets: dict[
        tuple[str, str, str, str, date, str, str | None, int],
        list[tuple[PriceWatch, AgencyTenant]],
    ] = {}
    for pw, tenant in rows:
        corp_key = pw.corporate_code.upper() if pw.corporate_code else None
        key = (
            pw.tenant_id,
            pw.supplier_code,
            pw.origin.upper(),
            pw.destination.upper(),
            pw.depart_at.date(),
            pw.cabin_class,
            corp_key,
            1,  # search 1 seat: fares compared per passenger
        )
        buckets.setdefault(key, []).append((pw, tenant))

    ordered_buckets = sorted(buckets.items(), key=lambda item: (item[0][4], item[0][2], item[0][3]))

    if ordered_buckets and settings.indigo_search_requires_login:
        search_conn = db.scalar(
            select(VendorConnection).where(
                VendorConnection.vendor_code == "indigo",
                VendorConnection.account_role == "search_pricing",
            )
        )
        if search_conn is None or not is_portal_connection_usable(search_conn):
            # Wait for the search account instead of marking every watch as failing.
            ordered_buckets = []

    if not ordered_buckets:
        # Nothing due (or no search account yet): don't record an empty job every 5 minutes.
        return {
            "job_id": None,
            "due_watches": 0,
            "deduplicated_lookups": 0,
            "checked": 0,
            "succeeded": 0,
            "failed": 0,
            "deferred_by_breaker": 0,
            "deferred_by_pacing": 0,
            "results": [],
        }

    job = JobRun(
        job_type="price_watch_scheduler",
        trigger=trigger,
        status="running",
        items_total=len(rows),
        route_date_searches=len(ordered_buckets),
        buckets_total=len(ordered_buckets),
        current_step=f"Deduplicated {len(rows)} watch(es) into {len(ordered_buckets)} lookup(s)",
        started_at=now,
    )
    db.add(job)
    db.commit()
    db.refresh(job)

    checked = 0
    succeeded = 0
    failed = 0
    deferred_by_breaker = 0
    deferred_by_pacing = 0
    results: list[dict] = []
    paused_suppliers: set[str] = set()

    for (
        t_id,
        supplier_code,
        origin,
        destination,
        depart_date,
        cabin_class,
        corp_code,
        passenger_count,
    ), items in ordered_buckets:
        if supplier_code in paused_suppliers:
            deferred_by_breaker += len(items)
            continue

        guard = get_supplier_guard(supplier_code)
        if guard.circuit_breaker.is_open():
            paused_suppliers.add(supplier_code)
            deferred_by_breaker += len(items)
            continue
        if guard.rate_limiter.background_wait_seconds() > 0:
            # Background checks are spaced 3-5 min apart: leave the rest due for the next tick
            # instead of blocking this tick (or the HTTP request) for minutes.
            deferred_by_pacing += len(items)
            continue

        try:
            with guard.priority_scope(RequestPriority.BACKGROUND):
                offers = fetch_live_offers_for_bucket(
                    db,
                    origin=origin,
                    destination=destination,
                    travel_date=depart_date,
                    cabin=cabin_class,
                    corporate_code=corp_code,
                    passenger_count=passenger_count,
                )
        except CircuitOpenError as exc:
            # Never count circuit-breaker deferrals as permanent failures
            paused_suppliers.add(supplier_code)
            deferred_by_breaker += len(items)
            job.error_summary = str(exc)
            if exc.status_label != "outside_office_hours":
                for pw, _ in items:
                    record_check_event(db, pw, f"blocked:{exc.status_label}", detail=str(exc), now=now)
                db.commit()
            continue
        except PortalOtpRequiredError as exc:
            for pw, _ in items:
                record_price_watch_failure(
                    db,
                    pw,
                    failure_code="OTP_REQUIRED",
                    failure_reason=str(exc),
                    now=now,
                )
                failed += 1
                checked += 1
            continue
        except (httpx.HTTPError, RuntimeError, ValueError) as exc:
            code, reason = classify_watch_failure(str(exc))
            for pw, _ in items:
                record_price_watch_failure(
                    db,
                    pw,
                    failure_code=code,
                    failure_reason=reason,
                    now=now,
                )
                failed += 1
                checked += 1
            continue

        for pw, tenant in items:
            res = evaluate_price_watch_against_offers(db, pw, offers, now=now, tenant=tenant)
            results.append(res)
            checked += 1
            succeeded += 1

        job.buckets_completed += 1
        job.items_succeeded = succeeded
        job.items_failed = failed
        db.commit()

    job.status = "rate_limited" if (paused_suppliers and deferred_by_breaker > 0 and succeeded == 0) else "completed"
    job.current_step = f"Checked {checked} watch(es) across {len(ordered_buckets)} deduplicated route(s)"
    job.finished_at = utc_now()
    db.commit()

    return {
        "job_id": job.id,
        "due_watches": len(rows),
        "deduplicated_lookups": len(ordered_buckets),
        "checked": checked,
        "succeeded": succeeded,
        "failed": failed,
        "deferred_by_breaker": deferred_by_breaker,
        "deferred_by_pacing": deferred_by_pacing,
        "results": results,
    }
