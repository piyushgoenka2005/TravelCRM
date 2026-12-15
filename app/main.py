from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta
from typing import Annotated, Literal

import httpx
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from sqlalchemy import desc, select
from sqlalchemy.orm import Session

from app.connectors.base import FlightOffer, PnrRecord
from app.connectors.indigo import CONNECTORS, IndigoConnector, extract_otp_from_email
from app.db import (
    AlertLog,
    OtpInbox,
    PnrWatch,
    VendorConnection,
    decrypt_secret,
    encrypt_secret,
    get_db,
    init_db,
    settings,
    utc_now,
)
from app.notifier import send_price_drop_notification


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    yield


app = FastAPI(
    title=settings.app_name,
    version="0.3.0",
    description="Lightweight Flight Meta-Search, Dual-Account IndiGo Connector & Auto PNR Watch",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

DbSession = Annotated[Session, Depends(get_db)]


class ConnectorConnectRequest(BaseModel):
    account_role: Literal["main_pnr", "search_pricing"]
    login_id: str = Field(..., min_length=2, max_length=180)
    password: str = Field(..., min_length=1, max_length=200)
    otp_email_id: str = Field(..., min_length=3, max_length=200)


class ConnectorOtpVerifyRequest(BaseModel):
    account_role: Literal["main_pnr", "search_pricing"]
    otp_code: str = Field(..., min_length=4, max_length=12)


class ConnectorPublicOut(BaseModel):
    id: str
    vendor_code: str
    account_role: str
    login_id: str
    otp_email_id: str
    status: str
    last_error: str | None = None
    last_verified_at: datetime | None = None


class InboundEmailPayload(BaseModel):
    to: str = Field(..., min_length=3, max_length=200)
    sender: str = Field("", alias="from")
    subject: str = ""
    text: str = ""
    html: str = ""

    model_config = {"populate_by_name": True}


class SearchRequest(BaseModel):
    origin: str = Field(..., min_length=3, max_length=3)
    destination: str = Field(..., min_length=3, max_length=3)
    travel_date: date
    cabin: Literal["Economy", "Premium Economy", "Business", "First"] = "Economy"


class PnrWatchCreateRequest(BaseModel):
    pnr: str = Field(..., min_length=4, max_length=24)
    passenger_last_name: str = ""
    vendor_code: str = "indigo"
    origin: str = Field(..., min_length=3, max_length=3)
    destination: str = Field(..., min_length=3, max_length=3)
    travel_date: date
    flight_number: str = Field(..., min_length=2, max_length=24)
    cabin: str = "Economy"
    paid_fare: float = Field(..., gt=0)
    estimated_reissue_fee: float = Field(0.0, ge=0)
    min_savings_alert: float = Field(200.0, ge=0)
    interval_minutes: int = Field(360, ge=10, le=1440)
    notify_target: str | None = None


class PnrWatchStatusRequest(BaseModel):
    status: Literal["active", "paused"]


def _serialize_connection(conn: VendorConnection) -> ConnectorPublicOut:
    return ConnectorPublicOut(
        id=conn.id,
        vendor_code=conn.vendor_code,
        account_role=conn.account_role,
        login_id=conn.login_id,
        otp_email_id=conn.otp_email_id,
        status=conn.status,
        last_error=conn.last_error,
        last_verified_at=conn.last_verified_at,
    )


def _verify_and_activate_connection(
    conn: VendorConnection, connector: IndigoConnector, otp_code: str
) -> bool:
    """Verify credentials + OTP against IndiGo connector and save encrypted session."""
    password = decrypt_secret(conn.encrypted_password)
    try:
        session_json = connector.verify_login_with_otp(
            login_id=conn.login_id,
            password=password,
            otp_code=otp_code,
            account_role=conn.account_role,
        )
    except (httpx.HTTPError, RuntimeError, ValueError) as exc:
        conn.status = "error"
        conn.last_error = str(exc)
        return False
    conn.encrypted_session_data = encrypt_secret(session_json)
    conn.status = "connected"
    conn.last_error = None
    conn.last_verified_at = utc_now()
    return True


def _try_complete_connection_with_otp(
    db: Session, conn: VendorConnection, connector: IndigoConnector
) -> bool:
    now = utc_now()
    otp_row = db.scalar(
        select(OtpInbox)
        .where(
            OtpInbox.email_id == conn.otp_email_id.lower(),
            OtpInbox.is_used.is_(False),
            OtpInbox.expires_at >= now,
        )
        .order_by(desc(OtpInbox.received_at))
    )
    if otp_row is None:
        return False

    if not _verify_and_activate_connection(conn, connector, otp_row.otp_code):
        return False
    otp_row.is_used = True
    return True


def _evaluate_watch_against_offers(
    db: Session, watch: PnrWatch, offers: list[FlightOffer], now: datetime
) -> dict:
    """Compare one monitored PNR against fetched live offers and emit alert if cheaper."""
    matching = [
        offer
        for offer in offers
        if offer.flight_number.upper() == watch.flight_number.upper()
        and offer.comparison_status == "comparable"
    ]
    matching.sort(key=lambda offer: offer.total_fare)
    best = matching[0] if matching else None

    watch.last_checked_at = now
    watch.next_check_at = now + timedelta(minutes=watch.interval_minutes)
    watch.last_error = None

    if best is None:
        db.commit()
        return {"watch_id": watch.id, "pnr": watch.pnr, "status": "no_matching_offer"}

    watch.last_observed_fare = best.total_fare
    net_savings = round(watch.paid_fare - best.total_fare - watch.estimated_reissue_fee, 2)
    already_notified_lower = (
        watch.last_notified_fare is not None and best.total_fare >= watch.last_notified_fare
    )
    alert_sent = False

    if net_savings >= watch.min_savings_alert and not already_notified_lower:
        channel = send_price_drop_notification(
            pnr=watch.pnr,
            route=f"{watch.origin}-{watch.destination}",
            flight_number=watch.flight_number,
            old_fare=watch.paid_fare,
            new_fare=best.total_fare,
            net_savings=net_savings,
            passenger_last_name=watch.passenger_last_name,
            travel_date=str(watch.travel_date),
            notify_target=watch.notify_target,
        )
        db.add(
            AlertLog(
                pnr_watch_id=watch.id,
                pnr=watch.pnr,
                route=f"{watch.origin}-{watch.destination}",
                flight_number=watch.flight_number,
                vendor_code=watch.vendor_code,
                old_fare=watch.paid_fare,
                new_fare=best.total_fare,
                net_savings=net_savings,
                channel=channel,
            )
        )
        watch.last_notified_fare = best.total_fare
        alert_sent = True

    db.commit()
    return {
        "watch_id": watch.id,
        "pnr": watch.pnr,
        "observed_fare": best.total_fare,
        "net_savings": net_savings,
        "alert_sent": alert_sent,
    }


def _get_search_session_data(db: Session, vendor_code: str) -> str | None:
    pricing_conn = db.scalar(
        select(VendorConnection).where(
            VendorConnection.vendor_code == vendor_code,
            VendorConnection.account_role == "search_pricing",
            VendorConnection.status == "connected",
        )
    )
    if pricing_conn is None:
        raise HTTPException(
            status_code=409,
            detail="IndiGo Fare Search Account is not connected. Connect it on the Suppliers page first.",
        )
    return (
        decrypt_secret(pricing_conn.encrypted_session_data)
        if pricing_conn.encrypted_session_data
        else None
    )


def _run_pnr_watch_check(db: Session, watch: PnrWatch) -> dict:
    connector = CONNECTORS.get(watch.vendor_code)
    if connector is None:
        raise HTTPException(status_code=400, detail=f"Unsupported connector: {watch.vendor_code}")

    session_data = _get_search_session_data(db, watch.vendor_code)
    now = utc_now()
    try:
        offers = connector.search_flights(
            origin=watch.origin,
            destination=watch.destination,
            travel_date=watch.travel_date,
            cabin=watch.cabin,
            session_data=session_data,
        )
    except (httpx.HTTPError, RuntimeError, ValueError) as exc:
        watch.last_checked_at = now
        watch.next_check_at = now + timedelta(minutes=watch.interval_minutes)
        watch.last_error = str(exc)
        db.commit()
        return {"watch_id": watch.id, "pnr": watch.pnr, "status": "error", "error": str(exc)}

    return _evaluate_watch_against_offers(db, watch, offers, now)


@app.get("/")
def root() -> dict[str, str]:
    return {"service": settings.app_name, "docs": "/docs", "health": "/api/v1/health"}


@app.get("/api/v1/health")
def health() -> dict[str, str]:
    return {"status": "ok", "app": settings.app_name, "mode": settings.indigo_mode}


@app.get("/api/v1/connectors", response_model=list[ConnectorPublicOut])
def list_connectors(db: DbSession) -> list[ConnectorPublicOut]:
    rows = db.scalars(select(VendorConnection).order_by(VendorConnection.account_role)).all()
    return [_serialize_connection(row) for row in rows]


@app.post("/api/v1/connectors/indigo/connect", response_model=ConnectorPublicOut)
def connect_indigo(
    payload: ConnectorConnectRequest, db: DbSession
) -> ConnectorPublicOut:
    """Save IndiGo credentials for main_pnr or search_pricing role and match any caught OTP."""
    email_norm = payload.otp_email_id.strip().lower()
    existing = db.scalar(
        select(VendorConnection).where(
            VendorConnection.vendor_code == "indigo",
            VendorConnection.account_role == payload.account_role,
        )
    )
    if existing is None:
        conn = VendorConnection(
            vendor_code="indigo",
            account_role=payload.account_role,
            login_id=payload.login_id.strip(),
            encrypted_password=encrypt_secret(payload.password),
            otp_email_id=email_norm,
            status="awaiting_otp",
        )
        db.add(conn)
    else:
        conn = existing
        conn.login_id = payload.login_id.strip()
        conn.encrypted_password = encrypt_secret(payload.password)
        conn.otp_email_id = email_norm
        conn.status = "awaiting_otp"
        conn.last_error = None

    db.flush()
    connector = CONNECTORS["indigo"]
    assert isinstance(connector, IndigoConnector)
    try:
        login_status, session_json, err_msg = connector.start_login(
            account_role=conn.account_role,
            login_id=conn.login_id,
            password=payload.password,
        )
    except (httpx.HTTPError, RuntimeError, ValueError) as exc:
        conn.status = "error"
        conn.last_error = str(exc)
    else:
        if login_status == "connected" and session_json:
            conn.encrypted_session_data = encrypt_secret(session_json)
            conn.status = "connected"
            conn.last_error = None
            conn.last_verified_at = utc_now()
        elif login_status == "error":
            conn.status = "error"
            conn.last_error = err_msg or "IndiGo login failed."
        else:
            conn.status = "awaiting_otp"
            conn.last_error = None
            _try_complete_connection_with_otp(db, conn, connector)

    db.commit()
    db.refresh(conn)
    return _serialize_connection(conn)


@app.post("/api/v1/connectors/indigo/verify-otp", response_model=ConnectorPublicOut)
def verify_indigo_otp_manually(
    payload: ConnectorOtpVerifyRequest, db: DbSession
) -> ConnectorPublicOut:
    """Verify an IndiGo connection using an OTP code entered directly by the operator."""
    conn = db.scalar(
        select(VendorConnection).where(
            VendorConnection.vendor_code == "indigo",
            VendorConnection.account_role == payload.account_role,
        )
    )
    if conn is None:
        raise HTTPException(
            status_code=404,
            detail="Save IndiGo Login ID, password, and OTP email before verifying OTP.",
        )

    connector = CONNECTORS["indigo"]
    assert isinstance(connector, IndigoConnector)
    ok = _verify_and_activate_connection(conn, connector, payload.otp_code.strip())
    db.commit()
    db.refresh(conn)
    if not ok:
        raise HTTPException(
            status_code=503,
            detail=conn.last_error or "OTP verification failed.",
        )
    return _serialize_connection(conn)


@app.delete("/api/v1/connectors/{connection_id}")
def delete_connector(connection_id: str, db: DbSession) -> dict[str, str]:
    conn = db.get(VendorConnection, connection_id)
    if conn is None:
        raise HTTPException(status_code=404, detail="Connector not found")
    db.delete(conn)
    db.commit()
    return {"status": "deleted"}


@app.post("/api/v1/webhooks/inbound-email")
def receive_inbound_email(
    payload: InboundEmailPayload,
    db: DbSession,
    x_webhook_secret: str | None = Header(default=None),
) -> dict:
    """Catch forwarded OTP emails, extract email_id + OTP, and complete waiting IndiGo logins."""
    if settings.inbound_email_secret and x_webhook_secret != settings.inbound_email_secret:
        raise HTTPException(status_code=401, detail="Invalid webhook secret")

    otp_code = extract_otp_from_email(payload.subject, payload.text or payload.html)
    if not otp_code:
        raise HTTPException(status_code=422, detail="No OTP code found in email")

    email_id = payload.to.strip().lower()
    now = utc_now()
    otp_row = OtpInbox(
        email_id=email_id,
        sender=payload.sender,
        subject=payload.subject[:300],
        otp_code=otp_code,
        received_at=now,
        expires_at=now + timedelta(minutes=10),
        is_used=False,
    )
    db.add(otp_row)
    db.flush()

    waiting_conns = db.scalars(
        select(VendorConnection).where(
            VendorConnection.otp_email_id == email_id,
            VendorConnection.status == "awaiting_otp",
        )
    ).all()
    completed_ids: list[str] = []
    connector = CONNECTORS["indigo"]
    assert isinstance(connector, IndigoConnector)
    for conn in waiting_conns:
        if _try_complete_connection_with_otp(db, conn, connector):
            completed_ids.append(conn.id)

    db.commit()
    return {
        "status": "caught",
        "email_id": email_id,
        "otp_caught": True,
        "connections_verified": completed_ids,
    }


def _sync_main_pnrs(db: Session, main_conn: VendorConnection) -> tuple[int, int]:
    """Pull upcoming PNRs from the connected main IndiGo account into pnr_watches."""
    session_data = (
        decrypt_secret(main_conn.encrypted_session_data)
        if main_conn.encrypted_session_data
        else None
    )
    pnrs: list[PnrRecord] = CONNECTORS["indigo"].fetch_pnrs(session_data=session_data)

    added = 0
    for record in pnrs:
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
                    airline_code=record.airline_code,
                    origin=record.origin,
                    destination=record.destination,
                    travel_date=record.travel_date,
                    flight_number=record.flight_number,
                    cabin=record.cabin,
                    paid_fare=record.paid_fare,
                )
            )
            added += 1
    db.commit()
    return len(pnrs), added


@app.post("/api/v1/connectors/indigo/sync-pnrs")
def sync_pnrs_from_main_account(db: DbSession) -> dict:
    """Auto-fetch PNRs strictly using the main_pnr account and enroll new watches."""
    main_conn = db.scalar(
        select(VendorConnection).where(
            VendorConnection.vendor_code == "indigo",
            VendorConnection.account_role == "main_pnr",
            VendorConnection.status == "connected",
        )
    )
    if main_conn is None:
        raise HTTPException(
            status_code=409,
            detail="IndiGo Booking & PNR Account is not connected. Connect it on the Suppliers page first.",
        )

    try:
        fetched, added = _sync_main_pnrs(db, main_conn)
    except (httpx.HTTPError, RuntimeError, ValueError) as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return {"fetched": fetched, "newly_enrolled": added}


@app.post("/api/v1/search/flights")
def search_flights(payload: SearchRequest, db: DbSession) -> dict:
    """Meta-search using strictly the secondary search_pricing account (never main_pnr)."""
    pricing_conn = db.scalar(
        select(VendorConnection).where(
            VendorConnection.vendor_code == "indigo",
            VendorConnection.account_role == "search_pricing",
            VendorConnection.status == "connected",
        )
    )
    if pricing_conn is None:
        raise HTTPException(
            status_code=409,
            detail="IndiGo Fare Search Account is not connected. Connect it on the Suppliers page first.",
        )

    session_data = (
        decrypt_secret(pricing_conn.encrypted_session_data)
        if pricing_conn.encrypted_session_data
        else None
    )

    all_offers: list[FlightOffer] = []
    vendor_statuses: list[dict] = []
    for code, connector in CONNECTORS.items():
        try:
            offers = connector.search_flights(
                origin=payload.origin.upper(),
                destination=payload.destination.upper(),
                travel_date=payload.travel_date,
                cabin=payload.cabin,
                session_data=session_data,
            )
            all_offers.extend(offers)
            vendor_statuses.append(
                {
                    "vendor_code": code,
                    "vendor_name": connector.display_name,
                    "status": "ok",
                    "result_count": len(offers),
                }
            )
        except (httpx.HTTPError, RuntimeError, ValueError) as exc:
            vendor_statuses.append(
                {
                    "vendor_code": code,
                    "vendor_name": connector.display_name,
                    "status": "error",
                    "result_count": 0,
                    "error": str(exc),
                }
            )

    all_offers.sort(key=lambda item: item.total_fare)
    return {"vendor_statuses": vendor_statuses, "results": [o.model_dump() for o in all_offers]}


@app.get("/api/v1/pnr-watches")
def list_pnr_watches(db: DbSession) -> list[dict]:
    rows = db.scalars(select(PnrWatch).order_by(desc(PnrWatch.created_at))).all()
    return [
        {
            "id": row.id,
            "pnr": row.pnr,
            "passenger_last_name": row.passenger_last_name,
            "vendor_code": row.vendor_code,
            "origin": row.origin,
            "destination": row.destination,
            "travel_date": str(row.travel_date),
            "flight_number": row.flight_number,
            "cabin": row.cabin,
            "paid_fare": row.paid_fare,
            "estimated_reissue_fee": row.estimated_reissue_fee,
            "min_savings_alert": row.min_savings_alert,
            "last_observed_fare": row.last_observed_fare,
            "status": row.status,
            "interval_minutes": row.interval_minutes,
            "last_checked_at": row.last_checked_at.isoformat() if row.last_checked_at else None,
        }
        for row in rows
    ]


@app.post("/api/v1/pnr-watches", status_code=201)
def create_pnr_watch(payload: PnrWatchCreateRequest, db: DbSession) -> dict:
    watch = PnrWatch(
        pnr=payload.pnr.strip().upper(),
        passenger_last_name=payload.passenger_last_name.strip().upper(),
        vendor_code=payload.vendor_code,
        origin=payload.origin.upper(),
        destination=payload.destination.upper(),
        travel_date=payload.travel_date,
        flight_number=payload.flight_number.strip().upper(),
        cabin=payload.cabin,
        paid_fare=payload.paid_fare,
        estimated_reissue_fee=payload.estimated_reissue_fee,
        min_savings_alert=payload.min_savings_alert,
        interval_minutes=payload.interval_minutes,
        notify_target=payload.notify_target,
    )
    db.add(watch)
    db.commit()
    db.refresh(watch)
    return {"id": watch.id, "pnr": watch.pnr, "status": watch.status}


@app.patch("/api/v1/pnr-watches/{watch_id}/status")
def update_pnr_watch_status(
    watch_id: str, payload: PnrWatchStatusRequest, db: DbSession
) -> dict:
    watch = db.get(PnrWatch, watch_id)
    if watch is None:
        raise HTTPException(status_code=404, detail="PNR watch not found")
    watch.status = payload.status
    db.commit()
    return {"id": watch.id, "status": watch.status}


@app.delete("/api/v1/pnr-watches/{watch_id}")
def delete_pnr_watch(watch_id: str, db: DbSession) -> dict[str, str]:
    watch = db.get(PnrWatch, watch_id)
    if watch is None:
        raise HTTPException(status_code=404, detail="PNR watch not found")
    db.delete(watch)
    db.commit()
    return {"status": "deleted"}


@app.post("/api/v1/pnr-watches/{watch_id}/check")
def check_single_pnr(watch_id: str, db: DbSession) -> dict:
    watch = db.get(PnrWatch, watch_id)
    if watch is None:
        raise HTTPException(status_code=404, detail="PNR watch not found")
    if watch.status != "active":
        raise HTTPException(status_code=409, detail="PNR watch is paused")
    return _run_pnr_watch_check(db, watch)


@app.post("/api/v1/cron/check-pnrs")
def run_due_pnr_checks(
    db: DbSession,
    x_cron_secret: str | None = Header(default=None),
) -> dict:
    """Scheduled endpoint: auto-syncs main_pnr bookings and checks all due PNRs for lower fares."""
    if settings.cron_secret and x_cron_secret != settings.cron_secret:
        raise HTTPException(status_code=401, detail="Invalid cron secret")

    synced_fetched = 0
    synced_new = 0
    sync_error: str | None = None
    main_conn = db.scalar(
        select(VendorConnection).where(
            VendorConnection.vendor_code == "indigo",
            VendorConnection.account_role == "main_pnr",
            VendorConnection.status == "connected",
        )
    )
    if main_conn is not None:
        try:
            synced_fetched, synced_new = _sync_main_pnrs(db, main_conn)
        except (httpx.HTTPError, RuntimeError, ValueError) as exc:
            sync_error = str(exc)

    now = utc_now()
    today = date.today()
    due_watches = db.scalars(
        select(PnrWatch).where(
            PnrWatch.status == "active",
            PnrWatch.next_check_at <= now,
            PnrWatch.travel_date >= today,
        )
    ).all()

    # Club active PNRs by (vendor, origin, destination, travel_date, cabin) -> 1 search per group
    buckets: dict[tuple[str, str, str, date, str], list[PnrWatch]] = {}
    for watch in due_watches:
        key = (
            watch.vendor_code,
            watch.origin.upper(),
            watch.destination.upper(),
            watch.travel_date,
            watch.cabin,
        )
        buckets.setdefault(key, []).append(watch)

    results: list[dict] = []
    for (vendor_code, origin, destination, travel_date, cabin), bucket_watches in buckets.items():
        connector = CONNECTORS.get(vendor_code)
        if connector is None:
            raise HTTPException(status_code=400, detail=f"Unsupported connector: {vendor_code}")

        session_data = _get_search_session_data(db, vendor_code)
        try:
            offers = connector.search_flights(
                origin=origin,
                destination=destination,
                travel_date=travel_date,
                cabin=cabin,
                session_data=session_data,
            )
        except (httpx.HTTPError, RuntimeError, ValueError) as exc:
            err_msg = str(exc)
            for watch in bucket_watches:
                watch.last_checked_at = now
                watch.next_check_at = now + timedelta(minutes=watch.interval_minutes)
                watch.last_error = err_msg
                results.append(
                    {"watch_id": watch.id, "pnr": watch.pnr, "status": "error", "error": err_msg}
                )
            db.commit()
            continue

        for watch in bucket_watches:
            results.append(_evaluate_watch_against_offers(db, watch, offers, now))

    return {
        "synced_fetched": synced_fetched,
        "synced_new": synced_new,
        "sync_error": sync_error,
        "route_date_searches": len(buckets),
        "checked": len(results),
        "results": results,
    }


@app.get("/api/v1/alerts")
def list_alerts(db: DbSession) -> list[dict]:
    rows = db.execute(
        select(AlertLog, PnrWatch.passenger_last_name, PnrWatch.travel_date)
        .join(PnrWatch, AlertLog.pnr_watch_id == PnrWatch.id)
        .order_by(desc(AlertLog.sent_at))
        .limit(100)
    ).all()
    return [
        {
            "id": row.id,
            "pnr": row.pnr,
            "passenger_last_name": pax_name or "",
            "travel_date": str(t_date) if t_date else "",
            "route": row.route,
            "flight_number": row.flight_number,
            "vendor_code": row.vendor_code,
            "old_fare": row.old_fare,
            "new_fare": row.new_fare,
            "net_savings": row.net_savings,
            "channel": row.channel,
            "sent_at": row.sent_at.isoformat(),
        }
        for row, pax_name, t_date in rows
    ]
