from datetime import date, datetime

from sqlalchemy import Boolean, Date, DateTime, ForeignKey, Integer, Numeric, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin, new_uuid, utc_now


class VendorConnection(Base, TimestampMixin):
    """Authorised supplier connection configuration for meta-search and Price Watch."""

    __tablename__ = "vendor_connections"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    vendor_code: Mapped[str] = mapped_column(String(60), unique=True, nullable=False)
    display_name: Mapped[str] = mapped_column(String(120), nullable=False)
    integration_type: Mapped[str] = mapped_column(String(40), default="official_api")
    is_enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    health_status: Mapped[str] = mapped_column(String(30), default="unknown")
    last_checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class PriceWatchJob(Base, TimestampMixin):
    """Scheduled Price Watch monitoring job for a flight/itinerary."""

    __tablename__ = "price_watch_jobs"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    reference_label: Mapped[str] = mapped_column(String(120), nullable=False)
    airline_code: Mapped[str | None] = mapped_column(String(16))
    flight_number: Mapped[str] = mapped_column(String(24), nullable=False)
    origin: Mapped[str] = mapped_column(String(8), nullable=False, index=True)
    destination: Mapped[str] = mapped_column(String(8), nullable=False, index=True)
    travel_date: Mapped[date] = mapped_column(Date, nullable=False)
    cabin: Mapped[str] = mapped_column(String(40), default="Economy")
    original_fare: Mapped[float] = mapped_column(Numeric(12, 2), nullable=False)
    min_drop_amount: Mapped[float] = mapped_column(Numeric(12, 2), default=100.00)
    currency: Mapped[str] = mapped_column(String(8), default="INR")
    status: Mapped[str] = mapped_column(String(30), default="active")
    interval_minutes: Mapped[int] = mapped_column(Integer, default=180)
    last_checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    next_run_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utc_now)
    last_observed_fare: Mapped[float | None] = mapped_column(Numeric(12, 2))
    last_error: Mapped[str | None] = mapped_column(Text)


class PriceHistory(Base):
    """Timestamped fare observation recorded by Price Watch."""

    __tablename__ = "price_history"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    watch_job_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("price_watch_jobs.id", ondelete="CASCADE"), index=True
    )
    vendor_code: Mapped[str] = mapped_column(String(60), nullable=False)
    observed_fare: Mapped[float] = mapped_column(Numeric(12, 2), nullable=False)
    currency: Mapped[str] = mapped_column(String(8), default="INR")
    comparison_status: Mapped[str] = mapped_column(String(30), default="comparable")
    checked_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)


class PriceWatchAlert(Base):
    """Price-drop alert raised when an equivalent lower fare meets the watch threshold."""

    __tablename__ = "price_watch_alerts"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    watch_job_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("price_watch_jobs.id", ondelete="CASCADE"), index=True
    )
    vendor_code: Mapped[str] = mapped_column(String(60), nullable=False)
    reference_fare: Mapped[float] = mapped_column(Numeric(12, 2), nullable=False)
    observed_fare: Mapped[float] = mapped_column(Numeric(12, 2), nullable=False)
    gross_drop: Mapped[float] = mapped_column(Numeric(12, 2), nullable=False)
    status: Mapped[str] = mapped_column(String(30), default="unread")
    detected_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utc_now)
