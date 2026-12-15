from collections.abc import Generator
from datetime import date, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

import app.db as db_module
from app.connectors.indigo import CONNECTORS, parse_transaction_report_csv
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


def test_transaction_report_csv_parser_handles_multi_leg_pax_and_cancellations() -> None:
    future_1 = (date.today() + timedelta(days=10)).strftime("%d-%b-%Y 10:00:00 AM")
    future_2 = (date.today() + timedelta(days=15)).strftime("%d-%b-%Y 06:30:00 PM")
    past_dep = (date.today() - timedelta(days=3)).strftime("%d-%b-%Y 08:00:00 AM")

    sample_csv = (
        "RecordLocator,PaymentStatus,PaymentAmount,PaxCount,Name1,ProductClass,Total,"
        "OtherSSRTotal,SEAT,FFWD,INFT,CNX,CXL,First Leg,First Leg Flight No,First Leg Dep Date,"
        "Second Leg,Second Leg Flight No,Second Leg Dep Date\n"
        f"PNR001,Approved,24000,2,Ravi Sharma,F,24000,0,1000,0,0,0,0,"
        f"DEL-BOM, 204,{future_1},BOM-DEL,618,{future_2}\n"
        f"PNR002,Approved,8000,1,Asha Rao,F,8000,0,0,0,0,0,0,CCU-DEL,204,{future_1},,,\n"
        f"PNR002,Approved,-8000,1,Asha Rao,F,0,0,0,0,0,0,0,CCU-DEL,204,{future_1},,,\n"
        f"PNR003,Approved,5000,1,Old Trip,F,5000,0,0,0,0,0,0,DEL-BOM,204,{past_dep},,,\n"
    )

    records = parse_transaction_report_csv(sample_csv)
    assert len(records) == 2
    assert {r.pnr for r in records} == {"PNR001"}
    assert records[0].passenger_last_name == "SHARMA"
    assert records[0].flight_number == "6E-204"
    # (24000 - 1000 seat) / 2 pax / 2 legs = 5750.0 per pax per leg
    assert records[0].paid_fare == 5750.0
    assert records[1].origin == "BOM"
    assert records[1].destination == "DEL"


def test_cron_clubs_same_route_and_date_into_single_search(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    search_calls: list[tuple[str, str, date, str]] = []
    orig_search = CONNECTORS["indigo"].search_flights

    def _spy_search(
        *,
        origin: str,
        destination: str,
        travel_date: date,
        cabin: str,
        session_data: str | None = None,
    ):
        search_calls.append((origin, destination, travel_date, cabin))
        return orig_search(
            origin=origin,
            destination=destination,
            travel_date=travel_date,
            cabin=cabin,
            session_data=session_data,
        )

    monkeypatch.setattr(CONNECTORS["indigo"], "search_flights", _spy_search)

    with TestClient(app) as client:
        _connect_fixture_account(client, "search_pricing", "otp+pricing@example.com")
        travel = str(date.today() + timedelta(days=12))
        for pnr, flt, fare in [("CLUB01", "6E-204", 6400), ("CLUB02", "6E-618", 6950)]:
            resp = client.post(
                "/api/v1/pnr-watches",
                json={
                    "pnr": pnr,
                    "passenger_last_name": "TEST",
                    "origin": "DEL",
                    "destination": "BOM",
                    "travel_date": travel,
                    "flight_number": flt,
                    "cabin": "Economy",
                    "paid_fare": fare,
                    "estimated_reissue_fee": 300,
                    "min_savings_alert": 200,
                },
            )
            assert resp.status_code == 201

        cron_resp = client.post("/api/v1/cron/check-pnrs")
        assert cron_resp.status_code == 200
        body = cron_resp.json()
        assert body["route_date_searches"] == 1
        assert body["checked"] == 2
        assert len(search_calls) == 1
