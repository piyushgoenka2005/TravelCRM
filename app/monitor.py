import json
import logging
import threading
import time as py_time
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

import httpx
from sqlalchemy import desc, or_, select
from sqlalchemy.orm import Session

import app.db as db_module
from app.connectors.base import FlightOffer, PnrRecord
from app.connectors.indigo import CONNECTORS, IndigoConnector, PortalSessionExpiredError
from app.connectors.indigo_ndc import ndc_connector
from app.db import (
    AlertLog,
    FareHistory,
    JobRun,
    NdcConnection,
    OtpInbox,
    PnrWatch,
    VendorConnection,
    decrypt_secret,
    encrypt_secret,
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
        self, *, account_role: str, otp_email_id: str, login_id: str, message: str
    ) -> None:
        super().__init__(message)
        self.account_role = account_role
        self.otp_email_id = otp_email_id
        self.login_id = login_id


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


def upsert_pnr_records(db: Session, records: list[PnrRecord]) -> tuple[int, int]:
    """Insert new upcoming PNR watches cleanly without duplicating existing legs."""
    added = 0
    for record in records:
        exists = db.scalar(
            select(PnrWatch).where(
                PnrWatch.pnr == record.pnr,
                PnrWatch.flight_number == record.flight_number,
                PnrWatch.travel_date == record.travel_date,
            )
        )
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
                    estimated_reissue_fee=0.0,
                    interval_minutes=480,
                )
            )
            added += 1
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


def auto_relogin_portal_connection(db: Session, conn: VendorConnection) -> str:
    """Re-authenticate an expired IndiGo portal session via Gmail IMAP OTP or request manual OTP."""
    connector = CONNECTORS["indigo"]
    assert isinstance(connector, IndigoConnector)
    password = decrypt_secret(conn.encrypted_password)
    started_at = utc_now()

    login_status, session_json, err_msg = connector.start_login(
        account_role=conn.account_role,
        login_id=conn.login_id,
        password=password,
    )
    if login_status == "connected" and session_json:
        conn.encrypted_session_data = encrypt_secret(session_json)
        conn.status = "connected"
        conn.last_error = None
        conn.last_verified_at = utc_now()
        db.commit()
        return session_json

    if login_status == "error":
        msg = err_msg or "IndiGo automatic login failed."
        conn.status = "error"
        conn.last_error = msg
        db.commit()
        raise RuntimeError(msg)

    otp_code = wait_and_capture_otp(db, conn, started_at=started_at, max_wait_seconds=75)
    if not otp_code:
        conn.status = "awaiting_otp"
        msg = f"IndiGo session expired. OTP sent to {conn.otp_email_id} — enter OTP to continue."
        conn.last_error = msg
        db.commit()
        raise PortalOtpRequiredError(
            account_role=conn.account_role,
            otp_email_id=conn.otp_email_id,
            login_id=conn.login_id,
            message=msg,
        )

    fresh_session = connector.verify_login_with_otp(
        login_id=conn.login_id,
        password=password,
        otp_code=otp_code,
        account_role=conn.account_role,
    )
    conn.encrypted_session_data = encrypt_secret(fresh_session)
    conn.status = "connected"
    conn.last_error = None
    conn.last_verified_at = utc_now()
    db.commit()
    return fresh_session


def sync_portal_pnrs_for_conn(db: Session, main_conn: VendorConnection) -> tuple[int, int]:
    """Fallback ingestion via isolated Agent Portal Playwright connector with auto-relogin."""
    session_data = (
        decrypt_secret(main_conn.encrypted_session_data)
        if main_conn.encrypted_session_data
        else None
    )
    try:
        if main_conn.status != "connected":
            session_data = auto_relogin_portal_connection(db, main_conn)
        records = CONNECTORS["indigo"].fetch_pnrs(session_data=session_data)
    except PortalSessionExpiredError:
        session_data = auto_relogin_portal_connection(db, main_conn)
        records = CONNECTORS["indigo"].fetch_pnrs(session_data=session_data)
    return upsert_pnr_records(db, records)


def is_offer_comparable(watch: PnrWatch, offer: FlightOffer) -> bool:
    """Filter strictly for comparable flight, cabin, and corporate fare eligibility."""
    if offer.comparison_status != "comparable":
        return False
    if offer.flight_number.upper() != watch.flight_number.upper():
        return False
    if offer.cabin.lower() != watch.cabin.lower():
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
    price_diff = round(watch.paid_fare - best.total_fare, 2)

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


def _select_portal_fare_connection(db: Session) -> VendorConnection | None:
    """Prefer dedicated search_pricing portal connection, falling back to main_pnr."""
    for role in ("search_pricing", "main_pnr"):
        conn = db.scalar(
            select(VendorConnection).where(
                VendorConnection.vendor_code == "indigo",
                VendorConnection.account_role == role,
            )
        )
        if is_portal_connection_usable(conn):
            return conn
    return None


def _run_portal_flight_search(
    portal_conn: VendorConnection,
    *,
    origin: str,
    destination: str,
    travel_date: date,
    cabin: str,
    session_data: str | None,
) -> list[FlightOffer]:
    connector = CONNECTORS["indigo"]
    if portal_conn.account_role == "search_pricing":
        return connector.search_flights(
            origin=origin,
            destination=destination,
            travel_date=travel_date,
            cabin=cabin,
            session_data=session_data,
        )
    return connector.search_flights(
        origin=origin,
        destination=destination,
        travel_date=travel_date,
        cabin=cabin,
        session_data=session_data,
        account_role=portal_conn.account_role,
    )


def fetch_live_offers_for_bucket(
    db: Session,
    *,
    origin: str,
    destination: str,
    travel_date: date,
    cabin: str,
    corporate_code: str | None = None,
) -> list[FlightOffer]:
    """Query IndiGo NDC API first, or Agent Portal fallback (with auto-relogin) if configured."""
    if settings.ndc_monitoring_enabled:
        ndc_conn = db.scalar(
            select(NdcConnection)
            .where(NdcConnection.provider == "indigo_ndc", NdcConnection.status == "connected")
            .order_by(desc(NdcConnection.updated_at))
        )
        if ndc_conn is not None:
            token = ndc_connector.ensure_valid_token(ndc_conn)
            session_data = _build_ndc_session_payload(ndc_conn, token)
            db.commit()
            return ndc_connector.search_flights(
                origin=origin,
                destination=destination,
                travel_date=travel_date,
                cabin=cabin,
                session_data=session_data,
                corporate_code=corporate_code,
            )

    if settings.portal_fallback_enabled:
        portal_conn = _select_portal_fare_connection(db)
        if portal_conn is not None:
            session_data = (
                decrypt_secret(portal_conn.encrypted_session_data)
                if portal_conn.encrypted_session_data
                else None
            )
            try:
                if portal_conn.status != "connected":
                    session_data = auto_relogin_portal_connection(db, portal_conn)
                return _run_portal_flight_search(
                    portal_conn,
                    origin=origin,
                    destination=destination,
                    travel_date=travel_date,
                    cabin=cabin,
                    session_data=session_data,
                )
            except PortalSessionExpiredError:
                session_data = auto_relogin_portal_connection(db, portal_conn)
                return _run_portal_flight_search(
                    portal_conn,
                    origin=origin,
                    destination=destination,
                    travel_date=travel_date,
                    cabin=cabin,
                    session_data=session_data,
                )

    raise RuntimeError(
        "No connected IndiGo fare source. Connect IndiGo NDC API (or Portal Fallback) on Suppliers."
    )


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
        today = date.today()
        stmt = select(PnrWatch).where(
            PnrWatch.status == "active",
            PnrWatch.travel_date >= today,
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

        buckets: dict[tuple[str, str, date, str, str | None], list[PnrWatch]] = {}
        for watch in due_watches:
            corp_key = watch.corporate_code.upper() if watch.corporate_code else None
            key = (
                watch.origin.upper(),
                watch.destination.upper(),
                watch.travel_date,
                watch.cabin,
                corp_key,
            )
            buckets.setdefault(key, []).append(watch)

        ordered_buckets = sorted(
            buckets.items(),
            key=lambda item: (item[0][2], item[0][0], item[0][1]),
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

        for (origin, destination, travel_date, cabin, corp_code), bucket_watches in ordered_buckets:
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
            except (httpx.HTTPError, RuntimeError, ValueError) as exc:
                err_msg = str(exc)
                if first_error is None:
                    first_error = err_msg
                for watch in bucket_watches:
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
                res = evaluate_watch_against_offers(db, watch, offers, now)
                if res.get("status") == "error":
                    failed += 1
                else:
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
