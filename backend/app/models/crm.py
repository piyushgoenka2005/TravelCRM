from datetime import date

from sqlalchemy import Date, ForeignKey, Numeric, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TenantMixin, TimestampMixin, new_uuid


class Customer(Base, TenantMixin, TimestampMixin):
    """Agency customer profile."""

    __tablename__ = "customers"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    full_name: Mapped[str] = mapped_column(String(180), nullable=False, index=True)
    phone: Mapped[str | None] = mapped_column(String(50), index=True)
    email: Mapped[str | None] = mapped_column(String(200), index=True)
    source: Mapped[str | None] = mapped_column(String(60))
    tags: Mapped[str | None] = mapped_column(String(250))
    notes: Mapped[str | None] = mapped_column(Text)
    status: Mapped[str] = mapped_column(String(30), default="active")


class Booking(Base, TenantMixin, TimestampMixin):
    """Flight booking & PNR record linked to a customer and enrolled in Price Watch."""

    __tablename__ = "bookings"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    customer_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("customers.id", ondelete="RESTRICT"), index=True
    )
    pnr: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    supplier_name: Mapped[str] = mapped_column(String(100), nullable=False)
    airline_code: Mapped[str] = mapped_column(String(16), nullable=False)
    flight_number: Mapped[str] = mapped_column(String(24), nullable=False)
    origin: Mapped[str] = mapped_column(String(8), nullable=False)
    destination: Mapped[str] = mapped_column(String(8), nullable=False)
    travel_date: Mapped[date] = mapped_column(Date, nullable=False)
    cabin: Mapped[str] = mapped_column(String(40), default="Economy")
    fare_basis: Mapped[str | None] = mapped_column(String(40))
    original_fare: Mapped[float] = mapped_column(Numeric(12, 2), nullable=False)
    currency: Mapped[str] = mapped_column(String(8), default="INR")
    booking_status: Mapped[str] = mapped_column(String(40), default="ticketed")
    enrolled_by_user_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("users.id"))
