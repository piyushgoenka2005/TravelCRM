"""Create NDC MVP tables and extend PNR watches and alerts.

Revision ID: 0001_ndc_mvp_schema
Revises:
Create Date: 2026-12-15 19:40:00
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0001_ndc_mvp_schema"
down_revision: str | Sequence[str] | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "ndc_connections",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("provider", sa.String(40), nullable=False, server_default="indigo_ndc"),
        sa.Column("environment", sa.String(24), nullable=False, server_default="sandbox"),
        sa.Column("agency_code", sa.String(60), nullable=False, server_default=""),
        sa.Column("client_id", sa.String(180), nullable=False),
        sa.Column("encrypted_client_secret", sa.Text(), nullable=False),
        sa.Column("encrypted_api_key", sa.Text(), nullable=True),
        sa.Column("encrypted_access_token", sa.Text(), nullable=True),
        sa.Column("encrypted_refresh_token", sa.Text(), nullable=True),
        sa.Column("token_expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "base_url",
            sa.String(255),
            nullable=False,
            server_default="https://developer.goindigo.in",
        ),
        sa.Column("status", sa.String(30), nullable=False, server_default="disconnected"),
        sa.Column("last_error", sa.Text(), nullable=True),
        sa.Column("last_verified_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_synced_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_ndc_connections_provider", "ndc_connections", ["provider"])

    op.create_table(
        "vendor_connections",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("vendor_code", sa.String(40), nullable=False),
        sa.Column("account_role", sa.String(30), nullable=False),
        sa.Column("login_id", sa.String(180), nullable=False),
        sa.Column("encrypted_password", sa.Text(), nullable=False),
        sa.Column("otp_email_id", sa.String(200), nullable=False),
        sa.Column("encrypted_session_data", sa.Text(), nullable=True),
        sa.Column("status", sa.String(30), nullable=False, server_default="awaiting_otp"),
        sa.Column("last_error", sa.Text(), nullable=True),
        sa.Column("last_verified_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_vendor_connections_vendor_code", "vendor_connections", ["vendor_code"])
    op.create_index("ix_vendor_connections_otp_email_id", "vendor_connections", ["otp_email_id"])

    op.create_table(
        "otp_inbox",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("email_id", sa.String(200), nullable=False),
        sa.Column("sender", sa.String(200), nullable=False, server_default=""),
        sa.Column("subject", sa.String(300), nullable=False, server_default=""),
        sa.Column("otp_code", sa.String(16), nullable=False),
        sa.Column("received_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("is_used", sa.Boolean(), nullable=False, server_default=sa.false()),
    )
    op.create_index("ix_otp_inbox_email_id", "otp_inbox", ["email_id"])

    op.create_table(
        "pnr_watches",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("pnr", sa.String(24), nullable=False),
        sa.Column("passenger_last_name", sa.String(100), nullable=False, server_default=""),
        sa.Column("vendor_code", sa.String(40), nullable=False, server_default="indigo"),
        sa.Column("source_channel", sa.String(30), nullable=False, server_default="ndc_api"),
        sa.Column("ndc_order_id", sa.String(64), nullable=True),
        sa.Column("airline_code", sa.String(16), nullable=False, server_default="6E"),
        sa.Column("origin", sa.String(8), nullable=False),
        sa.Column("destination", sa.String(8), nullable=False),
        sa.Column("travel_date", sa.Date(), nullable=False),
        sa.Column("flight_number", sa.String(24), nullable=False),
        sa.Column("cabin", sa.String(40), nullable=False, server_default="Economy"),
        sa.Column("fare_family", sa.String(60), nullable=True),
        sa.Column("fare_basis", sa.String(40), nullable=True),
        sa.Column("corporate_code", sa.String(60), nullable=True),
        sa.Column("is_corporate", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("fare_rules_json", sa.Text(), nullable=True),
        sa.Column("pax_count", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("paid_fare", sa.Float(), nullable=False),
        sa.Column("estimated_reissue_fee", sa.Float(), nullable=False, server_default="0"),
        sa.Column("min_savings_alert", sa.Float(), nullable=False, server_default="200"),
        sa.Column("last_observed_fare", sa.Float(), nullable=True),
        sa.Column("last_notified_fare", sa.Float(), nullable=True),
        sa.Column("notify_target", sa.String(200), nullable=True),
        sa.Column("status", sa.String(30), nullable=False, server_default="active"),
        sa.Column("interval_minutes", sa.Integer(), nullable=False, server_default="480"),
        sa.Column("last_checked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("next_check_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("last_error", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_pnr_watches_pnr", "pnr_watches", ["pnr"])
    op.create_index("ix_pnr_watches_ndc_order_id", "pnr_watches", ["ndc_order_id"])
    op.create_index("ix_pnr_watches_corporate_code", "pnr_watches", ["corporate_code"])

    op.create_table(
        "fare_histories",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column(
            "pnr_watch_id",
            sa.String(24),
            sa.ForeignKey("pnr_watches.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("observed_fare", sa.Float(), nullable=False),
        sa.Column("fare_family", sa.String(60), nullable=True),
        sa.Column("fare_basis", sa.String(40), nullable=True),
        sa.Column("is_corporate", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("price_difference", sa.Float(), nullable=False, server_default="0"),
        sa.Column("checked_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_fare_histories_pnr_watch_id", "fare_histories", ["pnr_watch_id"])
    op.create_index("ix_fare_histories_checked_at", "fare_histories", ["checked_at"])

    op.create_table(
        "alerts",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column(
            "pnr_watch_id",
            sa.String(24),
            sa.ForeignKey("pnr_watches.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("pnr", sa.String(24), nullable=False),
        sa.Column("route", sa.String(20), nullable=False),
        sa.Column("flight_number", sa.String(24), nullable=False),
        sa.Column("vendor_code", sa.String(40), nullable=False),
        sa.Column("is_corporate", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("corporate_code", sa.String(60), nullable=True),
        sa.Column("old_fare", sa.Float(), nullable=False),
        sa.Column("new_fare", sa.Float(), nullable=False),
        sa.Column("net_savings", sa.Float(), nullable=False),
        sa.Column("channel", sa.String(40), nullable=False, server_default="in_app"),
        sa.Column("checked_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("sent_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_alerts_pnr_watch_id", "alerts", ["pnr_watch_id"])

    op.create_table(
        "job_runs",
        sa.Column("id", sa.String(24), primary_key=True),
        sa.Column("job_type", sa.String(40), nullable=False),
        sa.Column("trigger", sa.String(24), nullable=False, server_default="manual"),
        sa.Column("status", sa.String(24), nullable=False, server_default="running"),
        sa.Column("items_total", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("items_succeeded", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("items_failed", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("route_date_searches", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("error_summary", sa.Text(), nullable=True),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index("ix_job_runs_job_type", "job_runs", ["job_type"])


def downgrade() -> None:
    op.drop_table("job_runs")
    op.drop_table("alerts")
    op.drop_table("fare_histories")
    op.drop_table("pnr_watches")
    op.drop_table("otp_inbox")
    op.drop_table("vendor_connections")
    op.drop_table("ndc_connections")
