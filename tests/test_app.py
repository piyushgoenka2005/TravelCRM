from collections.abc import Generator
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

import app.db as db_module
from app.connectors.indigo import CONNECTORS, parse_transaction_report_csv
from app.connectors.indigo_ndc import ndc_connector, request_with_retry
from app.db import Base, NdcConnection, encrypt_secret, settings
from app.main import app
from app.monitor import IST_TZ, next_ist_check_slot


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
    monkeypatch.setattr(settings, "ndc_mode", "fixture")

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

        ndc_sync_resp = client.post("/api/v1/connectors/ndc/sync-pnrs")
        assert ndc_sync_resp.status_code == 409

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
        assert "checked_at" in alerts[0]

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
        assert watches[0]["interval_minutes"] == 480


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


def test_ndc_connect_sync_corporate_filtering_history_and_jobs() -> None:
    with TestClient(app) as client:
        ndc_resp = client.post(
            "/api/v1/connectors/ndc/connect",
            json={
                "environment": "sandbox",
                "agency_code": "KTCCU336",
                "client_id": "ndc_client_01",
                "client_secret": "ndc_secret_01",
                "api_key": "ndc_key_01",
            },
        )
        assert ndc_resp.status_code == 200
        assert ndc_resp.json()["status"] == "connected"
        assert ndc_resp.json()["token_expires_at"] is not None

        sync_resp = client.post("/api/v1/connectors/ndc/sync-pnrs")
        assert sync_resp.status_code == 200
        assert sync_resp.json()["fetched"] == 2
        assert sync_resp.json()["newly_enrolled"] == 2

        cron_resp = client.post("/api/v1/cron/check-pnrs")
        assert cron_resp.status_code == 200
        body = cron_resp.json()
        assert body["checked"] == 2

        watches = client.get("/api/v1/pnr-watches").json()
        corp_watch = next(w for w in watches if w["pnr"] == "CRP202")
        retail_watch = next(w for w in watches if w["pnr"] == "NDC101")

        # Corporate PNR (6200) must match Corporate offer (5150), NOT retail Saver (4790)
        assert corp_watch["is_corporate"] is True
        assert corp_watch["last_observed_fare"] == 5150.0
        assert retail_watch["last_observed_fare"] == 4790.0

        # FareHistory and JobRun audit rows created
        hist = client.get(f"/api/v1/pnr-watches/{corp_watch['id']}/fare-history").json()
        assert len(hist) == 1
        assert hist[0]["observed_fare"] == 5150.0
        assert hist[0]["price_difference"] == 1050.0

        alerts = client.get("/api/v1/alerts").json()
        corp_alert = next(a for a in alerts if a["pnr"] == "CRP202")
        assert corp_alert["is_corporate"] is True
        assert corp_alert["corporate_code"] == "CORP-ACME"
        assert corp_alert["price_difference"] == 1050.0

        jobs = client.get("/api/v1/jobs").json()
        assert len(jobs) >= 2
        assert jobs[0]["status"] == "completed"


def test_ndc_proactive_token_renewal_and_retry_backoff(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    conn = NdcConnection(
        id="ndc_test_01",
        provider="indigo_ndc",
        environment="sandbox",
        agency_code="KTCCU336",
        client_id="client_abc",
        encrypted_client_secret=encrypt_secret("secret_xyz"),
        encrypted_access_token=encrypt_secret("stale_token"),
        token_expires_at=datetime.now(UTC) + timedelta(seconds=30),
        status="connected",
    )
    renewed = ndc_connector.ensure_valid_token(conn, refresh_skew_seconds=120)
    assert renewed != "stale_token"
    assert conn.token_expires_at > datetime.now(UTC) + timedelta(minutes=10)

    attempts = {"count": 0}

    def _fake_http(method: str, url: str, **kwargs):
        attempts["count"] += 1
        req = httpx.Request(method, url)
        if attempts["count"] < 2:
            return httpx.Response(429, headers={"Retry-After": "0"}, request=req)
        return httpx.Response(200, json={"ok": True}, request=req)

    monkeypatch.setattr(httpx, "request", _fake_http)
    resp = request_with_retry("GET", "https://example.test/ndc", max_attempts=3)
    assert resp.status_code == 200
    assert attempts["count"] == 2


def test_ist_schedule_slots_06_14_22() -> None:
    morning = datetime(2026, 12, 15, 5, 30, tzinfo=IST_TZ).astimezone(UTC)
    assert next_ist_check_slot(morning).astimezone(IST_TZ).hour == 6

    afternoon = datetime(2026, 12, 15, 10, 0, tzinfo=IST_TZ).astimezone(UTC)
    assert next_ist_check_slot(afternoon).astimezone(IST_TZ).hour == 14

    night = datetime(2026, 12, 15, 18, 0, tzinfo=IST_TZ).astimezone(UTC)
    assert next_ist_check_slot(night).astimezone(IST_TZ).hour == 22

    late = datetime(2026, 12, 15, 22, 30, tzinfo=IST_TZ).astimezone(UTC)
    next_slot_ist = next_ist_check_slot(late).astimezone(IST_TZ)
    assert (next_slot_ist.day, next_slot_ist.hour) == (16, 6)


def test_gmail_imap_otp_capture_and_auto_relogin(monkeypatch: pytest.MonkeyPatch) -> None:
    import email.message
    from email.utils import format_datetime

    import app.imap_otp as imap_module
    from app.connectors.indigo import PortalSessionExpiredError

    assert imap_module.normalize_app_password("abcd efgh ijkl mnop") == "abcdefghijklmnop"

    msg = email.message.EmailMessage()
    msg["From"] = "noreply@goindigo.in"
    msg["Subject"] = "IndiGo Agent Portal Login Verification"
    msg["Date"] = format_datetime(datetime.now(UTC))
    msg.set_content("Your IndiGo verification OTP is 739104. Valid for 10 minutes.")
    raw_bytes = msg.as_bytes()

    class _FakeIMAP:
        def __init__(self, host: str, port: int, timeout: int = 15) -> None:
            self.host = host
            self.port = port

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

        def login(self, user: str, pwd: str):
            assert pwd == "abcdefghijklmnop"
            return ("OK", [b"Logged in"])

        def select(self, mailbox: str, readonly: bool = True):
            return ("OK", [b"1"])

        def search(self, charset, criterion: str):
            return ("OK", [b"101"])

        def fetch(self, msg_id: bytes, query: str):
            return ("OK", [(b"101 (RFC822)", raw_bytes)])

    monkeypatch.setattr(imap_module.imaplib, "IMAP4_SSL", _FakeIMAP)
    code = imap_module.fetch_recent_indigo_otp(
        "agency@gmail.com",
        "abcd efgh ijkl mnop",
        since_utc=datetime.now(UTC) - timedelta(minutes=1),
    )
    assert code == "739104"

    # Also verify auto-relogin + main_pnr fare check fallback when session expires mid-check
    orig_search = CONNECTORS["indigo"].search_flights
    attempts = {"count": 0}

    def _flaky_search(**kwargs):
        attempts["count"] += 1
        if attempts["count"] == 1:
            raise PortalSessionExpiredError("IndiGo session signed out.")
        return orig_search(
            origin=kwargs["origin"],
            destination=kwargs["destination"],
            travel_date=kwargs["travel_date"],
            cabin=kwargs["cabin"],
            session_data=kwargs.get("session_data"),
        )

    monkeypatch.setattr(CONNECTORS["indigo"], "search_flights", _flaky_search)

    with TestClient(app) as client:
        _connect_fixture_account(client, "main_pnr", "agency@gmail.com")
        client.post("/api/v1/connectors/indigo/sync-pnrs")

        # Seed unused OTP in webhook inbox for auto-relogin in fixture mode
        client.post(
            "/api/v1/webhooks/inbound-email",
            json={
                "to": "agency@gmail.com",
                "from": "noreply@goindigo.in",
                "subject": "IndiGo OTP",
                "text": "OTP is 615243",
            },
        )

        # Should use main_pnr fallback, catch PortalSessionExpiredError, relogin, and succeed
        cron_resp = client.post("/api/v1/cron/check-pnrs?enforce_due=false")
        assert cron_resp.status_code == 200
        body = cron_resp.json()
        assert body["checked"] == 1
        assert body["succeeded"] == 1
        assert body["failed"] == 0
        assert attempts["count"] == 2

        # When session expires again WITHOUT a queued webhook/IMAP OTP, return 409 otp_required
        attempts["count"] = 0
        otp_prompt_resp = client.post("/api/v1/cron/check-pnrs?enforce_due=false")
        assert otp_prompt_resp.status_code == 409
        prompt_body = otp_prompt_resp.json()
        assert prompt_body["otp_required"] is True
        assert prompt_body["account_role"] == "main_pnr"
        assert prompt_body["otp_email_id"] == "agency@gmail.com"

        # Resending OTP & manually submitting OTP recovers cleanly
        resend_resp = client.post(
            "/api/v1/connectors/indigo/retrigger-otp",
            json={"account_role": "main_pnr"},
        )
        assert resend_resp.status_code == 200
        verify_resp = client.post(
            "/api/v1/connectors/indigo/verify-otp",
            json={"account_role": "main_pnr", "otp_code": "889900"},
        )
        assert verify_resp.status_code == 200
        assert verify_resp.json()["status"] == "connected"

        # And retry succeeds
        attempts["count"] = 2
        retry_resp = client.post("/api/v1/cron/check-pnrs?enforce_due=false")
        assert retry_resp.status_code == 200
        assert retry_resp.json()["succeeded"] == 1


def test_async_background_job_progress_otp_resume_and_cancel(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import time as py_time

    from app.connectors.indigo import PortalSessionExpiredError

    orig_search = CONNECTORS["indigo"].search_flights
    visited: list[tuple[str, date]] = []
    fail_second = {"active": True}

    def _ordered_search(**kwargs):
        visited.append((kwargs["origin"], kwargs["travel_date"]))
        if fail_second["active"] and len(visited) == 2:
            fail_second["active"] = False
            raise PortalSessionExpiredError("IndiGo session signed out.")
        return orig_search(
            origin=kwargs["origin"],
            destination=kwargs["destination"],
            travel_date=kwargs["travel_date"],
            cabin=kwargs["cabin"],
            session_data=kwargs.get("session_data"),
        )

    monkeypatch.setattr(CONNECTORS["indigo"], "search_flights", _ordered_search)

    with TestClient(app) as client:
        _connect_fixture_account(client, "main_pnr", "agency@gmail.com")
        later_date = date.today() + timedelta(days=25)
        sooner_date = date.today() + timedelta(days=3)

        # Enroll later date first, sooner date second — async runner must sort soonest first
        for pnr, orig, dest, tdate in [
            ("LATER1", "CCU", "BOM", later_date),
            ("SOON01", "DEL", "BOM", sooner_date),
        ]:
            res = client.post(
                "/api/v1/pnr-watches",
                json={
                    "pnr": pnr,
                    "passenger_last_name": "TEST",
                    "origin": orig,
                    "destination": dest,
                    "travel_date": str(tdate),
                    "flight_number": "6E-204",
                    "cabin": "Economy",
                    "paid_fare": 6000,
                },
            )
            assert res.status_code == 201

        start_resp = client.post("/api/v1/price-watch/run-async", json={"enforce_due": False})
        assert start_resp.status_code == 202
        job_id = start_resp.json()["id"]

        # Poll until paused on mid-batch OTP
        polled = None
        for _ in range(40):
            polled = client.get(f"/api/v1/jobs/{job_id}").json()
            if polled["status"] != "running":
                break
            py_time.sleep(0.05)

        assert polled is not None
        assert polled["status"] == "awaiting_otp"
        assert polled["buckets_total"] == 2
        assert polled["buckets_completed"] == 1
        assert polled["otp_challenge"]["account_role"] == "main_pnr"
        # Soonest departure was checked first
        assert visited[0] == ("DEL", sooner_date)

        # Verify OTP manually and resume only remaining buckets
        v_resp = client.post(
            "/api/v1/connectors/indigo/verify-otp",
            json={"account_role": "main_pnr", "otp_code": "112233"},
        )
        assert v_resp.status_code == 200

        visited.clear()
        resume_resp = client.post(
            "/api/v1/price-watch/run-async",
            json={"enforce_due": False, "resume_job_id": job_id},
        )
        assert resume_resp.status_code == 202
        resume_id = resume_resp.json()["id"]

        resumed = None
        for _ in range(40):
            resumed = client.get(f"/api/v1/jobs/{resume_id}").json()
            if resumed["status"] != "running":
                break
            py_time.sleep(0.05)

        assert resumed is not None
        assert resumed["status"] == "completed"
        assert resumed["buckets_total"] == 1
        assert resumed["buckets_completed"] == 1
        assert resumed["items_succeeded"] == 1
        # Already-checked SOON01 bucket was skipped; only LATER1 ran
        assert visited == [("CCU", later_date)]

        # Cancel endpoint marks completed job or non-running job cleanly
        cancel_resp = client.post(f"/api/v1/jobs/{resume_id}/cancel")
        assert cancel_resp.status_code == 200


