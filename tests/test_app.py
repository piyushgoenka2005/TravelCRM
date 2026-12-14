from collections.abc import Generator
from datetime import date, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

import app.db as db_module
from app.db import Base, settings
from app.main import app


@pytest.fixture(autouse=True)
def isolated_test_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Generator[None, None, None]:
    """Run every test against an isolated temporary SQLite DB and fixture mode."""
    test_db_path = tmp_path / "test_travel_watch.db"
    test_engine = create_engine(
        f"sqlite:///{test_db_path}",
        connect_args={"check_same_thread": False},
    )
    TestSessionLocal = sessionmaker(bind=test_engine, autocommit=False, autoflush=False)

    monkeypatch.setattr(db_module, "engine", test_engine)
    monkeypatch.setattr(db_module, "SessionLocal", TestSessionLocal)
    monkeypatch.setattr(settings, "indigo_mode", "fixture")

    Base.metadata.create_all(bind=test_engine)
    try:
        yield
    finally:
        test_engine.dispose()


def _connect_fixture_account(client: TestClient, role: str, email: str) -> None:
    resp = client.post(
        "/api/v1/connectors/indigo/connect",
        json={
            "account_role": role,
            "login_id": f"agent_{role}",
            "password": "secret-password",
            "otp_email_id": email,
        },
    )
    assert resp.status_code == 200
    assert resp.json()["status"] == "awaiting_otp"

    hook = client.post(
        "/api/v1/webhooks/inbound-email",
        json={
            "to": email,
            "from": "noreply@goindigo.in",
            "subject": "IndiGo Login Verification",
            "text": "Your IndiGo OTP code is 482910. Valid for 10 mins.",
        },
    )
    assert hook.status_code == 200
    assert hook.json()["otp_caught"] is True


def test_health_endpoint() -> None:
    with TestClient(app) as client:
        resp = client.get("/api/v1/health")
        assert resp.status_code == 200
        assert resp.json()["status"] == "ok"


def test_disconnected_indigo_accounts_reject_sync_and_search() -> None:
    with TestClient(app) as client:
        sync_resp = client.post("/api/v1/connectors/indigo/sync-pnrs")
        assert sync_resp.status_code == 409

        search_resp = client.post(
            "/api/v1/search/flights",
            json={
                "origin": "CCU",
                "destination": "DEL",
                "travel_date": str(date.today() + timedelta(days=7)),
                "cabin": "Economy",
            },
        )
        assert search_resp.status_code == 409


def test_dual_account_indigo_connect_and_otp_webhook() -> None:
    with TestClient(app) as client:
        _connect_fixture_account(client, "search_pricing", "otp+pricing@example.com")
        conns = client.get("/api/v1/connectors").json()
        assert len(conns) == 1
        assert conns[0]["status"] == "connected"
        assert conns[0]["account_role"] == "search_pricing"


def test_meta_search_pnr_sync_alert_deduplication_and_delete() -> None:
    with TestClient(app) as client:
        _connect_fixture_account(client, "main_pnr", "otp+main@example.com")
        _connect_fixture_account(client, "search_pricing", "otp+pricing@example.com")

        travel = date.today() + timedelta(days=14)
        search_resp = client.post(
            "/api/v1/search/flights",
            json={
                "origin": "CCU",
                "destination": "DEL",
                "travel_date": str(travel),
                "cabin": "Economy",
            },
        )
        assert search_resp.status_code == 200
        offers = search_resp.json()["results"]
        assert len(offers) >= 1
        assert offers[0]["total_fare"] <= offers[-1]["total_fare"]

        sync_resp = client.post("/api/v1/connectors/indigo/sync-pnrs")
        assert sync_resp.status_code == 200
        assert sync_resp.json()["newly_enrolled"] == 1

        cron_resp = client.post("/api/v1/cron/check-pnrs")
        assert cron_resp.status_code == 200
        assert cron_resp.json()["checked"] == 1
        assert cron_resp.json()["results"][0]["alert_sent"] is True

        # Second check should NOT duplicate alert for the same fare
        watches = client.get("/api/v1/pnr-watches").json()
        watch_id = watches[0]["id"]
        second_check = client.post(f"/api/v1/pnr-watches/{watch_id}/check").json()
        assert second_check["alert_sent"] is False
        alerts = client.get("/api/v1/alerts").json()
        assert len(alerts) == 1
        assert alerts[0]["passenger_last_name"] == "SHARMA"
        assert alerts[0]["travel_date"] == str(travel)

        # Deleting the watch removes it cleanly
        del_resp = client.delete(f"/api/v1/pnr-watches/{watch_id}")
        assert del_resp.status_code == 200
        assert client.get("/api/v1/pnr-watches").json() == []


def test_cron_auto_syncs_and_checks_without_manual_sync() -> None:
    with TestClient(app) as client:
        _connect_fixture_account(client, "main_pnr", "otp+main@example.com")
        _connect_fixture_account(client, "search_pricing", "otp+pricing@example.com")

        cron_resp = client.post("/api/v1/cron/check-pnrs")
        assert cron_resp.status_code == 200
        body = cron_resp.json()
        assert body["synced_fetched"] == 1
        assert body["synced_new"] == 1
        assert body["checked"] == 1
        assert body["results"][0]["alert_sent"] is True
        watches = client.get("/api/v1/pnr-watches").json()
        assert watches[0]["interval_minutes"] == 360


def test_manual_otp_verification_completes_connection() -> None:
    with TestClient(app) as client:
        conn_resp = client.post(
            "/api/v1/connectors/indigo/connect",
            json={
                "account_role": "main_pnr",
                "login_id": "agent_manual",
                "password": "secret-password",
                "otp_email_id": "manual@example.com",
            },
        )
        assert conn_resp.status_code == 200
        assert conn_resp.json()["status"] == "awaiting_otp"

        verify_resp = client.post(
            "/api/v1/connectors/indigo/verify-otp",
            json={"account_role": "main_pnr", "otp_code": "123456"},
        )
        assert verify_resp.status_code == 200
        assert verify_resp.json()["status"] == "connected"
