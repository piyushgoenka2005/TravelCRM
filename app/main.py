import uuid
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta
from typing import Annotated, Literal
from urllib.parse import urlsplit

import httpx
from fastapi import Depends, FastAPI, Header, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy import desc, select
from sqlalchemy.orm import Session

import app.db as db_module
from app.connectors.base import FlightOffer
from app.connectors.indigo import (
    CONNECTORS,
    IndigoConnector,
    actor_context,
    analyze_transaction_report_csv,
    extract_otp_from_email,
    parse_proxy_config,
)
from app.connectors.indigo_guard import (
    CircuitOpenError,
    RequestPriority,
    get_supplier_guard,
    indigo_guard,
)
from app.connectors.indigo_ndc import ndc_connector
from app.db import (
    AgencyTenant,
    AlertLog,
    FareHistory,
    JobRun,
    NdcConnection,
    OtpInbox,
    PnrWatch,
    PriceWatch,
    PriceWatchSnapshot,
    VendorConnection,
    decrypt_secret,
    encrypt_secret,
    ensure_default_tenant,
    get_db,
    init_db,
    settings,
    utc_now,
)
from app.imap_otp import normalize_app_password, test_gmail_imap
from app.monitor import (
    CLOSED_WATCH_STATUSES,
    PortalOtpRequiredError,
    apply_transaction_report,
    cancel_monitoring_job,
    classify_watch_failure,
    deduplicate_price_watch_rows,
    ensure_price_watch_for_pnr_record,
    evaluate_price_watch_against_offers,
    evaluate_watch_against_offers,
    fetch_live_offers_for_bucket,
    is_portal_connection_usable,
    mark_interrupted_jobs,
    record_price_watch_failure,
    run_monitoring_cycle,
    run_scheduler_tick,
    run_session_keepalive_pass,
    start_async_monitoring_job,
    sync_ndc_orders_for_conn,
    sync_portal_report_for_conn,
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
    proxy_url: str | None = Field(default=None, max_length=400)


class ConnectorOtpVerifyRequest(BaseModel):
    account_role: Literal["main_pnr", "search_pricing"]
    otp_code: str = Field(..., min_length=4, max_length=12)


class ConnectorRoleRequest(BaseModel):
    account_role: Literal["main_pnr", "search_pricing"]


class ConnectorPublicOut(BaseModel):
    id: str
    vendor_code: str
    tenant_id: str = "default_agency"
    account_role: str
    login_id: str
    otp_email_id: str
    imap_auto_otp: bool = False
    has_proxy: bool = False
    proxy_masked: str | None = None
    otp_challenge_id: str | None = None
    otp_challenge_expires_at: datetime | None = None
    last_keepalive_at: datetime | None = None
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
    flight_number: str | None = Field(default=None, min_length=2, max_length=24)
    pax_count: int = Field(default=1, ge=1, le=9)


class TransactionReportImportRequest(BaseModel):
    """Raw text of an IndiGo Agent Portal Transaction Report CSV (My Report -> Download)."""

    csv_text: str = Field(..., min_length=20, max_length=20_000_000)


class PriceWatchReviewRequest(BaseModel):
    """Pilot check of a price-drop result against IndiGo by agency staff."""

    verdict: Literal["confirmed", "wrong_alert", "clear"]
    note: str | None = Field(default=None, max_length=1000)


class PnrWatchCreateRequest(BaseModel):
    pnr: str = Field(..., min_length=4, max_length=24)
    passenger_last_name: str = ""
    vendor_code: str = "indigo"
    origin: str = Field(..., min_length=3, max_length=3)
    destination: str = Field(..., min_length=3, max_length=3)
    travel_date: date
    flight_number: str = Field(..., min_length=2, max_length=24)
    pax_count: int = Field(default=1, ge=1, le=9)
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


class TenantConfigPatchRequest(BaseModel):
    price_watch_enabled: bool | None = None
    subscription_status: Literal["active", "past_due", "unpaid", "trial"] | None = None
    default_min_savings_amount: int | None = Field(default=None, ge=0)
    default_min_savings_pct: float | None = Field(default=None, ge=0.0, le=50.0)


class SaaSPriceWatchCreateRequest(BaseModel):
    booking_ref: str | None = Field(default=None, max_length=64)
    service_type: Literal["flight", "hotel"] = "flight"
    supplier_code: str = Field(default="indigo_6e", min_length=2, max_length=40)
    pnr: str = Field(..., min_length=4, max_length=24)
    passenger_last_name: str = ""
    flight_number: str = Field(default="", max_length=24)
    origin: str = Field(..., min_length=3, max_length=8)
    destination: str = Field(..., min_length=3, max_length=8)
    depart_at: datetime
    arrive_at: datetime | None = None
    cabin_class: str = "Economy"
    corporate_code: str | None = None
    is_corporate: bool = False
    pax_count: int = Field(default=1, ge=1, le=9)
    booked_amount: int = Field(..., gt=0)
    currency: str = Field(default="INR", min_length=3, max_length=8)


class SaaSPriceWatchStatusRequest(BaseModel):
    action: Literal["active", "paused", "resolve"]


def _serialize_tenant(t: AgencyTenant) -> dict:
    return {
        "id": t.id,
        "slug": t.slug,
        "name": t.name,
        "price_watch_enabled": t.price_watch_enabled,
        "subscription_status": t.subscription_status,
        "default_min_savings_amount": t.default_min_savings_amount,
        "default_min_savings_pct": t.default_min_savings_pct,
    }


def _serialize_price_watch(pw: PriceWatch) -> dict:
    return {
        "id": pw.id,
        "tenant_id": pw.tenant_id,
        "booking_id": pw.booking_id,
        "booking_ref": pw.booking_ref,
        "service_type": pw.service_type,
        "supplier_code": pw.supplier_code,
        "pnr": pw.pnr,
        "passenger_last_name": pw.passenger_last_name,
        "flight_number": pw.flight_number,
        "origin": pw.origin,
        "destination": pw.destination,
        "depart_at": pw.depart_at.isoformat(),
        "arrive_at": pw.arrive_at.isoformat() if pw.arrive_at else None,
        "cabin_class": pw.cabin_class,
        "corporate_code": pw.corporate_code,
        "is_corporate": pw.is_corporate,
        "pax_count": pw.pax_count,
        "product_class": pw.product_class,
        "booked_fare_estimated": pw.booked_fare_estimated,
        "review_verdict": pw.review_verdict,
        "review_note": pw.review_note,
        "reviewed_at": pw.reviewed_at.isoformat() if pw.reviewed_at else None,
        "booked_amount": pw.booked_amount,
        "currency": pw.currency,
        "status": pw.status,
        "current_amount": pw.current_amount,
        "price_delta": pw.price_delta,
        "last_checked_at": pw.last_checked_at.isoformat() if pw.last_checked_at else None,
        "next_check_at": pw.next_check_at.isoformat() if pw.next_check_at else None,
        "consecutive_failures": pw.consecutive_failures,
        "failure_code": pw.failure_code,
        "failure_reason": pw.failure_reason,
        "created_at": pw.created_at.isoformat(),
    }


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


def _mask_proxy_url(raw_proxy_url: str | None) -> str | None:
    if not raw_proxy_url:
        return None
    try:
        parsed = urlsplit(raw_proxy_url)
        host = parsed.hostname or ""
        port = f":{parsed.port}" if parsed.port else ""
        auth = "***@" if parsed.username else ""
        return f"{parsed.scheme or 'http'}://{auth}{host}{port}"
    except ValueError:
        return "configured"


def _serialize_connection(conn: VendorConnection) -> ConnectorPublicOut:
    proxy_masked = None
    if conn.encrypted_proxy_url:
        try:
            proxy_masked = _mask_proxy_url(decrypt_secret(conn.encrypted_proxy_url))
        except Exception:  # noqa: BLE001
            proxy_masked = "configured"
    return ConnectorPublicOut(
        id=conn.id,
        vendor_code=conn.vendor_code,
        tenant_id=conn.tenant_id or "default_agency",
        account_role=conn.account_role,
        login_id=conn.login_id,
        otp_email_id=conn.otp_email_id,
        imap_auto_otp=bool(conn.encrypted_imap_app_password),
        has_proxy=bool(conn.encrypted_proxy_url),
        proxy_masked=proxy_masked,
        otp_challenge_id=conn.otp_challenge_id,
        otp_challenge_expires_at=conn.otp_challenge_expires_at,
        last_keepalive_at=conn.last_keepalive_at,
        status=conn.status,
        last_error=conn.last_error,
        last_verified_at=conn.last_verified_at,
    )


def _verify_and_activate_connection(
    conn: VendorConnection, connector: IndigoConnector, otp_code: str
) -> bool:
    """Verify credentials + OTP against Agent Portal connector and save encrypted session."""
    password = decrypt_secret(conn.encrypted_password)
    proxy_url = decrypt_secret(conn.encrypted_proxy_url) if conn.encrypted_proxy_url else None
    with actor_context(tenant_id=conn.tenant_id or "default_agency", proxy_url=proxy_url):
        try:
            session_json = connector.verify_login_with_otp(
                login_id=conn.login_id,
                password=password,
                otp_code=otp_code,
                account_role=conn.account_role,
            )
        except CircuitOpenError as exc:
            conn.last_error = str(exc)
            return False
        except (httpx.HTTPError, RuntimeError, ValueError) as exc:
            conn.status = "error"
            conn.last_error = str(exc)
            return False
    conn.encrypted_session_data = encrypt_secret(session_json)
    conn.status = "connected"
    conn.otp_challenge_id = None
    conn.otp_challenge_expires_at = None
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
            "failure_code": "OTP_REQUIRED",
            "challenge_id": exc.challenge_id,
            "expires_at": exc.expires_at.isoformat() if exc.expires_at else None,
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
    if payload.account_role == "main_pnr" and not settings.indigo_main_account_automation:
        raise HTTPException(status_code=409, detail=MAIN_ACCOUNT_MANUAL_DETAIL)
    email_norm = payload.otp_email_id.strip().lower()
    cleaned_imap = normalize_app_password(payload.imap_app_password or "")
    cleaned_proxy = (payload.proxy_url or "").strip()
    if cleaned_proxy:
        try:
            parse_proxy_config(cleaned_proxy)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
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
            tenant_id=ensure_default_tenant(db).id,
            account_role=payload.account_role,
            login_id=payload.login_id.strip(),
            encrypted_password=encrypt_secret(payload.password),
            otp_email_id=email_norm,
            encrypted_imap_app_password=encrypt_secret(cleaned_imap) if cleaned_imap else None,
            encrypted_proxy_url=encrypt_secret(cleaned_proxy) if cleaned_proxy else None,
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
        if payload.proxy_url is not None:
            conn.encrypted_proxy_url = encrypt_secret(cleaned_proxy) if cleaned_proxy else None
        conn.status = "awaiting_otp"
        conn.last_error = None

    db.flush()
    connector = CONNECTORS["indigo"]
    assert isinstance(connector, IndigoConnector)
    started_at = utc_now()
    proxy_for_conn = decrypt_secret(conn.encrypted_proxy_url) if conn.encrypted_proxy_url else None
    with actor_context(tenant_id=conn.tenant_id or "default_agency", proxy_url=proxy_for_conn):
        try:
            login_status, session_json, err_msg = connector.start_login(
                account_role=conn.account_role,
                login_id=conn.login_id,
                password=payload.password,
            )
        except CircuitOpenError as exc:
            db.rollback()
            raise HTTPException(status_code=429, detail=str(exc)) from exc
        except (httpx.HTTPError, RuntimeError, ValueError) as exc:
            conn.status = "error"
            conn.otp_challenge_id = None
            conn.otp_challenge_expires_at = None
            conn.last_error = str(exc)
        else:
            if login_status == "connected" and session_json:
                conn.encrypted_session_data = encrypt_secret(session_json)
                conn.status = "connected"
                conn.otp_challenge_id = None
                conn.otp_challenge_expires_at = None
                conn.last_error = None
                conn.last_verified_at = utc_now()
            elif login_status == "error":
                conn.status = "error"
                conn.otp_challenge_id = None
                conn.otp_challenge_expires_at = None
                conn.last_error = err_msg or "IndiGo login failed."
            else:
                conn.status = "awaiting_otp"
                conn.otp_challenge_id = uuid.uuid4().hex[:16]
                conn.otp_challenge_expires_at = utc_now() + timedelta(seconds=180)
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
    proxy_for_conn = decrypt_secret(conn.encrypted_proxy_url) if conn.encrypted_proxy_url else None
    with actor_context(tenant_id=conn.tenant_id or "default_agency", proxy_url=proxy_for_conn):
        try:
            login_status, session_json, err_msg = connector.start_login(
                account_role=conn.account_role,
                login_id=conn.login_id,
                password=password,
            )
        except CircuitOpenError as exc:
            db.rollback()
            raise HTTPException(status_code=429, detail=str(exc)) from exc
        except (httpx.HTTPError, RuntimeError, ValueError) as exc:
            conn.status = "error"
            conn.otp_challenge_id = None
            conn.otp_challenge_expires_at = None
            conn.last_error = str(exc)
            db.commit()
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    if login_status == "connected" and session_json:
        conn.encrypted_session_data = encrypt_secret(session_json)
        conn.status = "connected"
        conn.otp_challenge_id = None
        conn.otp_challenge_expires_at = None
        conn.last_error = None
        conn.last_verified_at = utc_now()
    elif login_status == "error":
        conn.status = "error"
        conn.otp_challenge_id = None
        conn.otp_challenge_expires_at = None
        conn.last_error = err_msg or "IndiGo login failed."
    else:
        conn.status = "awaiting_otp"
        conn.otp_challenge_id = uuid.uuid4().hex[:16]
        conn.otp_challenge_expires_at = utc_now() + timedelta(seconds=180)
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


@app.get("/api/v1/connectors/indigo/guard-status")
def get_indigo_guard_status() -> dict:
    """Return live server-side IndiGo session isolation, rate-limiter, and circuit-breaker state."""
    return indigo_guard.snapshot()


@app.post("/api/v1/connectors/indigo/reset-cooldown")
def reset_indigo_cooldown() -> dict:
    """Clear the server-side IndiGo anti-block circuit breaker cooldown manually."""
    indigo_guard.circuit_breaker.reset_manual()
    indigo_guard.set_status("idle", "Cooldown manually cleared by operator.")
    return indigo_guard.snapshot()


class DiagnosticCaptureToggleRequest(BaseModel):
    enabled: bool = True


@app.get("/api/v1/connectors/indigo/search-template")
def get_indigo_search_templates() -> dict:
    """Return captured sanitized flight-search request templates per IndiGo host."""
    return {
        "diagnostic_capture_enabled": indigo_guard.is_diagnostic_capture_enabled(),
        "templates": indigo_guard.list_search_templates(),
    }


@app.post("/api/v1/connectors/indigo/capture-search-template")
def toggle_indigo_search_capture(payload: DiagnosticCaptureToggleRequest) -> dict:
    """Enable/disable one-time diagnostic capture of live IndiGo flight search requests."""
    snap = indigo_guard.set_diagnostic_capture(payload.enabled)
    return {
        "diagnostic_capture_enabled": indigo_guard.is_diagnostic_capture_enabled(),
        "templates": indigo_guard.list_search_templates(),
        "guard": snap,
    }


@app.post("/api/v1/connectors/indigo/keepalive")
def trigger_indigo_keepalive(db: DbSession) -> dict:
    """Ping idle connected IndiGo portal sessions to keep session cookies fresh."""
    outcomes = run_session_keepalive_pass(db, force=True)
    return {"outcomes": outcomes, "guard": indigo_guard.snapshot()}


class ManageBookingInspectRequest(BaseModel):
    pnr: str = Field(..., min_length=4, max_length=12)
    last_name: str = Field(..., min_length=1, max_length=100)
    account_role: Literal["main_pnr", "search_pricing"] = "main_pnr"


@app.post("/api/v1/connectors/indigo/manage-booking")
def inspect_indigo_manage_booking(payload: ManageBookingInspectRequest) -> dict:
    """Open IndiGo Edit-Booking via server Playwright relay under LIVE_USER priority."""
    connector = CONNECTORS["indigo"]
    assert isinstance(connector, IndigoConnector)
    try:
        with indigo_guard.priority_scope(RequestPriority.LIVE_USER):
            result = connector.inspect_manage_booking(
                pnr=payload.pnr,
                last_name=payload.last_name,
                account_role=payload.account_role,
            )
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return {"result": result, "guard": indigo_guard.snapshot()}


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
    if not settings.indigo_main_account_automation:
        raise HTTPException(status_code=409, detail=MAIN_ACCOUNT_MANUAL_DETAIL)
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
        return sync_portal_report_for_conn(db, main_conn)
    except PortalOtpRequiredError as exc:
        return _otp_required_response(exc)
    except (httpx.HTTPError, RuntimeError, ValueError) as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


MAIN_ACCOUNT_MANUAL_DETAIL = (
    "The main booking account is not automated: IndiGo refuses logins from the automated browser. Download the Transaction Report (Agent Portal -> My Report) in your normal Chrome; the app imports it from Downloads automatically."
)


@app.get("/api/v1/connectors/indigo/report-inbox")
def report_inbox_status() -> dict:
    """Where downloaded Transaction Reports are picked up from, and the last import."""
    from app.report_inbox import get_status

    return {**get_status(), "main_account_automation": settings.indigo_main_account_automation}


@app.post("/api/v1/connectors/indigo/import-transaction-report")
def import_transaction_report(payload: TransactionReportImportRequest, db: DbSession) -> dict:
    """Manual path: enrol PNRs from a Transaction Report CSV downloaded by agency staff.

    Needs no IndiGo session at all, so it carries no risk to the main booking account.
    """
    summary = analyze_transaction_report_csv(payload.csv_text)
    if not summary.is_transaction_report:
        raise HTTPException(
            status_code=422,
            detail="This file is not an IndiGo Transaction Report (no RecordLocator column).",
        )
    return apply_transaction_report(db, summary)


# ==================== SEARCH, PRICE WATCH & MONITORING ====================


@app.post("/api/v1/search/flights")
def search_flights(payload: SearchRequest, db: DbSession) -> dict:
    """Search IndiGo fares publicly, using configured NDC credentials when available."""
    all_offers: list[FlightOffer] = []
    vendor_statuses: list[dict] = []

    try:
        with indigo_guard.priority_scope(RequestPriority.LIVE_USER):
            offers = fetch_live_offers_for_bucket(
                db,
                origin=payload.origin.upper(),
                destination=payload.destination.upper(),
                travel_date=payload.travel_date,
                cabin=payload.cabin,
                corporate_code=payload.corporate_code,
                flight_number=payload.flight_number,
                passenger_count=payload.pax_count,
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
        pax_count=payload.pax_count,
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
    tenant = ensure_default_tenant(db)
    db.add(watch)
    ensure_price_watch_for_pnr_record(
        db,
        tenant=tenant,
        pnr=watch.pnr,
        passenger_last_name=watch.passenger_last_name,
        supplier_code=watch.vendor_code,
        origin=watch.origin,
        destination=watch.destination,
        travel_date=watch.travel_date,
        flight_number=watch.flight_number,
        cabin=watch.cabin,
        paid_fare=watch.paid_fare,
        pax_count=watch.pax_count,
        corporate_code=watch.corporate_code,
        is_corporate=watch.is_corporate,
    )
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


@app.post("/api/v1/pnr-watches/{watch_id}/check", response_model=None)
def check_single_pnr(watch_id: str, db: DbSession) -> dict | JSONResponse:
    watch = db.get(PnrWatch, watch_id)
    if watch is None:
        raise HTTPException(status_code=404, detail="PNR watch not found")
    if watch.status != "active":
        raise HTTPException(status_code=409, detail="PNR watch is paused")
    now = utc_now()
    try:
        with indigo_guard.priority_scope(RequestPriority.LIVE_USER):
            offers = fetch_live_offers_for_bucket(
                db,
                origin=watch.origin,
                destination=watch.destination,
                travel_date=watch.travel_date,
                cabin=watch.cabin,
                corporate_code=watch.corporate_code,
                flight_number=watch.flight_number,
                passenger_count=1,  # always compare per-passenger 1-seat fare
            )
    except PortalOtpRequiredError as exc:
        return _otp_required_response(exc)
    except (httpx.HTTPError, RuntimeError, ValueError) as exc:
        code, reason = classify_watch_failure(str(exc))
        watch.last_checked_at = now
        watch.last_error = reason
        db.commit()
        return {
            "watch_id": watch.id,
            "pnr": watch.pnr,
            "status": "error",
            "failure_code": code,
            "error": reason,
        }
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
    opts = payload or AsyncCheckRequest()
    if opts.include_sync:
        _ensure_any_fare_source_connected(db)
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


# ==================== SAAS PRICE WATCH (`/bookings/price-watch`) ====================


@app.get("/api/v1/tenants/current")
def get_current_tenant(db: DbSession) -> dict:
    return _serialize_tenant(ensure_default_tenant(db))


@app.patch("/api/v1/tenants/current")
def patch_current_tenant(payload: TenantConfigPatchRequest, db: DbSession) -> dict:
    tenant = ensure_default_tenant(db)
    if payload.price_watch_enabled is not None:
        tenant.price_watch_enabled = payload.price_watch_enabled
    if payload.subscription_status is not None:
        tenant.subscription_status = payload.subscription_status
    if payload.default_min_savings_amount is not None:
        tenant.default_min_savings_amount = payload.default_min_savings_amount
    if payload.default_min_savings_pct is not None:
        tenant.default_min_savings_pct = payload.default_min_savings_pct
    db.commit()
    db.refresh(tenant)
    return _serialize_tenant(tenant)


@app.get("/api/v1/price-watches")
def list_saas_price_watches(
    db: DbSession,
    status: str | None = Query(default=None),
    q: str | None = Query(default=None),
) -> dict:
    """List tenant PriceWatch items, KPIs, and feature-gate/plan metadata."""
    tenant = ensure_default_tenant(db)
    all_rows = deduplicate_price_watch_rows(
        db.scalars(
            select(PriceWatch)
            .where(PriceWatch.tenant_id == tenant.id)
            .order_by(desc(PriceWatch.created_at))
        ).all()
    )
    closed_count = sum(1 for r in all_rows if r.status in CLOSED_WATCH_STATUSES)
    if status not in CLOSED_WATCH_STATUSES:
        # Cancelled / changed / flown legs only show when asked for explicitly.
        all_rows = [r for r in all_rows if r.status not in CLOSED_WATCH_STATUSES]

    active_count = sum(1 for r in all_rows if r.status in ("active", "price_dropped"))
    dropped_count = sum(1 for r in all_rows if r.status == "price_dropped")
    failing_count = sum(1 for r in all_rows if r.status == "failing")
    paused_count = sum(1 for r in all_rows if r.status == "paused")
    total_savings_minor = sum(
        r.price_delta for r in all_rows if r.price_delta is not None and r.price_delta > 0
    )

    filtered = all_rows
    if status and status != "all":
        filtered = [r for r in filtered if r.status == status]
    if q and q.strip():
        needle = q.strip().upper()
        filtered = [
            r
            for r in filtered
            if needle in r.pnr.upper()
            or needle in r.booking_ref.upper()
            or needle in r.origin.upper()
            or needle in r.destination.upper()
            or needle in r.flight_number.upper()
            or needle in r.passenger_last_name.upper()
        ]

    return {
        "tenant": _serialize_tenant(tenant),
        "kpis": {
            "total_count": len(all_rows),
            "active_count": active_count,
            "price_dropped_count": dropped_count,
            "failing_count": failing_count,
            "paused_count": paused_count,
            "closed_count": closed_count,
            "total_potential_savings_minor": total_savings_minor,
        },
        "items": [_serialize_price_watch(r) for r in filtered],
    }


@app.post("/api/v1/price-watches", status_code=201)
def create_saas_price_watch(payload: SaaSPriceWatchCreateRequest, db: DbSession) -> dict:
    """Create a linked Booking + PriceWatch gated behind tenant price_watch feature flag."""
    tenant = ensure_default_tenant(db)
    if not tenant.price_watch_enabled:
        raise HTTPException(
            status_code=403,
            detail="Price Watch feature is not enabled for this agency plan.",
        )

    pw = ensure_price_watch_for_pnr_record(
        db,
        tenant=tenant,
        pnr=payload.pnr,
        passenger_last_name=payload.passenger_last_name,
        supplier_code=payload.supplier_code,
        origin=payload.origin,
        destination=payload.destination,
        travel_date=payload.depart_at.date(),
        flight_number=payload.flight_number,
        cabin=payload.cabin_class,
        paid_fare=payload.booked_amount / 100.0,
        corporate_code=payload.corporate_code,
        is_corporate=payload.is_corporate,
        pax_count=payload.pax_count,
        booking_ref=payload.booking_ref,
        service_type=payload.service_type,
        currency=payload.currency,
    )
    pw.depart_at = payload.depart_at
    if payload.arrive_at is not None:
        pw.arrive_at = payload.arrive_at
    db.commit()
    db.refresh(pw)
    return _serialize_price_watch(pw)


@app.post("/api/v1/price-watches/{watch_id}/recheck", response_model=None)
def recheck_saas_price_watch(watch_id: str, db: DbSession) -> dict | JSONResponse:
    """Trigger high-priority LIVE_USER single-booking fare lookup & snapshot."""
    tenant = ensure_default_tenant(db)
    if not tenant.price_watch_enabled:
        raise HTTPException(
            status_code=403,
            detail="Price Watch feature is disabled for this tenant.",
        )

    watch = db.get(PriceWatch, watch_id)
    if watch is None:
        raise HTTPException(status_code=404, detail="Price watch not found")
    now = utc_now()
    guard = get_supplier_guard(watch.supplier_code)
    try:
        with guard.priority_scope(RequestPriority.LIVE_USER):
            offers = fetch_live_offers_for_bucket(
                db,
                origin=watch.origin,
                destination=watch.destination,
                travel_date=watch.depart_at.date(),
                cabin=watch.cabin_class,
                corporate_code=watch.corporate_code,
                flight_number=watch.flight_number,
                passenger_count=1,  # always compare per-passenger 1-seat fare
            )
    except PortalOtpRequiredError as exc:
        record_price_watch_failure(
            db, watch, failure_code="OTP_REQUIRED", failure_reason=str(exc), now=now
        )
        return _otp_required_response(exc)
    except CircuitOpenError as exc:
        code, _ = classify_watch_failure(str(exc))
        raise HTTPException(
            status_code=429,
            detail=f"[{code}] {exc}",
        ) from exc
    except (httpx.HTTPError, RuntimeError, ValueError) as exc:
        code, reason = classify_watch_failure(str(exc))
        record_price_watch_failure(db, watch, failure_code=code, failure_reason=reason, now=now)
        return {"watch": _serialize_price_watch(watch), "failure_code": code, "error": reason}

    res = evaluate_price_watch_against_offers(db, watch, offers, now=now, tenant=tenant)
    db.refresh(watch)
    return {"watch": _serialize_price_watch(watch), "evaluation": res}


@app.patch("/api/v1/price-watches/{watch_id}/status")
def update_saas_price_watch_status(
    watch_id: str, payload: SaaSPriceWatchStatusRequest, db: DbSession
) -> dict:
    watch = db.get(PriceWatch, watch_id)
    if watch is None:
        raise HTTPException(status_code=404, detail="Price watch not found")
    if payload.action == "resolve":
        watch.status = "active"
        watch.consecutive_failures = 0
        watch.failure_code = None
        watch.failure_reason = None
        watch.next_check_at = utc_now()
    else:
        watch.status = payload.action
    db.commit()
    db.refresh(watch)
    return _serialize_price_watch(watch)


@app.post("/api/v1/price-watches/{watch_id}/review")
def review_saas_price_watch(
    watch_id: str, payload: PriceWatchReviewRequest, db: DbSession
) -> dict:
    """Record whether a price drop was confirmed on IndiGo or was a wrong alert."""
    watch = db.get(PriceWatch, watch_id)
    if watch is None:
        raise HTTPException(status_code=404, detail="Price watch not found.")
    if payload.verdict == "clear":
        watch.review_verdict = None
        watch.review_note = None
        watch.reviewed_at = None
    else:
        watch.review_verdict = payload.verdict
        watch.review_note = (payload.note or "").strip() or None
        watch.reviewed_at = utc_now()
    db.commit()
    db.refresh(watch)
    return _serialize_price_watch(watch)


@app.get("/api/v1/price-watches/{watch_id}/snapshots")
def list_price_watch_snapshots(watch_id: str, db: DbSession) -> list[dict]:
    watch = db.get(PriceWatch, watch_id)
    if watch is None:
        raise HTTPException(status_code=404, detail="Price watch not found")
    rows = db.scalars(
        select(PriceWatchSnapshot)
        .where(PriceWatchSnapshot.watch_id == watch_id)
        .order_by(desc(PriceWatchSnapshot.checked_at))
        .limit(100)
    ).all()
    return [
        {
            "id": r.id,
            "watch_id": r.watch_id,
            "checked_amount": r.checked_amount,
            "currency": r.currency,
            "raw_fare_meta": r.raw_fare_meta,
            "checked_at": r.checked_at.isoformat(),
        }
        for r in rows
    ]


@app.delete("/api/v1/price-watches/{watch_id}")
def delete_saas_price_watch(watch_id: str, db: DbSession) -> dict[str, str]:
    watch = db.get(PriceWatch, watch_id)
    if watch is None:
        raise HTTPException(status_code=404, detail="Price watch not found")
    db.delete(watch)
    db.commit()
    return {"status": "deleted"}


@app.post("/api/v1/price-watches/scheduler/tick")
def trigger_price_watch_scheduler_tick(
    db: DbSession,
    enforce_due: bool = Query(default=True),
) -> dict:
    """Trigger deduplicated Price Watch scheduler tick cleanly."""
    return run_scheduler_tick(db, enforce_due=enforce_due, trigger="manual_tick")
