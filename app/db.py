import base64
import hashlib
import uuid
from collections.abc import Generator
from datetime import UTC, date, datetime

from cryptography.fernet import Fernet
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy import (
    Boolean,
    Date,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
    create_engine,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, sessionmaker


class Settings(BaseSettings):
    """Minimal application settings loaded from environment variables."""

    app_name: str = "IndiGo Meta-Search & PNR Price Watch"
    app_env: str = "development"
    database_url: str = "sqlite:///./travel_watch.db"
    app_encryption_key: str = ""
    inbound_email_secret: str = ""
    cron_secret: str = ""
    telegram_bot_token: str = ""
    telegram_chat_id: str = ""
    resend_api_key: str = ""
    alert_from_email: str = "alerts@yourdomain.com"
    indigo_mode: str = "live"
    indigo_portal_url: str = "https://access.goindigo.in/?linkNav=partner-login_header"
    indigo_headless: bool = False
    indigo_browser_channel: str = "chrome"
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
    """Encrypt sensitive credentials or session cookies before DB storage."""
    return _get_fernet().encrypt(value.encode("utf-8")).decode("utf-8")


def decrypt_secret(token: str) -> str:
    """Decrypt stored credentials or session cookies."""
    return _get_fernet().decrypt(token.encode("utf-8")).decode("utf-8")


def utc_now() -> datetime:
    return datetime.now(UTC)


def new_id() -> str:
    return uuid.uuid4().hex[:12]


class Base(DeclarativeBase):
    """Base ORM class."""


class VendorConnection(Base):
    """Stores IndiGo (and future airline) account credentials & active session state."""

    __tablename__ = "vendor_connections"

    id: Mapped[str] = mapped_column(String(24), primary_key=True, default=new_id)
    vendor_code: Mapped[str] = mapped_column(String(40), nullable=False, index=True)
    account_role: Mapped[str] = mapped_column(String(30), nullable=False)  # main_pnr | search_pricing
    login_id: Mapped[str] = mapped_column(String(180), nullable=False)
    encrypted_password: Mapped[str] = mapped_column(Text, nullable=False)
    otp_email_id: Mapped[str] = mapped_column(String(200), nullable=False, index=True)
    encrypted_session_data: Mapped[str | None] = mapped_column(Text)
    status: Mapped[str] = mapped_column(String(30), default="awaiting_otp")
    last_error: Mapped[str | None] = mapped_column(Text)
    last_verified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now, onupdate=utc_now)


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
    """Enrolled PNRs / flight itineraries monitored for price drops."""

    __tablename__ = "pnr_watches"

    id: Mapped[str] = mapped_column(String(24), primary_key=True, default=new_id)
    pnr: Mapped[str] = mapped_column(String(24), nullable=False, index=True)
    passenger_last_name: Mapped[str] = mapped_column(String(100), default="")
    vendor_code: Mapped[str] = mapped_column(String(40), default="indigo")
    airline_code: Mapped[str] = mapped_column(String(16), default="6E")
    origin: Mapped[str] = mapped_column(String(8), nullable=False)
    destination: Mapped[str] = mapped_column(String(8), nullable=False)
    travel_date: Mapped[date] = mapped_column(Date, nullable=False)
    flight_number: Mapped[str] = mapped_column(String(24), nullable=False)
    cabin: Mapped[str] = mapped_column(String(40), default="Economy")
    paid_fare: Mapped[float] = mapped_column(Float, nullable=False)
    estimated_reissue_fee: Mapped[float] = mapped_column(Float, default=0.0)
    min_savings_alert: Mapped[float] = mapped_column(Float, default=200.0)
    last_observed_fare: Mapped[float | None] = mapped_column(Float)
    last_notified_fare: Mapped[float | None] = mapped_column(Float)
    notify_target: Mapped[str | None] = mapped_column(String(200))
    status: Mapped[str] = mapped_column(String(30), default="active")
    interval_minutes: Mapped[int] = mapped_column(Integer, default=360)
    last_checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    next_check_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
    last_error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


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
    old_fare: Mapped[float] = mapped_column(Float, nullable=False)
    new_fare: Mapped[float] = mapped_column(Float, nullable=False)
    net_savings: Mapped[float] = mapped_column(Float, nullable=False)
    channel: Mapped[str] = mapped_column(String(40), default="in_app")
    sent_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


def init_db() -> None:
    """Create the 4 minimal tables if they do not yet exist."""
    Base.metadata.create_all(bind=engine)


def get_db() -> Generator[Session, None, None]:
    """Yield a SQLAlchemy database session."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
