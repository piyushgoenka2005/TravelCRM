"""Create multi-tenant SaaS Price Watch tables (tenants, bookings, price_watches, snapshots).

Revision ID: 0002_price_watch_saas
Revises: 0001_ndc_mvp_schema
Create Date: 2026-12-17 19:05:00
"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "0002_price_watch_saas"
down_revision: str | Sequence[str] | None = "0001_ndc_mvp_schema"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "tenants",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("slug", sa.String(60), nullable=False, unique=True),
        sa.Column("name", sa.String(180), nullable=False, server_default="Default Travel Agency"),
        sa.Column(
            "price_watch_enabled", sa.Boolean(), nullable=False, server_default=sa.true()
        ),
        sa.Column(
            "subscription_status", sa.String(24), nullable=False, server_default="active"
        ),
        sa.Column(
            "default_min_savings_amount", sa.BigInteger(), nullable=False, server_default="20000"
        ),
        sa.Column(
            "default_min_savings_pct", sa.Float(), nullable=False, server_default="2.0"
        ),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_tenants_slug", "tenants", ["slug"])

    op.create_table(
        "bookings",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column(
            "tenant_id",
            sa.String(24),
            sa.ForeignKey("tenants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("booking_ref", sa.String(64), nullable=False),
        sa.Column("service_type", sa.String(20), nullable=False, server_default="flight"),
        sa.Column("supplier_code", sa.String(40), nullable=False, server_default="indigo_6e"),
        sa.Column("pnr", sa.String(24), nullable=False),
        sa.Column("passenger_last_name", sa.String(100), nullable=False, server_default=""),
        sa.Column("flight_number", sa.String(24), nullable=False, server_default=""),
        sa.Column("origin", sa.String(8), nullable=False, server_default=""),
        sa.Column("destination", sa.String(8), nullable=False, server_default=""),
        sa.Column("depart_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("arrive_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("cabin_class", sa.String(40), nullable=False, server_default="Economy"),
        sa.Column("corporate_code", sa.String(60), nullable=True),
        sa.Column("is_corporate", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("booked_amount", sa.BigInteger(), nullable=False),
        sa.Column("currency", sa.String(8), nullable=False, server_default="INR"),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_bookings_tenant_id", "bookings", ["tenant_id"])
    op.create_index("ix_bookings_booking_ref", "bookings", ["booking_ref"])
    op.create_index("ix_bookings_supplier_code", "bookings", ["supplier_code"])
    op.create_index("ix_bookings_pnr", "bookings", ["pnr"])

    op.create_table(
        "price_watches",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column(
            "tenant_id",
            sa.String(24),
            sa.ForeignKey("tenants.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "booking_id",
            sa.String(24),
            sa.ForeignKey("bookings.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("booking_ref", sa.String(64), nullable=False),
        sa.Column("service_type", sa.String(20), nullable=False, server_default="flight"),
        sa.Column("supplier_code", sa.String(40), nullable=False, server_default="indigo_6e"),
        sa.Column("pnr", sa.String(24), nullable=False),
        sa.Column("passenger_last_name", sa.String(100), nullable=False, server_default=""),
        sa.Column("flight_number", sa.String(24), nullable=False, server_default=""),
        sa.Column("origin", sa.String(8), nullable=False),
        sa.Column("destination", sa.String(8), nullable=False),
        sa.Column("depart_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("arrive_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("cabin_class", sa.String(40), nullable=False, server_default="Economy"),
        sa.Column("corporate_code", sa.String(60), nullable=True),
        sa.Column("is_corporate", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("booked_amount", sa.BigInteger(), nullable=False),
        sa.Column("currency", sa.String(8), nullable=False, server_default="INR"),
        sa.Column("status", sa.String(24), nullable=False, server_default="active"),
        sa.Column("current_amount", sa.BigInteger(), nullable=True),
        sa.Column("price_delta", sa.BigInteger(), nullable=True),
        sa.Column("last_notified_amount", sa.BigInteger(), nullable=True),
        sa.Column("last_checked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("next_check_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("consecutive_failures", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("failure_code", sa.String(60), nullable=True),
        sa.Column("failure_reason", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_price_watches_tenant_id", "price_watches", ["tenant_id"])
    op.create_index("ix_price_watches_booking_id", "price_watches", ["booking_id"])
    op.create_index("ix_price_watches_status", "price_watches", ["status"])
    op.create_index("ix_price_watches_next_check_at", "price_watches", ["next_check_at"])
    op.create_index("ix_price_watches_depart_at", "price_watches", ["depart_at"])

    op.create_table(
        "price_watch_snapshots",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column(
            "watch_id",
            sa.String(24),
            sa.ForeignKey("price_watches.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("checked_amount", sa.BigInteger(), nullable=False),
        sa.Column("currency", sa.String(8), nullable=False, server_default="INR"),
        sa.Column(
            "raw_fare_meta",
            sa.JSON().with_variant(postgresql.JSONB(), "postgresql"),
            nullable=True,
        ),
        sa.Column("checked_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_price_watch_snapshots_watch_id", "price_watch_snapshots", ["watch_id"])
    op.create_index(
        "ix_price_watch_snapshots_checked_at", "price_watch_snapshots", ["checked_at"]
    )


def downgrade() -> None:
    op.drop_table("price_watch_snapshots")
    op.drop_table("price_watches")
    op.drop_table("bookings")
    op.drop_table("tenants")
