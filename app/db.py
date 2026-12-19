import base64
import hashlib
import uuid
from collections.abc import Generator
from datetime import UTC, date, datetime

from cryptography.fernet import Fernet
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    Date,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
    create_engine,
    select,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, sessionmaker


class Settings(BaseSettings):
    """Application settings loaded from environment variables."""

    app_name: str = "IndiGo Meta-Search & PNR Price Watch"
    app_env: str = "development"
    database_url: str = "sqlite:///./travel_watch.db"
    redis_url: str = ""
    app_encryption_key: str = ""
    inbound_email_secret: str = ""
    cron_secret: str = ""
    telegram_bot_token: str = ""
    telegram_chat_id: str = ""
    resend_api_key: str = ""
    alert_from_email: str = "alerts@yourdomain.com"

    # Primary IndiGo NDC API settings
    ndc_mode: str = "live"
    ndc_base_url: str = "https://developer.goindigo.in"
    ndc_monitoring_enabled: bool = True
    ndc_max_qps: float = 2.0

    # Isolated Agent Portal Playwright fallback settings
    portal_fallback_enabled: bool = True
    indigo_mode: str = "live"
    indigo_portal_url: str = "https://access.goindigo.in/?linkNav=partner-login_header"
    indigo_search_url: str = "https://access.goindigo.in/"
    indigo_headless: bool = False
    indigo_background_window: bool = False
    indigo_browser_channel: str = "chrome"
    # How far back the main-account Transaction Report is requested (by booking date).
    indigo_report_lookback_days: int = 180
    # Live fare searches run only through the secondary (search_pricing) agent account.
    indigo_search_requires_login: bool = True
    # Background checks: one search every 3-5 minutes, only during office hours (IST).
    indigo_background_min_gap_seconds: int = 180
    indigo_background_max_gap_seconds: int = 300
    indigo_cold_settle_seconds: int = 13
    indigo_keepalive_interval_seconds: int = 420
    indigo_office_hours_only: bool = True
    indigo_office_start_hour: int = 9
    indigo_office_end_hour: int = 20
    # Save each raw fare-search response (fares only, no passenger data) for validation.
    indigo_capture_search_samples: bool = True
    # Estimated IndiGo cost to cancel and rebook one passenger on one journey (INR).
    # Savings are only real after this; set to your corporate fares' actual charge.
    indigo_estimated_rebook_cost_per_pax: float = 3000.0
    # IndiGo refuses logins from the automated browser on the partner portal, so the main
    # booking account is not automated by default: reports are downloaded by staff and
    # picked up from the Downloads folder.
    indigo_main_account_automation: bool = False
    indigo_report_inbox_enabled: bool = True
    indigo_report_inbox_dir: str = ""

    cors_origins: list[str] = ["http://localhost:5173"]

    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")


settings = Settings()


def _normalize_db_url(raw_url: str) -> str:
    if raw_url.startswith("postgres://"):
        return raw_url.replace("postgres://", "postgresql+psycopg://", 1)
    if raw_url.startswith("postgresql://") and "+psycopg" not in raw_url:
        return raw_url.replace("postgresql://", "postgresql+psycopg://", 1)
    return raw_url


_db_url = _normalize_db_url(settings.database_url)
_connect_args = {"check_same_thread": False} if _db_url.startswith("sqlite") else {}
engine = create_engine(_db_url, connect_args=_connect_args, pool_pre_ping=True)
SessionLocal = sessionmaker(bind=engine, autocommit=False, autoflush=False)


def _get_fernet() -> Fernet:
    if settings.app_encryption_key:
        return Fernet(settings.app_encryption_key.encode("utf-8"))
    # Dev-only deterministic fallback when no APP_ENCRYPTION_KEY is configured
    digest = hashlib.sha256(b"travel-watch-dev-encryption-key").digest()
    return Fernet(base64.urlsafe_b64encode(digest))


def encrypt_secret(value: str) -> str:
    """Encrypt sensitive credentials, API secrets, or session tokens before DB storage."""
    return _get_fernet().encrypt(value.encode("utf-8")).decode("utf-8")


def decrypt_secret(token: str) -> str:
    """Decrypt stored credentials, API secrets, or session tokens."""
    return _get_fernet().decrypt(token.encode("utf-8")).decode("utf-8")


def utc_now() -> datetime:
    return datetime.now(UTC)


def new_id() -> str:
    return uuid.uuid4().hex[:12]


class Base(DeclarativeBase):
    """Base ORM class."""


class NdcConnection(Base):
    """Authorized IndiGo NDC API credentials & OAuth token state (isolated from Portal OTP)."""

    __tablename__ = "ndc_connections"

    id: Mapped[str] = mapped_column(String(24), primary_key=True, default=new_id)
    provider: Mapped[str] = mapped_column(String(40), default="indigo_ndc", index=True)
    environment: Mapped[str] = mapped_column(String(24), default="sandbox")
    agency_code: Mapped[str] = mapped_column(String(60), default="")
    client_id: Mapped[str] = mapped_column(String(180), nullable=False)
    encrypted_client_secret: Mapped[str] = mapped_column(Text, nullable=False)
    encrypted_api_key: Mapped[str | None] = mapped_column(Text)
    encrypted_access_token: Mapped[str | None] = mapped_column(Text)
    encrypted_refresh_token: Mapped[str | None] = mapped_column(Text)
    token_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    base_url: Mapped[str] = mapped_column(String(255), default="https://developer.goindigo.in")
    status: Mapped[str] = mapped_column(String(30), default="disconnected")
    last_error: Mapped[str | None] = mapped_column(Text)
    last_verified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_synced_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now, onupdate=utc_now
    )


class VendorConnection(Base):
    """Stores isolated Agent Portal Playwright credentials & OTP session state (fallback)."""

    __tablename__ = "vendor_connections"

    id: Mapped[str] = mapped_column(String(24), primary_key=True, default=new_id)
    vendor_code: Mapped[str] = mapped_column(String(40), nullable=False, index=True)
    tenant_id: Mapped[str] = mapped_column(String(24), default="default_agency", index=True)
    account_role: Mapped[str] = mapped_column(String(30), nullable=False)  # main_pnr | search_pricing
    login_id: Mapped[str] = mapped_column(String(180), nullable=False)
    encrypted_password: Mapped[str] = mapped_column(Text, nullable=False)
    otp_email_id: Mapped[str] = mapped_column(String(200), nullable=False, index=True)
    encrypted_imap_app_password: Mapped[str | None] = mapped_column(Text)
    encrypted_session_data: Mapped[str | None] = mapped_column(Text)
    encrypted_proxy_url: Mapped[str | None] = mapped_column(Text)
    status: Mapped[str] = mapped_column(String(30), default="awaiting_otp")
    otp_challenge_id: Mapped[str | None] = mapped_column(String(36))
    otp_challenge_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_keepalive_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_error: Mapped[str | None] = mapped_column(Text)
    last_verified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now, onupdate=utc_now
    )


class OtpInbox(Base):
    """Short-lived OTP codes caught by the inbound email forwarding endpoint."""

    __tablename__ = "otp_inbox"

    id: Mapped[str] = mapped_column(String(24), primary_key=True, default=new_id)
    email_id: Mapped[str] = mapped_column(String(200), nullable=False, index=True)
    sender: Mapped[str] = mapped_column(String(200), default="")
    subject: Mapped[str] = mapped_column(String(300), default="")
    otp_code: Mapped[str] = mapped_column(String(16), nullable=False)
    received_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    is_used: Mapped[bool] = mapped_column(Boolean, default=False)


class PnrWatch(Base):
    """Active PNRs / flight segments monitored 3x daily for comparable price drops."""

    __tablename__ = "pnr_watches"

    id: Mapped[str] = mapped_column(String(24), primary_key=True, default=new_id)
    pnr: Mapped[str] = mapped_column(String(24), nullable=False, index=True)
    passenger_last_name: Mapped[str] = mapped_column(String(100), default="")
    vendor_code: Mapped[str] = mapped_column(String(40), default="indigo")
    source_channel: Mapped[str] = mapped_column(String(30), default="ndc_api")
    ndc_order_id: Mapped[str | None] = mapped_column(String(64), index=True)
    airline_code: Mapped[str] = mapped_column(String(16), default="6E")
    origin: Mapped[str] = mapped_column(String(8), nullable=False)
    destination: Mapped[str] = mapped_column(String(8), nullable=False)
    travel_date: Mapped[date] = mapped_column(Date, nullable=False)
    flight_number: Mapped[str] = mapped_column(String(24), nullable=False)
    cabin: Mapped[str] = mapped_column(String(40), default="Economy")
    fare_family: Mapped[str | None] = mapped_column(String(60))
    fare_basis: Mapped[str | None] = mapped_column(String(40))
    corporate_code: Mapped[str | None] = mapped_column(String(60), index=True)
    is_corporate: Mapped[bool] = mapped_column(Boolean, default=False)
    fare_rules_json: Mapped[str | None] = mapped_column(Text)
    pax_count: Mapped[int] = mapped_column(Integer, default=1)
    paid_fare: Mapped[float] = mapped_column(Float, nullable=False)
    estimated_reissue_fee: Mapped[float] = mapped_column(Float, default=0.0)
    min_savings_alert: Mapped[float] = mapped_column(Float, default=200.0)
    last_observed_fare: Mapped[float | None] = mapped_column(Float)
    last_notified_fare: Mapped[float | None] = mapped_column(Float)
    notify_target: Mapped[str | None] = mapped_column(String(200))
    status: Mapped[str] = mapped_column(String(30), default="active")
    interval_minutes: Mapped[int] = mapped_column(Integer, default=480)
    last_checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    next_check_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    last_error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class FareHistory(Base):
    """Time-series fare observations captured during scheduled or manual checks."""

    __tablename__ = "fare_histories"

    id: Mapped[str] = mapped_column(String(24), primary_key=True, default=new_id)
    pnr_watch_id: Mapped[str] = mapped_column(
        String(24), ForeignKey("pnr_watches.id", ondelete="CASCADE"), index=True
    )
    observed_fare: Mapped[float] = mapped_column(Float, nullable=False)
    fare_family: Mapped[str | None] = mapped_column(String(60))
    fare_basis: Mapped[str | None] = mapped_column(String(40))
    is_corporate: Mapped[bool] = mapped_column(Boolean, default=False)
    price_difference: Mapped[float] = mapped_column(Float, default=0.0)
    checked_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now, index=True)


class AlertLog(Base):
    """Deduplicated price-drop notifications sent for monitored PNRs."""

    __tablename__ = "alerts"

    id: Mapped[str] = mapped_column(String(24), primary_key=True, default=new_id)
    pnr_watch_id: Mapped[str] = mapped_column(
        String(24), ForeignKey("pnr_watches.id", ondelete="CASCADE"), index=True
    )
    pnr: Mapped[str] = mapped_column(String(24), nullable=False)
    route: Mapped[str] = mapped_column(String(20), nullable=False)
    flight_number: Mapped[str] = mapped_column(String(24), nullable=False)
    vendor_code: Mapped[str] = mapped_column(String(40), nullable=False)
    is_corporate: Mapped[bool] = mapped_column(Boolean, default=False)
    corporate_code: Mapped[str | None] = mapped_column(String(60))
    old_fare: Mapped[float] = mapped_column(Float, nullable=False)
    new_fare: Mapped[float] = mapped_column(Float, nullable=False)
    net_savings: Mapped[float] = mapped_column(Float, nullable=False)
    channel: Mapped[str] = mapped_column(String(40), default="in_app")
    checked_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    sent_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class AgencyTenant(Base):
    """Tenant/agency configuration and feature gates for web-based Price Watch."""

    __tablename__ = "tenants"

    id: Mapped[str] = mapped_column(String(24), primary_key=True, default=new_id)
    slug: Mapped[str] = mapped_column(String(60), unique=True, index=True, default="default")
    name: Mapped[str] = mapped_column(String(180), default="Default Travel Agency")
    price_watch_enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    subscription_status: Mapped[str] = mapped_column(String(24), default="active")
    default_min_savings_amount: Mapped[int] = mapped_column(BigInteger, default=20000)
    default_min_savings_pct: Mapped[float] = mapped_column(Float, default=2.0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now, onupdate=utc_now
    )


class Booking(Base):
    """Canonical booking ledger linked to automated Price Watch monitors."""

    __tablename__ = "bookings"

    id: Mapped[str] = mapped_column(String(24), primary_key=True, default=new_id)
    tenant_id: Mapped[str] = mapped_column(
        String(24), ForeignKey("tenants.id", ondelete="CASCADE"), index=True
    )
    booking_ref: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    service_type: Mapped[str] = mapped_column(String(20), default="flight")
    supplier_code: Mapped[str] = mapped_column(String(40), default="indigo_6e", index=True)
    pnr: Mapped[str] = mapped_column(String(24), nullable=False, index=True)
    passenger_last_name: Mapped[str] = mapped_column(String(100), default="")
    flight_number: Mapped[str] = mapped_column(String(24), default="")
    origin: Mapped[str] = mapped_column(String(8), default="")
    destination: Mapped[str] = mapped_column(String(8), default="")
    depart_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    arrive_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    cabin_class: Mapped[str] = mapped_column(String(40), default="Economy")
    corporate_code: Mapped[str | None] = mapped_column(String(60), index=True)
    is_corporate: Mapped[bool] = mapped_column(Boolean, default=False)
    pax_count: Mapped[int] = mapped_column(Integer, default=1)
    booked_amount: Mapped[int] = mapped_column(BigInteger, nullable=False)
    currency: Mapped[str] = mapped_column(String(8), default="INR")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class PriceWatch(Base):
    """Tenant-scoped booking price watch monitor with failure tracking & adaptive checks."""

    __tablename__ = "price_watches"

    id: Mapped[str] = mapped_column(String(24), primary_key=True, default=new_id)
    tenant_id: Mapped[str] = mapped_column(
        String(24), ForeignKey("tenants.id", ondelete="CASCADE"), index=True
    )
    booking_id: Mapped[str] = mapped_column(
        String(24), ForeignKey("bookings.id", ondelete="CASCADE"), index=True
    )
    booking_ref: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    service_type: Mapped[str] = mapped_column(String(20), default="flight")
    supplier_code: Mapped[str] = mapped_column(String(40), default="indigo_6e", index=True)
    pnr: Mapped[str] = mapped_column(String(24), nullable=False, index=True)
    passenger_last_name: Mapped[str] = mapped_column(String(100), default="")
    flight_number: Mapped[str] = mapped_column(String(24), default="")
    origin: Mapped[str] = mapped_column(String(8), nullable=False)
    destination: Mapped[str] = mapped_column(String(8), nullable=False)
    depart_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, index=True)
    arrive_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    cabin_class: Mapped[str] = mapped_column(String(40), default="Economy")
    corporate_code: Mapped[str | None] = mapped_column(String(60), index=True)
    is_corporate: Mapped[bool] = mapped_column(Boolean, default=False)
    pax_count: Mapped[int] = mapped_column(Integer, default=1)
    # IndiGo product class of the booked fare (fare type); offers must match it.
    product_class: Mapped[str | None] = mapped_column(String(8))
    # True when booked_amount is an even split of a multi-journey PNR (no automatic alerts).
    booked_fare_estimated: Mapped[bool] = mapped_column(Boolean, default=False)
    # Pilot review of a price-drop result: "confirmed" or "wrong_alert" (checked on IndiGo).
    review_verdict: Mapped[str | None] = mapped_column(String(20))
    review_note: Mapped[str | None] = mapped_column(Text)
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    booked_amount: Mapped[int] = mapped_column(BigInteger, nullable=False)
    currency: Mapped[str] = mapped_column(String(8), default="INR")
    status: Mapped[str] = mapped_column(String(24), default="active", index=True)
    current_amount: Mapped[int | None] = mapped_column(BigInteger)
    price_delta: Mapped[int | None] = mapped_column(BigInteger)
    last_notified_amount: Mapped[int | None] = mapped_column(BigInteger)
    last_checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    next_check_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now, index=True
    )
    consecutive_failures: Mapped[int] = mapped_column(Integer, default=0)
    failure_code: Mapped[str | None] = mapped_column(String(60))
    failure_reason: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utc_now, onupdate=utc_now
    )


class PriceWatchSnapshot(Base):
    """Historical price snapshot rows with JSONB raw fare metadata for audit & charts."""

    __tablename__ = "price_watch_snapshots"

    id: Mapped[str] = mapped_column(String(24), primary_key=True, default=new_id)
    watch_id: Mapped[str] = mapped_column(
        String(24), ForeignKey("price_watches.id", ondelete="CASCADE"), index=True
    )
    checked_amount: Mapped[int] = mapped_column(BigInteger, nullable=False)
    currency: Mapped[str] = mapped_column(String(8), default="INR")
    raw_fare_meta: Mapped[dict | None] = mapped_column(
        JSON().with_variant(JSONB, "postgresql")
    )
    checked_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now, index=True)


class PriceWatchCheckEvent(Base):
    """One row per price check outcome (ok, no match, failure, block) for pilot reporting."""

    __tablename__ = "price_watch_check_events"

    id: Mapped[str] = mapped_column(String(24), primary_key=True, default=new_id)
    watch_id: Mapped[str] = mapped_column(
        String(24), ForeignKey("price_watches.id", ondelete="CASCADE"), index=True
    )
    pnr: Mapped[str] = mapped_column(String(24), default="")
    outcome: Mapped[str] = mapped_column(String(40), nullable=False, index=True)
    detail: Mapped[str | None] = mapped_column(Text)
    checked_amount: Mapped[int | None] = mapped_column(BigInteger)
    price_delta: Mapped[int | None] = mapped_column(BigInteger)
    alert_sent: Mapped[bool] = mapped_column(Boolean, default=False)
    checked_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now, index=True)


class JobRun(Base):
    """Audit log for background PNR sync and 3x daily fare monitoring jobs."""

    __tablename__ = "job_runs"

    id: Mapped[str] = mapped_column(String(24), primary_key=True, default=new_id)
    job_type: Mapped[str] = mapped_column(String(40), nullable=False, index=True)
    trigger: Mapped[str] = mapped_column(String(24), default="manual")
    status: Mapped[str] = mapped_column(String(24), default="running")
    items_total: Mapped[int] = mapped_column(Integer, default=0)
    items_succeeded: Mapped[int] = mapped_column(Integer, default=0)
    items_failed: Mapped[int] = mapped_column(Integer, default=0)
    route_date_searches: Mapped[int] = mapped_column(Integer, default=0)
    buckets_total: Mapped[int] = mapped_column(Integer, default=0)
    buckets_completed: Mapped[int] = mapped_column(Integer, default=0)
    current_step: Mapped[str | None] = mapped_column(String(240))
    otp_account_role: Mapped[str | None] = mapped_column(String(30))
    otp_email_id: Mapped[str | None] = mapped_column(String(200))
    otp_login_id: Mapped[str | None] = mapped_column(String(180))
    cancel_requested: Mapped[bool] = mapped_column(Boolean, default=False)
    error_summary: Mapped[str | None] = mapped_column(Text)
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


_SQLITE_MIGRATION_COLUMNS: dict[str, tuple[tuple[str, str], ...]] = {
    "pnr_watches": (
        ("source_channel", "VARCHAR(30) DEFAULT 'ndc_api'"),
        ("ndc_order_id", "VARCHAR(64)"),
        ("fare_family", "VARCHAR(60)"),
        ("fare_basis", "VARCHAR(40)"),
        ("corporate_code", "VARCHAR(60)"),
        ("is_corporate", "BOOLEAN DEFAULT 0"),
        ("fare_rules_json", "TEXT"),
        ("pax_count", "INTEGER DEFAULT 1"),
    ),
    "alerts": (
        ("is_corporate", "BOOLEAN DEFAULT 0"),
        ("corporate_code", "VARCHAR(60)"),
        ("checked_at", "DATETIME"),
    ),
    "vendor_connections": (
        ("encrypted_imap_app_password", "TEXT"),
        ("tenant_id", "VARCHAR(24) DEFAULT 'default_agency'"),
        ("encrypted_proxy_url", "TEXT"),
        ("otp_challenge_id", "VARCHAR(36)"),
        ("otp_challenge_expires_at", "DATETIME"),
        ("last_keepalive_at", "DATETIME"),
    ),
    "bookings": (("pax_count", "INTEGER DEFAULT 1"),),
    "price_watches": (
        ("pax_count", "INTEGER DEFAULT 1"),
        ("product_class", "VARCHAR(8)"),
        ("booked_fare_estimated", "BOOLEAN DEFAULT 0"),
        ("review_verdict", "VARCHAR(20)"),
        ("review_note", "TEXT"),
        ("reviewed_at", "DATETIME"),
    ),
    "job_runs": (
        ("buckets_total", "INTEGER DEFAULT 0"),
        ("buckets_completed", "INTEGER DEFAULT 0"),
        ("current_step", "VARCHAR(240)"),
        ("otp_account_role", "VARCHAR(30)"),
        ("otp_email_id", "VARCHAR(200)"),
        ("otp_login_id", "VARCHAR(180)"),
        ("cancel_requested", "BOOLEAN DEFAULT 0"),
    ),
}


def _ensure_sqlite_upgrade_columns(bind_engine) -> None:
    """Add new columns idempotently to pre-existing local SQLite databases."""
    if bind_engine.dialect.name != "sqlite":
        return
    with bind_engine.begin() as conn:
        for table_name, cols in _SQLITE_MIGRATION_COLUMNS.items():
            existing = {
                row[1]
                for row in conn.execute(text(f"PRAGMA table_info({table_name})")).fetchall()
            }
            for col_name, col_ddl in cols:
                if col_name not in existing:
                    conn.execute(
                        text(f"ALTER TABLE {table_name} ADD COLUMN {col_name} {col_ddl}")
                    )


def ensure_default_tenant(db: Session) -> AgencyTenant:
    """Return the default workspace tenant, seeding it idempotently if absent."""
    tenant = db.scalar(select(AgencyTenant).where(AgencyTenant.slug == "default"))
    if tenant is None:
        tenant = AgencyTenant(
            id="default_agency",
            slug="default",
            name="Default Travel Agency",
            price_watch_enabled=True,
            subscription_status="active",
            default_min_savings_amount=20000,
            default_min_savings_pct=2.0,
        )
        db.add(tenant)
        db.commit()
        db.refresh(tenant)
    return tenant


def init_db() -> None:
    """Create tables if missing and apply safe SQLite additive column upgrades."""
    Base.metadata.create_all(bind=engine)
    _ensure_sqlite_upgrade_columns(engine)
    with SessionLocal() as db:
        ensure_default_tenant(db)


def get_db() -> Generator[Session, None, None]:
    """Yield a SQLAlchemy database session."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
