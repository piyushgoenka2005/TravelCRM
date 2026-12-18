"""Store booked fare type and estimated-fare flag on price watches.

Revision ID: 0004_price_watch_fare_type
Revises: 0003_price_watch_passenger_count
Create Date: 2026-12-18 18:00:00
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0004_price_watch_fare_type"
down_revision: str | Sequence[str] | None = "0003_price_watch_passenger_count"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("price_watches", sa.Column("product_class", sa.String(8), nullable=True))
    op.add_column(
        "price_watches",
        sa.Column(
            "booked_fare_estimated", sa.Boolean(), nullable=False, server_default=sa.false()
        ),
    )


def downgrade() -> None:
    op.drop_column("price_watches", "booked_fare_estimated")
    op.drop_column("price_watches", "product_class")
