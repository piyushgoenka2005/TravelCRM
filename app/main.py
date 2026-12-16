from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta
from typing import Annotated, Literal

import httpx
from fastapi import Depends, FastAPI, Header, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy import desc, select
from sqlalchemy.orm import Session

import app.db as db_module
from app.connectors.base import FlightOffer
from app.connectors.indigo import CONNECTORS, IndigoConnector, extract_otp_from_email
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
    get_db,
    init_db,
    settings,
    utc_now,
)
from app.imap_otp import normalize_app_password, test_gmail_imap
from app.monitor import (
    PortalOtpRequiredError,
    cancel_monitoring_job,
    evaluate_watch_against_offers,
    fetch_live_offers_for_bucket,
    is_portal_connection_usable,
    mark_interrupted_jobs,
    run_monitoring_cycle,
    start_async_monitoring_job,
    sync_ndc_orders_for_conn,
    sync_portal_pnrs_for_conn,
    wait_and_capture_otp,
)


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    with db_module.SessionLocal() as db:
        mark_interrupted_jobs(db)
    yield


app = FastAPI(
    title=settings.app_name,
    version="0.4.0",
    description="API-First IndiGo NDC Price Monitoring & Isolated Agent Portal Fallback",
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


class NdcConnectRequest(BaseModel):
    environment: Literal["sandbox", "production"] = "sandbox"
    agency_code: str = Field("", max_length=60)
    client_id: str = Field(..., min_length=2, max_length=180)
    client_secret: str = Field(..., min_length=1, max_length=250)
    api_key: str | None = Field(default=None, max_length=250)
    base_url: str | None = Field(default=None, max_length=255)


class NdcConnectionOut(BaseModel):
    id: str
    provider: str
    environment: str
    agency_code: str
    client_id: str
    base_url: str
    status: str
    token_expires_at: datetime | None = None
    last_error: str | None = None
    last_verified_at: datetime | None = None
    last_synced_at: datetime | None = None


class ConnectorConnectRequest(BaseModel):
    account_role: Literal["main_pnr", "search_pricing"]
    login_id: str = Field(..., min_length=2, max_length=180)
    password: str = Field(..., min_length=1, max_length=200)
    otp_email_id: str = Field(..., min_length=3, max_length=200)
    imap_app_password: str | None = Field(default=None, max_length=200)


class ConnectorOtpVerifyRequest(BaseModel):
    account_role: Literal["main_pnr", "search_pricing"]
    otp_code: str = Field(..., min_length=4, max_length=12)


class ConnectorRoleRequest(BaseModel):
    account_role: Literal["main_pnr", "search_pricing"]


class ConnectorPublicOut(BaseModel):
    id: str
    vendor_code: str
    account_role: str
    login_id: str
    otp_email_id: str
    imap_auto_otp: bool = False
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
    corporate_code: str | None = Field(default=None, max_length=60)


class PnrWatchCreateRequest(BaseModel):
    pnr: str = Field(..., min_length=4, max_length=24)
    passenger_last_name: str = ""
    vendor_code: str = "indigo"
    origin: str = Field(..., min_length=3, max_length=3)
    destination: str = Field(..., min_length=3, max_length=3)
    travel_date: date
    flight_number: str = Field(..., min_length=2, max_length=24)
    cabin: str = "Economy"
    corporate_code: str | None = None
    is_corporate: bool = False
    fare_family: str | None = None
    fare_basis: str | None = None
    paid_fare: float = Field(..., gt=0)
    estimated_reissue_fee: float = Field(0.0, ge=0)
    min_savings_alert: float = Field(200.0, ge=0)
    interval_minutes: int = Field(480, ge=10, le=1440)
    notify_target: str | None = None


class PnrWatchStatusRequest(BaseModel):
    status: Literal["active", "paused"]


class AsyncCheckRequest(BaseModel):
    enforce_due: bool = False
    include_sync: bool = False
    resume_job_id: str | None = None


def _serialize_job(r: JobRun) -> dict:
    otp_challenge = None
    if r.status == "awaiting_otp" and r.otp_account_role and r.otp_email_id:
        otp_challenge = {
            "account_role": r.otp_account_role,
            "otp_email_id": r.otp_email_id,
            "login_id": r.otp_login_id or "IndiGo",
            "message": r.error_summary or f"Enter OTP sent to {r.otp_email_id}",
        }
    return {
        "id": r.id,
        "job_type": r.job_type,
        "trigger": r.trigger,
        "status": r.status,
        "items_total": r.items_total,
        "items_succeeded": r.items_succeeded,
        "items_failed": r.items_failed,
        "route_date_searches": r.route_date_searches,
        "buckets_total": r.buckets_total,
        "buckets_completed": r.buckets_completed,
        "current_step": r.current_step,
        "cancel_requested": r.cancel_requested,
        "error_summary": r.error_summary,
        "otp_challenge": otp_challenge,
        "started_at": r.started_at.isoformat(),
        "finished_at": r.finished_at.isoformat() if r.finished_at else None,
    }


def _serialize_ndc_connection(conn: NdcConnection) -> NdcConnectionOut:
    return NdcConnectionOut(
        id=conn.id,
        provider=conn.provider,
        environment=conn.environment,
        agency_code=conn.agency_code,
        client_id=conn.client_id,
        base_url=conn.base_url,
        status=conn.status,
        token_expires_at=conn.token_expires_at,
        last_error=conn.last_error,
        last_verified_at=conn.last_verified_at,
        last_synced_at=conn.last_synced_at,
    )


def _serialize_connection(conn: VendorConnection) -> ConnectorPublicOut:
    return ConnectorPublicOut(
        id=conn.id,
        vendor_code=conn.vendor_code,
        account_role=conn.account_role,
        login_id=conn.login_id,
        otp_email_id=conn.otp_email_id,
        imap_auto_otp=bool(conn.encrypted_imap_app_password),
        status=conn.status,
        last_error=conn.last_error,
        last_verified_at=conn.last_verified_at,
    )


def _verify_and_activate_connection(
    conn: VendorConnection, connector: IndigoConnector, otp_code: str
) -> bool:
    """Verify credentials + OTP against Agent Portal connector and save encrypted session."""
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


def _otp_required_response(exc: PortalOtpRequiredError) -> JSONResponse:
    return JSONResponse(
        status_code=409,
        content={
            "detail": str(exc),
            "otp_required": True,
            "account_role": exc.account_role,
            "otp_email_id": exc.otp_email_id,
            "login_id": exc.login_id,
        },
    )


def _ensure_any_fare_source_connected(db: Session) -> None:
    ndc_conn = db.scalar(
        select(NdcConnection).where(
            NdcConnection.provider == "indigo_ndc",
            NdcConnection.status == "connected",
        )
    )
    if ndc_conn is not None and settings.ndc_monitoring_enabled:
        return
    if settings.portal_fallback_enabled:
        for role in ("search_pricing", "main_pnr"):
            portal_conn = db.scalar(
                select(VendorConnection).where(
                    VendorConnection.vendor_code == "indigo",
                    VendorConnection.account_role == role,
                )
            )
            if is_portal_connection_usable(portal_conn):
                return
    raise HTTPException(
        status_code=409,
        detail=(
            "No IndiGo fare source is connected. Connect IndiGo NDC API "
            "(or Agent Portal Fallback) on the Suppliers page first."
        ),
    )


@app.get("/")
def root() -> dict[str, str]:
    return {"service": settings.app_name, "docs": "/docs", "health": "/api/v1/health"}


@app.get("/api/v1/health")
def health() -> dict[str, str]:
    return {
        "status": "ok",
        "app": settings.app_name,
        "ndc_mode": settings.ndc_mode,
        "portal_mode": settings.indigo_mode,
    }


# ==================== PRIMARY: INDIGO NDC API ENDPOINTS ====================


@app.get("/api/v1/connectors/ndc", response_model=list[NdcConnectionOut])
def list_ndc_connections(db: DbSession) -> list[NdcConnectionOut]:
    rows = db.scalars(select(NdcConnection).order_by(desc(NdcConnection.updated_at))).all()
    return [_serialize_ndc_connection(row) for row in rows]


@app.post("/api/v1/connectors/ndc/connect", response_model=NdcConnectionOut)
def connect_indigo_ndc(payload: NdcConnectRequest, db: DbSession) -> NdcConnectionOut:
    """Authorize & store IndiGo NDC API credentials with automatic OAuth token management."""
    base_url = (payload.base_url or settings.ndc_base_url).strip()
    existing = db.scalar(
        select(NdcConnection).where(
            NdcConnection.provider == "indigo_ndc",
            NdcConnection.environment == payload.environment,
        )
    )
    if existing is None:
        conn = NdcConnection(
            provider="indigo_ndc",
            environment=payload.environment,
            agency_code=payload.agency_code.strip().upper(),
            client_id=payload.client_id.strip(),
            encrypted_client_secret=encrypt_secret(payload.client_secret),
            encrypted_api_key=encrypt_secret(payload.api_key.strip()) if payload.api_key else None,
            base_url=base_url,
            status="disconnected",
        )
        db.add(conn)
    else:
        conn = existing
        conn.agency_code = payload.agency_code.strip().upper()
        conn.client_id = payload.client_id.strip()
        conn.encrypted_client_secret = encrypt_secret(payload.client_secret)
        if payload.api_key is not None:
            conn.encrypted_api_key = (
                encrypt_secret(payload.api_key.strip()) if payload.api_key.strip() else None
            )
        conn.base_url = base_url
        conn.encrypted_access_token = None
        conn.token_expires_at = None
        conn.last_error = None

    db.flush()
    try:
        ndc_connector.ensure_valid_token(conn)
    except (httpx.HTTPError, RuntimeError, ValueError) as exc:
        conn.status = "error"
        conn.last_error = str(exc)

    db.commit()
    db.refresh(conn)
    return _serialize_ndc_connection(conn)


@app.post("/api/v1/connectors/ndc/sync-pnrs")
def sync_pnrs_via_ndc(db: DbSession) -> dict:
    """Import active PNRs via authorized IndiGo NDC API (strictly separate from Portal OTP)."""
    ndc_conn = db.scalar(
        select(NdcConnection)
        .where(NdcConnection.provider == "indigo_ndc", NdcConnection.status == "connected")
        .order_by(desc(NdcConnection.updated_at))
    )
    if ndc_conn is None:
        raise HTTPException(
            status_code=409,
            detail="IndiGo NDC API is not connected. Configure NDC credentials on Suppliers first.",
        )

    job = JobRun(job_type="pnr_sync", trigger="manual", status="running", started_at=utc_now())
    db.add(job)
    db.commit()
    db.refresh(job)

    try:
        fetched, added = sync_ndc_orders_for_conn(db, ndc_conn)
        job.items_total = fetched
        job.items_succeeded = fetched
        job.status = "completed"
        job.finished_at = utc_now()
        db.commit()
        return {"fetched": fetched, "newly_enrolled": added, "job_id": job.id}
    except (httpx.HTTPError, RuntimeError, ValueError) as exc:
        job.items_failed = 1
        job.status = "failed"
        job.error_summary = str(exc)
        job.finished_at = utc_now()
        db.commit()
        raise HTTPException(status_code=503, detail=str(exc)) from exc


# ==================== FALLBACK: AGENT PORTAL PLAYWRIGHT + OTP ====================


@app.get("/api/v1/connectors", response_model=list[ConnectorPublicOut])
def list_connectors(db: DbSession) -> list[ConnectorPublicOut]:
    rows = db.scalars(select(VendorConnection).order_by(VendorConnection.account_role)).all()
    return [_serialize_connection(row) for row in rows]


@app.post("/api/v1/connectors/indigo/connect", response_model=ConnectorPublicOut)
def connect_indigo(
    payload: ConnectorConnectRequest, db: DbSession
) -> ConnectorPublicOut:
    """Save Agent Portal credentials + optional Gmail App Password and start OTP login."""
    email_norm = payload.otp_email_id.strip().lower()
    cleaned_imap = normalize_app_password(payload.imap_app_password or "")
    if cleaned_imap and settings.indigo_mode != "fixture":
        try:
            test_gmail_imap(email_norm, cleaned_imap)
        except (RuntimeError, ValueError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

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
            encrypted_imap_app_password=encrypt_secret(cleaned_imap) if cleaned_imap else None,
            status="awaiting_otp",
        )
        db.add(conn)
    else:
        conn = existing
        conn.login_id = payload.login_id.strip()
        conn.encrypted_password = encrypt_secret(payload.password)
        conn.otp_email_id = email_norm
        if cleaned_imap:
            conn.encrypted_imap_app_password = encrypt_secret(cleaned_imap)
        conn.status = "awaiting_otp"
        conn.last_error = None

    db.flush()
    connector = CONNECTORS["indigo"]
    assert isinstance(connector, IndigoConnector)
    started_at = utc_now()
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
            completed = _try_complete_connection_with_otp(db, conn, connector)
            if not completed and conn.encrypted_imap_app_password and settings.indigo_mode != "fixture":
                captured_code = wait_and_capture_otp(
                    db, conn, started_at=started_at, max_wait_seconds=32
                )
                if captured_code:
                    _verify_and_activate_connection(conn, connector, captured_code)

    db.commit()
    db.refresh(conn)
    return _serialize_connection(conn)


@app.post("/api/v1/connectors/indigo/retrigger-otp", response_model=ConnectorPublicOut)
def retrigger_indigo_otp(
    payload: ConnectorRoleRequest, db: DbSession
) -> ConnectorPublicOut:
    """Re-submit saved portal credentials to send a fresh OTP without re-typing password."""
    conn = db.scalar(
        select(VendorConnection).where(
            VendorConnection.vendor_code == "indigo",
            VendorConnection.account_role == payload.account_role,
        )
    )
    if conn is None:
        raise HTTPException(
            status_code=404,
            detail="No saved IndiGo credentials found. Configure them on Suppliers first.",
        )

    connector = CONNECTORS["indigo"]
    assert isinstance(connector, IndigoConnector)
    password = decrypt_secret(conn.encrypted_password)
    try:
        login_status, session_json, err_msg = connector.start_login(
            account_role=conn.account_role,
            login_id=conn.login_id,
            password=password,
        )
    except (httpx.HTTPError, RuntimeError, ValueError) as exc:
        conn.status = "error"
        conn.last_error = str(exc)
        db.commit()
        raise HTTPException(status_code=503, detail=str(exc)) from exc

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
        conn.last_error = f"OTP sent to {conn.otp_email_id}."

    db.commit()
    db.refresh(conn)
    return _serialize_connection(conn)


@app.post("/api/v1/connectors/indigo/verify-otp", response_model=ConnectorPublicOut)
def verify_indigo_otp_manually(
    payload: ConnectorOtpVerifyRequest, db: DbSession
) -> ConnectorPublicOut:
    """Verify an Agent Portal fallback connection using a manually entered OTP code."""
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
    """Catch forwarded OTP emails and complete waiting Agent Portal fallback connections."""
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


@app.post("/api/v1/connectors/indigo/sync-pnrs")
def sync_pnrs_from_main_account(db: DbSession) -> dict:
    """Fallback ingestion: auto-fetch PNRs using Agent Portal main_pnr Playwright account."""
    main_conn = db.scalar(
        select(VendorConnection).where(
            VendorConnection.vendor_code == "indigo",
            VendorConnection.account_role == "main_pnr",
        )
    )
    if main_conn is None or not is_portal_connection_usable(main_conn):
        raise HTTPException(
            status_code=409,
            detail="IndiGo Booking & PNR Account is not connected. Connect it on Suppliers first.",
        )

    try:
        fetched, added = sync_portal_pnrs_for_conn(db, main_conn)
    except PortalOtpRequiredError as exc:
        return _otp_required_response(exc)
    except (httpx.HTTPError, RuntimeError, ValueError) as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return {"fetched": fetched, "newly_enrolled": added}


# ==================== SEARCH, PRICE WATCH & MONITORING ====================


@app.post("/api/v1/search/flights")
def search_flights(payload: SearchRequest, db: DbSession) -> dict:
    """Live fare lookup via IndiGo NDC API first, falling back to Portal search_pricing."""
    _ensure_any_fare_source_connected(db)
    all_offers: list[FlightOffer] = []
    vendor_statuses: list[dict] = []

    try:
        offers = fetch_live_offers_for_bucket(
            db,
            origin=payload.origin.upper(),
            destination=payload.destination.upper(),
            travel_date=payload.travel_date,
            cabin=payload.cabin,
            corporate_code=payload.corporate_code,
        )
        all_offers.extend(offers)
        vendor_name = offers[0].vendor_name if offers else "IndiGo"
        vendor_code = offers[0].vendor_code if offers else "indigo_ndc"
        vendor_statuses.append(
            {
                "vendor_code": vendor_code,
                "vendor_name": vendor_name,
                "status": "ok",
                "result_count": len(offers),
            }
        )
    except PortalOtpRequiredError as exc:
        return _otp_required_response(exc)
    except (httpx.HTTPError, RuntimeError, ValueError) as exc:
        vendor_statuses.append(
            {
                "vendor_code": "indigo",
                "vendor_name": "IndiGo",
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
            "source_channel": row.source_channel,
            "origin": row.origin,
            "destination": row.destination,
            "travel_date": str(row.travel_date),
            "flight_number": row.flight_number,
            "cabin": row.cabin,
            "fare_family": row.fare_family,
            "fare_basis": row.fare_basis,
            "corporate_code": row.corporate_code,
            "is_corporate": row.is_corporate,
            "pax_count": row.pax_count,
            "paid_fare": row.paid_fare,
            "estimated_reissue_fee": row.estimated_reissue_fee,
            "min_savings_alert": row.min_savings_alert,
            "last_observed_fare": row.last_observed_fare,
            "status": row.status,
            "interval_minutes": row.interval_minutes,
            "last_checked_at": row.last_checked_at.isoformat() if row.last_checked_at else None,
            "next_check_at": row.next_check_at.isoformat() if row.next_check_at else None,
            "last_error": row.last_error,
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
        corporate_code=payload.corporate_code.strip().upper() if payload.corporate_code else None,
        is_corporate=payload.is_corporate or bool(payload.corporate_code),
        fare_family=payload.fare_family,
        fare_basis=payload.fare_basis,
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


@app.get("/api/v1/pnr-watches/{watch_id}/fare-history")
def get_pnr_fare_history(watch_id: str, db: DbSession) -> list[dict]:
    watch = db.get(PnrWatch, watch_id)
    if watch is None:
        raise HTTPException(status_code=404, detail="PNR watch not found")
    rows = db.scalars(
        select(FareHistory)
        .where(FareHistory.pnr_watch_id == watch_id)
        .order_by(desc(FareHistory.checked_at))
        .limit(100)
    ).all()
    return [
        {
            "id": r.id,
            "observed_fare": r.observed_fare,
            "fare_family": r.fare_family,
            "fare_basis": r.fare_basis,
            "is_corporate": r.is_corporate,
            "price_difference": r.price_difference,
            "checked_at": r.checked_at.isoformat(),
        }
        for r in rows
    ]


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
    _ensure_any_fare_source_connected(db)
    now = utc_now()
    try:
        offers = fetch_live_offers_for_bucket(
            db,
            origin=watch.origin,
            destination=watch.destination,
            travel_date=watch.travel_date,
            cabin=watch.cabin,
            corporate_code=watch.corporate_code,
        )
    except PortalOtpRequiredError as exc:
        return _otp_required_response(exc)
    except (httpx.HTTPError, RuntimeError, ValueError) as exc:
        watch.last_checked_at = now
        watch.last_error = str(exc)
        db.commit()
        return {"watch_id": watch.id, "pnr": watch.pnr, "status": "error", "error": str(exc)}
    return evaluate_watch_against_offers(db, watch, offers, now)


@app.post("/api/v1/cron/check-pnrs")
def run_due_pnr_checks(
    db: DbSession,
    enforce_due: bool = Query(default=True),
    x_cron_secret: str | None = Header(default=None),
) -> dict:
    """Scheduled 3x daily IST (or manual force) endpoint: syncs PNRs and checks comparable fares."""
    if settings.cron_secret and x_cron_secret != settings.cron_secret:
        raise HTTPException(status_code=401, detail="Invalid cron secret")
    try:
        return run_monitoring_cycle(
            db, trigger="cron" if enforce_due else "manual", enforce_due=enforce_due
        )
    except PortalOtpRequiredError as exc:
        return _otp_required_response(exc)


@app.post("/api/v1/price-watch/run-async", status_code=202)
def start_price_watch_async(
    db: DbSession,
    payload: AsyncCheckRequest | None = None,
) -> dict:
    """Start (or resume) a non-blocking background price check job with live progress."""
    _ensure_any_fare_source_connected(db)
    opts = payload or AsyncCheckRequest()
    job = start_async_monitoring_job(
        db,
        enforce_due=opts.enforce_due,
        include_sync=opts.include_sync,
        resume_job_id=opts.resume_job_id,
    )
    return _serialize_job(job)


@app.get("/api/v1/jobs")
def list_job_runs(db: DbSession) -> list[dict]:
    rows = db.scalars(select(JobRun).order_by(desc(JobRun.started_at)).limit(25)).all()
    return [_serialize_job(r) for r in rows]


@app.get("/api/v1/jobs/{job_id}")
def get_job_run(job_id: str, db: DbSession) -> dict:
    job = db.get(JobRun, job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    return _serialize_job(job)


@app.post("/api/v1/jobs/{job_id}/cancel")
def cancel_job_run(job_id: str, db: DbSession) -> dict:
    job = cancel_monitoring_job(db, job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    return _serialize_job(job)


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
            "is_corporate": row.is_corporate,
            "corporate_code": row.corporate_code,
            "old_fare": row.old_fare,
            "new_fare": row.new_fare,
            "price_difference": row.net_savings,
            "net_savings": row.net_savings,
            "channel": row.channel,
            "checked_at": (row.checked_at or row.sent_at).isoformat(),
            "sent_at": row.sent_at.isoformat(),
        }
        for row, pax_name, t_date in rows
    ]
