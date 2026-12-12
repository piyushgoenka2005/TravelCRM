from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, Numeric, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TenantMixin, TimestampMixin, new_uuid, utc_now


class VendorConnection(Base, TenantMixin, TimestampMixin):
    """Per-agency authorised supplier connection configuration."""

    __tablename__ = "vendor_connections"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    vendor_code: Mapped[str] = mapped_column(String(60), nullable=False)
    display_name: Mapped[str] = mapped_column(String(120), nullable=False)
    integration_type: Mapped[str] = mapped_column(String(40), default="official_api")
    is_enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    health_status: Mapped[str] = mapped_column(String(30), default="unknown")
    last_checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class PriceWatchJob(Base, TenantMixin, TimestampMixin):
    """Scheduled Price Watch monitoring job for an eligible booking."""

    __tablename__ = "price_watch_jobs"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    booking_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("bookings.id", ondelete="CASCADE"), unique=True
    )
    status: Mapped[str] = mapped_column(String(30), default="active")
    interval_minutes: Mapped[int] = mapped_column(Integer, default=180)
    last_checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    next_run_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=utc_now)
    last_observed_fare: Mapped[float | None] = mapped_column(Numeric(12, 2))
    last_error: Mapped[str | None] = mapped_column(Text)


class ReissueCase(Base, TenantMixin, TimestampMixin):
    """Human-approved reissue case and realised-savings ledger calculation."""

    __tablename__ = "reissue_cases"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    booking_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("bookings.id", ondelete="CASCADE"), index=True
    )
    original_fare: Mapped[float] = mapped_column(Numeric(12, 2), nullable=False)
    proposed_fare: Mapped[float] = mapped_column(Numeric(12, 2), nullable=False)
    reissue_charges: Mapped[float] = mapped_column(Numeric(12, 2), default=0.00)
    supplier_fees: Mapped[float] = mapped_column(Numeric(12, 2), default=0.00)
    estimated_net_savings: Mapped[float] = mapped_column(Numeric(12, 2), default=0.00)
    realised_net_savings: Mapped[float | None] = mapped_column(Numeric(12, 2))
    commission_pct_applied: Mapped[float] = mapped_column(Numeric(5, 2), default=20.00)
    platform_commission_amount: Mapped[float | None] = mapped_column(Numeric(12, 2))
    status: Mapped[str] = mapped_column(String(40), default="pending_review")
    approved_by_user_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("users.id"))
    notes: Mapped[str | None] = mapped_column(Text)
