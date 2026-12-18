"""Pilot tracking: per-check outcome events and price-drop review fields.

Revision ID: 0005_price_watch_pilot
Revises: 0004_price_watch_fare_type
Create Date: 2026-12-18 20:00:00
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0005_price_watch_pilot"
down_revision: str | Sequence[str] | None = "0004_price_watch_fare_type"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("price_watches", sa.Column("review_verdict", sa.String(20), nullable=True))
    op.add_column("price_watches", sa.Column("review_note", sa.Text(), nullable=True))
    op.add_column(
        "price_watches", sa.Column("reviewed_at", sa.DateTime(timezone=True), nullable=True)
    )
    op.create_table(
        "price_watch_check_events",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column(
            "watch_id",
            sa.String(24),
            sa.ForeignKey("price_watches.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("pnr", sa.String(24), nullable=False, server_default=""),
        sa.Column("outcome", sa.String(40), nullable=False),
        sa.Column("detail", sa.Text(), nullable=True),
        sa.Column("checked_amount", sa.BigInteger(), nullable=True),
        sa.Column("price_delta", sa.BigInteger(), nullable=True),
        sa.Column("alert_sent", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("checked_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index(
        "ix_price_watch_check_events_watch_id", "price_watch_check_events", ["watch_id"]
    )
    op.create_index(
        "ix_price_watch_check_events_outcome", "price_watch_check_events", ["outcome"]
    )
    op.create_index(
        "ix_price_watch_check_events_checked_at", "price_watch_check_events", ["checked_at"]
    )


def downgrade() -> None:
    op.drop_table("price_watch_check_events")
    op.drop_column("price_watches", "reviewed_at")
    op.drop_column("price_watches", "review_note")
    op.drop_column("price_watches", "review_verdict")
