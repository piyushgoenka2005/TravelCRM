from sqlalchemy import Boolean, ForeignKey, Numeric, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TenantMixin, TimestampMixin, new_uuid


class Agency(Base, TimestampMixin):
    """Travel agency tenant account."""

    __tablename__ = "agencies"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    code: Mapped[str] = mapped_column(String(50), unique=True, nullable=False)
    email: Mapped[str] = mapped_column(String(200), nullable=False)
    phone: Mapped[str | None] = mapped_column(String(50))
    status: Mapped[str] = mapped_column(String(30), default="active")
    default_commission_pct: Mapped[float] = mapped_column(Numeric(5, 2), default=20.00)


class User(Base, TenantMixin, TimestampMixin):
    """CRM user belonging to an agency tenant with role-based permissions."""

    __tablename__ = "users"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    email: Mapped[str] = mapped_column(String(200), unique=True, nullable=False, index=True)
    full_name: Mapped[str] = mapped_column(String(150), nullable=False)
    hashed_password: Mapped[str] = mapped_column(Text, nullable=False)
    role: Mapped[str] = mapped_column(String(40), default="agent")
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)


class AgencySubscription(Base, TenantMixin, TimestampMixin):
    """Manual SaaS / lease subscription record for an agency."""

    __tablename__ = "agency_subscriptions"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_uuid)
    plan_name: Mapped[str] = mapped_column(String(100), default="Standard")
    billing_frequency: Mapped[str] = mapped_column(String(30), default="monthly")
    subscription_amount: Mapped[float] = mapped_column(Numeric(12, 2), default=0.00)
    status: Mapped[str] = mapped_column(String(30), default="trial")
    payment_reference: Mapped[str | None] = mapped_column(String(120))
    notes: Mapped[str | None] = mapped_column(Text)
    managed_by_user_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("users.id"))
