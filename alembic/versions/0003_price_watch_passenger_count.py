"""Persist passenger counts for unauthenticated IndiGo fare searches.

Revision ID: 0003_price_watch_passenger_count
Revises: 0002_price_watch_saas
Create Date: 2026-12-18 00:33:00
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0003_price_watch_passenger_count"
down_revision: str | Sequence[str] | None = "0002_price_watch_saas"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "bookings",
        sa.Column("pax_count", sa.Integer(), nullable=False, server_default="1"),
    )
    op.add_column(
        "price_watches",
        sa.Column("pax_count", sa.Integer(), nullable=False, server_default="1"),
    )


def downgrade() -> None:
    op.drop_column("price_watches", "pax_count")
    op.drop_column("bookings", "pax_count")
