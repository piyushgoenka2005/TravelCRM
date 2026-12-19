from collections.abc import Generator
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

import app.db as db_module
import app.monitor as monitor_module
from app.connectors.base import FlightOffer
from app.connectors.indigo import (
    CONNECTORS,
    _open_flight_search_page,
    _parse_flight_search_json,
    analyze_transaction_report_csv,
    parse_transaction_report_csv,
)
from app.connectors.indigo_guard import (
    INDIGO_WHITELISTED_ORIGINS,
    CircuitOpenError,
    IndiGoCircuitBreaker,
    IndiGoRateLimiter,
    ManualWebOtpProvider,
    RequestPriority,
    SearchWindowClosedError,
    clamp_otp_timeout_seconds,
    get_supplier_guard,
    indigo_guard,
    is_whitelisted_indigo_url,
    seconds_until_office_hours,
)
from app.connectors.indigo_ndc import ndc_connector, request_with_retry
from app.db import (
    AgencyTenant,
    Base,
    NdcConnection,
    PriceWatch,
    VendorConnection,
    encrypt_secret,
    settings,
)
from app.main import app
from app.monitor import (
    IST_TZ,
    ensure_price_watch_for_pnr_record,
    evaluate_price_watch_against_offers,
    fetch_live_offers_for_bucket,
    next_ist_check_slot,
)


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
    # Strict live-search rules are exercised by dedicated tests; relax them elsewhere.
    monkeypatch.setattr(settings, "indigo_search_requires_login", False)
    monkeypatch.setattr(settings, "indigo_office_hours_only", False)
    monkeypatch.setattr(settings, "indigo_background_min_gap_seconds", 0)
    monkeypatch.setattr(settings, "indigo_background_max_gap_seconds", 0)
    monkeypatch.setattr(settings, "indigo_capture_search_samples", False)
    # Older tests drive the main account through the fixture connector.
    monkeypatch.setattr(settings, "indigo_main_account_automation", True)
    # Older tests assert raw fare differences; rebook cost is covered by dedicated tests.
    monkeypatch.setattr(settings, "indigo_estimated_rebook_cost_per_pax", 0.0)
    limiter = get_supplier_guard("indigo_6e").rate_limiter
    limiter._next_allowed_at = 0.0
    limiter._next_background_at = 0.0
    limiter._recent_timestamps.clear()

    Base.metadata.create_all(bind=test_engine)
    indigo_guard.circuit_breaker.reset_manual()
    indigo_guard.set_status("idle", None)
    try:
        yield
    finally:
        indigo_guard.circuit_breaker.reset_manual()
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


def test_flight_search_redirect_from_explore_destination_returns_to_homepage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _Response:
        status = 200

    class _Page:
        def __init__(self) -> None:
            self.url = ""
            self.visited: list[str] = []

        def goto(self, url: str, **_kwargs) -> _Response:
            self.visited.append(url)
            self.url = (
                "https://www.goindigo.in/explore-destination.html"
                if len(self.visited) == 1
                else url
            )
            return _Response()

        def inner_text(self, _selector: str) -> str:
            return ""

        def locator(self, selector: str) -> "_Locator":
            return _Locator(selector)

    class _Locator:
        def __init__(self, selector: str) -> None:
            self.selector = selector

        def count(self) -> int:
            # The block check looks for CAPTCHA iframes; this fake page has none.
            return 0

        def wait_for(self, *, state: str, timeout: int) -> None:
            assert self.selector == ".search-widget-form-body__from"
            assert state == "visible"
            assert timeout == 15000

    monkeypatch.setattr(settings, "indigo_search_url", "https://www.goindigo.in/")
    page = _Page()

    _open_flight_search_page(page)

    assert page.visited == [
        "https://www.goindigo.in/",
        "https://www.goindigo.in/",
    ]


def test_health_endpoint() -> None:
    with TestClient(app) as client:
        resp = client.get("/api/v1/health")
        assert resp.status_code == 200
        assert resp.json()["status"] == "ok"


def test_disconnected_accounts_block_sync_and_live_search(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "indigo_search_requires_login", True)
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
                "flight_number": "6E-204",
                "pax_count": 2,
            },
        )
        assert search_resp.status_code == 200
        body = search_resp.json()
        assert body["results"] == []
        assert "secondary IndiGo search account is not connected" in str(body)


def test_indigo_parser_matches_exact_flight_and_marks_multi_pax_incomparable() -> None:
    def journey(flight_number: str) -> dict:
        return {
            "isSold": False,
            "designator": {
                "origin": "CCU",
                "destination": "DEL",
                "departure": "2030-01-15T07:30:00+05:30",
                "arrival": "2030-01-15T09:50:00+05:30",
            },
            "segments": [
                {"identifier": {"carrierCode": "6E", "identifier": flight_number}}
            ],
            "passengerFares": [
                {
                    "isActive": True,
                    "totalFareAmount": 4850,
                    "productClass": "R",
                    "FareClass": "Economy",
                }
            ],
        }

    offers = _parse_flight_search_json(
        {
            "data": {
                "trips": [
                    {
                        "journeysAvailable": [
                            journey("204"),
                            journey("618"),
                        ]
                    }
                ]
            }
        },
        origin="CCU",
        destination="DEL",
        travel_date=date(2030, 1, 15),
        cabin="Economy",
        flight_number="6E-204",
        passenger_count=2,
    )

    assert len(offers) == 1
    assert offers[0].flight_number == "6E-204"
    assert offers[0].departure_time.date() == date(2030, 1, 15)
    assert offers[0].total_fare == 4850
    assert offers[0].comparison_status == "incomplete"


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
        "RecordLocator,PaymentStatus,PaymentAmount,PaxCount,Name1,ProductClass,Total,BaseFare,"
        "OtherSSRTotal,SEAT,FFWD,INFT,CNX,CXL,First Leg,First Leg Flight No,First Leg Dep Date,"
        "Second Leg,Second Leg Flight No,Second Leg Dep Date\n"
        f"PNR001,Approved,24000,2,Ravi Sharma,F,24000,20000,0,1000,0,0,0,0,"
        f"DEL-BOM, 204,{future_1},BOM-DEL,618,{future_2}\n"
        f"PNR002,Approved,8000,1,Asha Rao,F,8000,7000,0,0,0,0,0,0,CCU-DEL,204,{future_1},,,\n"
        f"PNR002,Approved,-8000,1,Asha Rao,F,-8000,-7000,0,0,0,0,0,0,CCU-DEL,204,{future_1},,,\n"
        f"PNR003,Approved,5000,1,Old Trip,F,5000,4000,0,0,0,0,0,0,DEL-BOM,204,{past_dep},,,\n"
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

    def _spy_search(**kwargs):
        # Forward every argument the monitor passes (corporate code, pax, account, ...).
        search_calls.append(
            (kwargs["origin"], kwargs["destination"], kwargs["travel_date"], kwargs["cabin"])
        )
        return orig_search(**kwargs)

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

    # Search session expires mid-check: only the secondary search account re-logs in
    # (OTP from the inbox) and searches again; the main booking account is never used.
    monkeypatch.setattr(settings, "indigo_search_requires_login", True)
    orig_search = CONNECTORS["indigo"].search_flights
    attempts = {"count": 0}
    roles_used: list[str | None] = []

    def _flaky_search(**kwargs):
        attempts["count"] += 1
        roles_used.append(kwargs.get("account_role"))
        if attempts["count"] == 1:
            raise PortalSessionExpiredError("IndiGo session signed out.")
        return orig_search(
            origin=kwargs["origin"],
            destination=kwargs["destination"],
            travel_date=kwargs["travel_date"],
            cabin=kwargs["cabin"],
            session_data=kwargs.get("session_data"),
            account_role=kwargs.get("account_role", "search_pricing"),
        )

    monkeypatch.setattr(CONNECTORS["indigo"], "search_flights", _flaky_search)

    with TestClient(app) as client:
        _connect_fixture_account(client, "main_pnr", "agency@gmail.com")
        _connect_fixture_account(client, "search_pricing", "pricing@gmail.com")
        client.post("/api/v1/connectors/indigo/sync-pnrs")

        # Seed unused OTP for the search account for auto-relogin in fixture mode
        client.post(
            "/api/v1/webhooks/inbound-email",
            json={
                "to": "pricing@gmail.com",
                "from": "noreply@goindigo.in",
                "subject": "IndiGo OTP",
                "text": "OTP is 615243",
            },
        )

        cron_resp = client.post("/api/v1/cron/check-pnrs?enforce_due=false")
        assert cron_resp.status_code == 200
        body = cron_resp.json()
        assert body["checked"] == 1
        assert body["succeeded"] == 1
        assert body["failed"] == 0
        assert attempts["count"] == 2
        assert roles_used == ["search_pricing", "search_pricing"]

        # When the session expires again WITHOUT a queued OTP, ask for the search account's OTP
        attempts["count"] = 0
        otp_prompt_resp = client.post("/api/v1/cron/check-pnrs?enforce_due=false")
        assert otp_prompt_resp.status_code == 409
        prompt_body = otp_prompt_resp.json()
        assert prompt_body["otp_required"] is True
        assert prompt_body["account_role"] == "search_pricing"
        assert prompt_body["otp_email_id"] == "pricing@gmail.com"

        # Resending OTP & manually submitting OTP recovers cleanly
        resend_resp = client.post(
            "/api/v1/connectors/indigo/retrigger-otp",
            json={"account_role": "search_pricing"},
        )
        assert resend_resp.status_code == 200
        verify_resp = client.post(
            "/api/v1/connectors/indigo/verify-otp",
            json={"account_role": "search_pricing", "otp_code": "889900"},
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
            account_role=kwargs.get("account_role", "search_pricing"),
        )

    # Search session expiry must pause the job for the secondary search account's OTP.
    monkeypatch.setattr(settings, "indigo_search_requires_login", True)
    monkeypatch.setattr(CONNECTORS["indigo"], "search_flights", _ordered_search)

    with TestClient(app) as client:
        _connect_fixture_account(client, "search_pricing", "pricing@gmail.com")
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
        assert polled["otp_challenge"]["account_role"] == "search_pricing"
        # Soonest departure was checked first
        assert visited[0] == ("DEL", sooner_date)

        # Verify OTP manually and resume only remaining buckets
        v_resp = client.post(
            "/api/v1/connectors/indigo/verify-otp",
            json={"account_role": "search_pricing", "otp_code": "112233"},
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
        checked_items = client.get("/api/v1/price-watches").json()["items"]
        assert len(checked_items) == 2
        assert all(item["current_amount"] is not None for item in checked_items)
        assert all(item["price_delta"] is not None for item in checked_items)
        for item in checked_items:
            snapshots = client.get(f"/api/v1/price-watches/{item['id']}/snapshots").json()
            assert len(snapshots) == 1

        # Cancel endpoint marks completed job or non-running job cleanly
        cancel_resp = client.post(f"/api/v1/jobs/{resume_id}/cancel")
        assert cancel_resp.status_code == 200


def test_indigo_web_guard_whitelist_breaker_limiter_and_endpoints() -> None:
    import threading
    import time as py_time

    # 1) Exact 6 whitelisted origins
    assert len(INDIGO_WHITELISTED_ORIGINS) == 6
    for origin in INDIGO_WHITELISTED_ORIGINS:
        assert is_whitelisted_indigo_url(f"{origin}/v1/availability") is True
    assert is_whitelisted_indigo_url("https://evil.goindigo.in.attacker.com/test") is False
    assert is_whitelisted_indigo_url("https://www.google.com") is False

    # 2) Exponential backoff circuit breaker: 5m -> 15m -> 30m (capped)
    fake_now = {"t": 1000.0}
    breaker = IndiGoCircuitBreaker(clock=lambda: fake_now["t"])
    assert breaker.record_block(status_code=429) == 300
    assert breaker.record_block(body_text="Your access has been restricted") == 900
    assert breaker.record_block(status_code=403) == 1800
    assert breaker.record_block(body_text="Access Denied") == 1800
    with pytest.raises(CircuitOpenError):
        breaker.assert_closed()
    breaker.reset_manual()
    assert breaker.is_open() is False

    # 3) Priority rate limiter: concurrency=1 & LIVE_USER preempts BACKGROUND
    assert indigo_guard.rate_limiter.max_per_minute == 3
    assert indigo_guard.rate_limiter.min_cooldown_ms == 15000
    assert indigo_guard.rate_limiter.max_cooldown_ms == 25000
    limiter = IndiGoRateLimiter(
        circuit_breaker=breaker,
        min_cooldown_ms=0,
        max_cooldown_ms=0,
        jitter_min_ms=0,
        jitter_max_ms=0,
    )
    order: list[str] = []
    started = threading.Event()
    release = threading.Event()

    def _holder() -> None:
        started.set()
        release.wait(timeout=2.0)
        order.append("holder")

    t1 = threading.Thread(
        target=lambda: limiter.run(_holder, priority=RequestPriority.BACKGROUND, apply_pacing=False)
    )
    t1.start()
    assert started.wait(timeout=1.0)
    py_time.sleep(0.05)

    t_bg = threading.Thread(
        target=lambda: limiter.run(
            lambda: order.append("bg"), priority=RequestPriority.BACKGROUND, apply_pacing=False
        )
    )
    t_live = threading.Thread(
        target=lambda: limiter.run(
            lambda: order.append("live"), priority=RequestPriority.LIVE_USER, apply_pacing=False
        )
    )
    t_bg.start()
    py_time.sleep(0.02)
    t_live.start()
    py_time.sleep(0.05)
    release.set()
    t1.join(timeout=2.0)
    t_bg.join(timeout=2.0)
    t_live.join(timeout=2.0)
    assert order == ["holder", "live", "bg"]

    # 4) Manual OTP provider & configurable timeout bounds
    provider = ManualWebOtpProvider()
    assert provider.auto_capture_otp(account_role="main_pnr", login_id="ID", email_id="a@b.com") is None
    assert clamp_otp_timeout_seconds(30) == 120
    assert clamp_otp_timeout_seconds(600) == 300

    # 5) Web guard endpoints
    with TestClient(app) as client:
        guard = client.get("/api/v1/connectors/indigo/guard-status")
        assert guard.status_code == 200
        g_body = guard.json()
        assert g_body["session_partition"] == "persist:b2c-indigo"
        assert g_body["rate_limiter"]["concurrency"] == 1
        assert g_body["rate_limiter"]["max_per_minute"] == 3
        assert g_body["rate_limiter"]["max_per_hour"] == 60
        assert len(g_body["whitelisted_origins"]) == 6

        indigo_guard.trip_block(status_code=429)
        opened = client.get("/api/v1/connectors/indigo/guard-status").json()
        assert opened["circuit_breaker"]["state"] == "open"
        assert opened["circuit_breaker"]["status_label"] == "rate_limited"

        reset_resp = client.post("/api/v1/connectors/indigo/reset-cooldown")
        assert reset_resp.status_code == 200
        assert reset_resp.json()["circuit_breaker"]["state"] == "closed"

        mb_resp = client.post(
            "/api/v1/connectors/indigo/manage-booking",
            json={"pnr": "Q7C9KL", "last_name": "KHAITAN"},
        )
        assert mb_resp.status_code == 200
        assert mb_resp.json()["result"]["pnr"] == "Q7C9KL"


def test_saas_price_watch_dedup_adaptive_snapshots_failure_streak_and_breaker(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.monitor import compute_adaptive_next_check_at

    # 1) Adaptive frequency: <7d => 4-6h vs >7d => 12-24h
    now = datetime.now(UTC)
    near_next = compute_adaptive_next_check_at(now + timedelta(days=3), now, apply_jitter=False)
    far_next = compute_adaptive_next_check_at(now + timedelta(days=20), now, apply_jitter=False)
    assert timedelta(hours=4) <= (near_next - now) <= timedelta(hours=6)
    assert timedelta(hours=12) <= (far_next - now) <= timedelta(hours=24)

    with TestClient(app) as client:
        _connect_fixture_account(client, "search_pricing", "otp+pricing@example.com")

        # Feature gate check
        off_resp = client.patch(
            "/api/v1/tenants/current",
            json={"price_watch_enabled": False},
        )
        assert off_resp.status_code == 200
        gated_resp = client.post(
            "/api/v1/price-watches",
            json={
                "booking_ref": "BK-GATED",
                "supplier_code": "indigo_6e",
                "pnr": "GATE01",
                "flight_number": "6E-204",
                "origin": "DEL",
                "destination": "BOM",
                "depart_at": (now + timedelta(days=5)).isoformat(),
                "cabin_class": "Economy",
                "booked_amount": 650000,
                "currency": "INR",
            },
        )
        assert gated_resp.status_code == 403
        assert client.patch("/api/v1/tenants/current", json={"price_watch_enabled": True}).status_code == 200

        # Enroll two watches on same route/date to verify deduplicated scheduler tick
        depart_dt = (now + timedelta(days=5)).isoformat()
        for pnr, flt in [("SAAS01", "6E-204"), ("SAAS02", "6E-618")]:
            created = client.post(
                "/api/v1/price-watches",
                json={
                    "booking_ref": f"BK-{pnr}",
                    "supplier_code": "indigo_6e",
                    "pnr": pnr,
                    "passenger_last_name": "KUMAR",
                    "flight_number": flt,
                    "origin": "CCU",
                    "destination": "DEL",
                    "depart_at": depart_dt,
                    "cabin_class": "Economy",
                    "booked_amount": 650000,
                    "currency": "INR",
                },
            )
            assert created.status_code == 201

        with db_module.SessionLocal() as db:
            source = db.query(PriceWatch).filter_by(pnr="SAAS01").first()
            assert source is not None
            db.add(
                PriceWatch(
                    tenant_id=source.tenant_id,
                    booking_id=source.booking_id,
                    booking_ref=source.booking_ref,
                    service_type=source.service_type,
                    supplier_code=source.supplier_code,
                    pnr=source.pnr,
                    passenger_last_name=source.passenger_last_name,
                    flight_number=source.flight_number,
                    origin=source.origin,
                    destination=source.destination,
                    depart_at=source.depart_at,
                    arrive_at=source.arrive_at,
                    cabin_class=source.cabin_class,
                    corporate_code=source.corporate_code,
                    is_corporate=source.is_corporate,
                    booked_amount=source.booked_amount,
                    currency=source.currency,
                    status=source.status,
                    next_check_at=source.next_check_at,
                )
            )
            db.commit()

        before_tick = client.get("/api/v1/price-watches").json()
        assert before_tick["kpis"]["total_count"] == 2
        assert len(before_tick["items"]) == 2

        calls = {"count": 0}
        orig_search = CONNECTORS["indigo"].search_flights

        def _spy_search(**kwargs):
            calls["count"] += 1
            return orig_search(
                origin=kwargs["origin"],
                destination=kwargs["destination"],
                travel_date=kwargs["travel_date"],
                cabin=kwargs["cabin"],
                session_data=kwargs.get("session_data"),
            )

        monkeypatch.setattr(CONNECTORS["indigo"], "search_flights", _spy_search)

        tick_resp = client.post("/api/v1/price-watches/scheduler/tick?enforce_due=false")
        assert tick_resp.status_code == 200
        tick_body = tick_resp.json()
        assert tick_body["due_watches"] == 2
        assert tick_body["deduplicated_lookups"] == 1
        assert calls["count"] == 1

        list_body = client.get("/api/v1/price-watches?status=price_dropped").json()
        assert list_body["kpis"]["price_dropped_count"] == 2
        assert list_body["kpis"]["total_potential_savings_minor"] > 0
        w1 = list_body["items"][0]
        assert w1["status"] == "price_dropped"
        assert w1["price_delta"] > 0

        snaps = client.get(f"/api/v1/price-watches/{w1['id']}/snapshots").json()
        assert len(snaps) == 1
        assert snaps[0]["raw_fare_meta"]["flight_number"] in ("6E-204", "6E-618")

        # 3 consecutive failures transition to 'failing'; breaker deferral does NOT
        def _failing_search(**kwargs):
            raise RuntimeError("Invalid PNR or expired credentials")

        monkeypatch.setattr(CONNECTORS["indigo"], "search_flights", _failing_search)
        for _ in range(3):
            r = client.post(f"/api/v1/price-watches/{w1['id']}/recheck")
            assert r.status_code == 200

        failing_list = client.get("/api/v1/price-watches?status=failing").json()
        assert failing_list["kpis"]["failing_count"] >= 1
        failing_item = next(i for i in failing_list["items"] if i["id"] == w1["id"])
        assert failing_item["consecutive_failures"] == 3
        assert failing_item["failure_code"] == "CREDENTIALS_EXPIRED"

        # Resolve failure cleanly resets state
        resolved = client.patch(
            f"/api/v1/price-watches/{w1['id']}/status", json={"action": "resolve"}
        )
        assert resolved.status_code == 200
        assert resolved.json()["status"] == "active"
        assert resolved.json()["consecutive_failures"] == 0

        # Circuit breaker deferral leaves consecutive_failures untouched at 0
        indigo_guard.trip_block(status_code=429)
        deferred_tick = client.post("/api/v1/price-watches/scheduler/tick?enforce_due=false").json()
        assert deferred_tick["deferred_by_breaker"] >= 1
        after_breaker = client.get(f"/api/v1/price-watches?q={w1['pnr']}").json()["items"][0]
        assert after_breaker["consecutive_failures"] == 0

    from app.connectors.indigo import _is_target_closed_error

    assert _is_target_closed_error(
        RuntimeError("IndiGo flight search failed: Page.goto: Target page, context or browser has been closed")
    )
    assert not _is_target_closed_error(RuntimeError("Invalid PNR"))




_REPORT_HEADER = (
    "Transaction Date,PaymentDtm,RecordLocator,PaymentStatus,PaymentAmount,PaxCount,Name1,"
    "ProductClass,BookingPromoCode,Total,BaseFare,SEAT,CXL,CNX,"
    "First Leg,First Leg Flight No,First Leg Dep Date,"
    "Second Leg,Second Leg Flight No,Second Leg Dep Date\n"
)


def _report_row(
    pnr: str,
    paid_at: datetime,
    *,
    total: float,
    base: float,
    legs: list[tuple[str, str, date]],
    pax: int = 1,
    promo: str = "ckdia",
    product_class: str = "F",
    seat: float = 0,
    status: str = "Approved",
) -> str:
    leg_cells: list[str] = []
    for route, flight, dep in legs + [("", "", None)] * (2 - len(legs)):  # type: ignore[list-item]
        leg_cells += [route, flight, dep.strftime("%d-%b-%Y 10:30:00 AM") if dep else ""]
    return ",".join(
        [
            paid_at.strftime("%d-%b-%Y"),
            paid_at.strftime("%d-%b-%Y %I:%M:%S %p"),
            pnr,
            status,
            str(total),
            str(pax),
            "Meera Iyer",
            product_class,
            promo,
            str(total),
            str(base),
            str(seat),
            "0",
            "0",
            *leg_cells,
        ]
    ) + "\n"


def test_transaction_report_merges_rows_per_pnr_and_detects_state() -> None:
    today = date(2026, 12, 1)
    booked = datetime(2026, 11, 20, 10, 0)
    soon = date(2026, 12, 10)
    later = date(2026, 12, 20)
    gone = date(2026, 11, 25)
    csv_text = _REPORT_HEADER + "".join(
        [
            # ACTIVE1: booking + later seat add-on + partial refund of an add-on: still active.
            _report_row("ACTIVE1", booked, total=10000, base=8000, legs=[("DEL-BOM", " 204", soon)], pax=2),
            _report_row("ACTIVE1", booked + timedelta(hours=2), total=600, base=0, seat=600,
                        legs=[("DEL-BOM", " 204", soon)], pax=2),
            _report_row("ACTIVE1", booked + timedelta(days=1), total=-100, base=0,
                        legs=[("DEL-BOM", " 204", soon)], pax=2),
            # CANCEL1: base fare fully reversed -> cancelled even though some fee is retained.
            _report_row("CANCEL1", booked, total=9000, base=7500, legs=[("CCU-BLR", "6717", soon)]),
            _report_row("CANCEL1", booked + timedelta(days=2), total=-8801, base=-7500,
                        legs=[("CCU-BLR", "6717", soon)]),
            # CHANGE1: date change -> latest row carries the new flight/date.
            _report_row("CHANGE1", booked, total=6000, base=5000, legs=[("BOM-GOI", "311", soon)]),
            _report_row("CHANGE1", booked + timedelta(days=3), total=-6000, base=-5000,
                        legs=[("BOM-GOI", "315", later)]),
            _report_row("CHANGE1", booked + timedelta(days=3, minutes=1), total=7500, base=6200,
                        legs=[("BOM-GOI", "315", later)]),
            # OLDBOOK: only a refund inside the report window -> fare unknown, not enrolled.
            _report_row("OLDBOOK", booked, total=-2500, base=-2000, legs=[("HYD-COK", "6707", later)]),
            # FLOWN1: already departed.
            _report_row("FLOWN1", booked, total=5000, base=4000, legs=[("DEL-PNQ", "123", gone)]),
            # DECLINE: declined payment rows are ignored entirely.
            _report_row("DECLINE", booked, total=5000, base=4000, legs=[("DEL-PNQ", "124", soon)],
                        status="Declined"),
        ]
    )

    summary = analyze_transaction_report_csv(csv_text, reference_date=today)

    assert summary.is_transaction_report
    assert summary.active_pnrs == {"ACTIVE1", "CHANGE1"}
    assert summary.cancelled_pnrs == {"CANCEL1"}
    assert summary.unknown_fare_pnrs == {"OLDBOOK"}
    assert summary.flown_pnrs == {"FLOWN1"}

    by_pnr = {r.pnr: r for r in summary.records}
    active = by_pnr["ACTIVE1"]
    # (10000 + 600 - 100 total) - 600 seat add-on = 9900 for 2 pax on 1 leg
    assert active.paid_fare == 4950.0
    assert active.pax_count == 2
    assert active.corporate_code == "CKDIA"
    assert active.is_corporate is True
    assert active.fare_family == "F"
    assert active.cabin == "Economy"

    changed = by_pnr["CHANGE1"]
    assert (changed.flight_number, changed.travel_date) == ("6E-315", later)
    assert changed.paid_fare == 7500.0


def test_non_report_csv_is_rejected_by_import_endpoint() -> None:
    with TestClient(app) as client:
        resp = client.post(
            "/api/v1/connectors/indigo/import-transaction-report",
            json={"csv_text": "Name,Amount\nfoo,1\nbar,2\n"},
        )
        assert resp.status_code == 422


def test_import_transaction_report_enrols_and_retires_watches() -> None:
    today = datetime.now(IST_TZ).date()
    booked = datetime.combine(today - timedelta(days=5), datetime.min.time()) + timedelta(hours=10)
    first_dep = today + timedelta(days=12)
    new_dep = today + timedelta(days=20)

    initial = _REPORT_HEADER + "".join(
        [
            _report_row("KEEP01", booked, total=8000, base=6500, legs=[("DEL-BOM", "204", first_dep)]),
            _report_row("CANC01", booked, total=9000, base=7000, legs=[("CCU-DEL", "618", first_dep)]),
            _report_row("CHNG01", booked, total=5000, base=4000, legs=[("BOM-GOI", "311", first_dep)]),
        ]
    )
    update = initial + "".join(
        [
            _report_row("CANC01", booked + timedelta(days=1), total=-8800, base=-7000,
                        legs=[("CCU-DEL", "618", first_dep)]),
            _report_row("CHNG01", booked + timedelta(days=2), total=-5000, base=-4000,
                        legs=[("BOM-GOI", "315", new_dep)]),
            _report_row("CHNG01", booked + timedelta(days=2, minutes=1), total=5600, base=4500,
                        legs=[("BOM-GOI", "315", new_dep)]),
        ]
    )

    with TestClient(app) as client:
        first = client.post(
            "/api/v1/connectors/indigo/import-transaction-report", json={"csv_text": initial}
        )
        assert first.status_code == 200, first.text
        assert first.json()["newly_enrolled"] == 3
        listed = client.get("/api/v1/price-watches").json()["items"]
        assert {w["pnr"] for w in listed} == {"KEEP01", "CANC01", "CHNG01"}
        keep = next(w for w in listed if w["pnr"] == "KEEP01")
        assert keep["corporate_code"] == "CKDIA"

        second = client.post(
            "/api/v1/connectors/indigo/import-transaction-report", json={"csv_text": update}
        )
        assert second.status_code == 200, second.text
        body = second.json()
        assert body["retired"] == {"cancelled": 1, "changed": 1, "flown": 0}

        listed = client.get("/api/v1/price-watches").json()["items"]
        visible = {(w["pnr"], w["flight_number"]) for w in listed}
        assert visible == {("KEEP01", "6E-204"), ("CHNG01", "6E-315")}

        cancelled = client.get("/api/v1/price-watches", params={"status": "cancelled"}).json()
        assert [w["pnr"] for w in cancelled["items"]] == ["CANC01"]


def _add_connection(role: str, *, status: str = "connected") -> None:
    with db_module.SessionLocal() as db:
        db.add(
            VendorConnection(
                vendor_code="indigo",
                account_role=role,
                login_id=f"{role}-agent",
                encrypted_password=encrypt_secret("not-a-real-password"),
                otp_email_id=f"{role}@example.test",
                encrypted_session_data=encrypt_secret('{"cookies": []}'),
                status=status,
            )
        )
        db.commit()


def test_main_booking_account_is_never_used_for_fare_search(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with pytest.raises(ValueError, match="secondary search account"):
        CONNECTORS["indigo"].search_flights(
            origin="DEL",
            destination="BOM",
            travel_date=date.today() + timedelta(days=5),
            cabin="Economy",
            account_role="main_pnr",
        )

    # Only the main account connected: strict live search still refuses to run.
    monkeypatch.setattr(settings, "indigo_search_requires_login", True)
    _add_connection("main_pnr")
    with db_module.SessionLocal() as db, pytest.raises(RuntimeError, match="secondary IndiGo"):
        fetch_live_offers_for_bucket(
            db,
            origin="DEL",
            destination="BOM",
            travel_date=date.today() + timedelta(days=5),
            cabin="Economy",
        )


def test_search_account_used_and_corporate_fares_required(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "indigo_search_requires_login", True)
    _add_connection("search_pricing")
    calls: list[dict] = []
    orig_search = CONNECTORS["indigo"].search_flights

    def _spy(**kwargs):
        calls.append(dict(kwargs))
        kwargs.pop("session_data", None)
        kwargs.pop("account_role", None)
        return orig_search(**kwargs)

    monkeypatch.setattr(CONNECTORS["indigo"], "search_flights", _spy)
    travel = date.today() + timedelta(days=5)

    with db_module.SessionLocal() as db:
        offers = fetch_live_offers_for_bucket(
            db, origin="DEL", destination="BOM", travel_date=travel, cabin="Economy"
        )
        assert offers
        assert calls[-1]["account_role"] == "search_pricing"
        assert calls[-1]["session_data"] == '{"cookies": []}'

        # Fixture fares are not corporate: a corporate booking must not be compared to them.
        with pytest.raises(RuntimeError, match="no corporate fares for code CKDIA"):
            fetch_live_offers_for_bucket(
                db,
                origin="DEL",
                destination="BOM",
                travel_date=travel,
                cabin="Economy",
                corporate_code="ckdia",
            )


def test_office_hours_window_and_background_spacing(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "indigo_office_hours_only", True)
    monkeypatch.setattr(settings, "indigo_office_start_hour", 9)
    monkeypatch.setattr(settings, "indigo_office_end_hour", 20)
    in_hours = datetime(2026, 12, 18, 6, 0, tzinfo=UTC)  # 11:30 IST
    evening = datetime(2026, 12, 18, 15, 0, tzinfo=UTC)  # 20:30 IST
    assert seconds_until_office_hours(in_hours) == 0
    assert seconds_until_office_hours(evening) == int(12.5 * 3600)

    clock = {"t": 1_000_000.0}
    slept: list[float] = []

    def _sleep(seconds: float) -> None:
        slept.append(seconds)
        clock["t"] += seconds

    limiter = IndiGoRateLimiter(
        circuit_breaker=IndiGoCircuitBreaker(supplier_code="test_spacing"),
        min_cooldown_ms=1000,
        max_cooldown_ms=1000,
        jitter_min_ms=0,
        jitter_max_ms=0,
        clock=lambda: clock["t"],
        sleeper=_sleep,
    )
    monkeypatch.setattr(settings, "indigo_office_hours_only", False)
    monkeypatch.setattr(settings, "indigo_background_min_gap_seconds", 200)
    monkeypatch.setattr(settings, "indigo_background_max_gap_seconds", 200)

    limiter.run(lambda: None, priority=RequestPriority.LIVE_USER)
    limiter.run(lambda: None, priority=RequestPriority.LIVE_USER)
    assert sum(slept) == pytest.approx(1.0, abs=0.1)  # live searches: short cooldown only

    slept.clear()
    assert limiter.background_wait_seconds() == pytest.approx(200, abs=0.1)
    limiter.run(lambda: None, priority=RequestPriority.BACKGROUND)
    assert sum(slept) == pytest.approx(200, abs=0.1)  # background waits the 3-5 min gap

    monkeypatch.setattr(settings, "indigo_office_hours_only", True)
    monkeypatch.setattr(settings, "indigo_office_start_hour", 0)
    monkeypatch.setattr(settings, "indigo_office_end_hour", 1)
    if seconds_until_office_hours() > 0:
        with pytest.raises(SearchWindowClosedError):
            limiter.run(lambda: None, priority=RequestPriority.BACKGROUND)
    limiter.run(lambda: None, priority=RequestPriority.LIVE_USER)  # live is never blocked


def test_scheduler_tick_runs_one_background_lookup_and_defers_the_rest(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "indigo_background_min_gap_seconds", 180)
    monkeypatch.setattr(settings, "indigo_background_max_gap_seconds", 180)
    guard = get_supplier_guard("indigo_6e")
    orig_search = CONNECTORS["indigo"].search_flights
    searched: list[str] = []

    def _guarded_search(**kwargs):
        searched.append(f"{kwargs['origin']}-{kwargs['destination']}")
        return guard.run_guarded(lambda: orig_search(**kwargs), apply_pacing=True)

    monkeypatch.setattr(CONNECTORS["indigo"], "search_flights", _guarded_search)
    today = datetime.now(IST_TZ).date()
    booked = datetime.combine(today - timedelta(days=3), datetime.min.time()) + timedelta(hours=9)
    report = _REPORT_HEADER + "".join(
        [
            _report_row("TICK01", booked, total=8000, base=6500, promo="",
                        legs=[("DEL-BOM", "204", today + timedelta(days=9))]),
            _report_row("TICK02", booked, total=8000, base=6500, promo="",
                        legs=[("CCU-BLR", "618", today + timedelta(days=11))]),
        ]
    )
    with TestClient(app) as client:
        imported = client.post(
            "/api/v1/connectors/indigo/import-transaction-report", json={"csv_text": report}
        )
        assert imported.status_code == 200, imported.text
        tick = client.post("/api/v1/price-watches/scheduler/tick")
        assert tick.status_code == 200, tick.text
        body = tick.json()
        assert len(searched) == 1
        assert body["deferred_by_pacing"] == 1


def test_report_groups_connecting_legs_into_one_journey() -> None:
    today = date(2026, 12, 1)
    booked = datetime(2026, 11, 20, 10, 0)

    header = (
        "Transaction Date,PaymentDtm,RecordLocator,PaymentStatus,PaymentAmount,PaxCount,Name1,"
        "ProductClass,BookingPromoCode,Total,BaseFare,"
        "First Leg,First Leg Flight No,First Leg Dep Date,"
        "Second Leg,Second Leg Flight No,Second Leg Dep Date,"
        "Third Leg,Third Leg Flight No,Third Leg Dep Date\n"
    )
    stamp = booked.strftime("%d-%b-%Y %I:%M:%S %p")
    rows = [
        # RPR-HYD-GOI connection (same day) + GOI-RPR return three days later, 3 pax
        (
            f"20-Nov-2026,{stamp},CONN01,Approved,36000,3,Ravi Rao,F/ F/ F,coepl,36000,30000,"
            "RPR-HYD,7556,10-Dec-2026 09:30:00 AM,HYD-GOI, 311,10-Dec-2026 02:00:00 PM,"
            "GOI-RPR, 210,13-Dec-2026 02:05:00 PM\n"
        ),
        # Same-day out-and-back DEL-BOM-DEL is two journeys, not a connection
        (
            f"20-Nov-2026,{stamp},DAYRT1,Approved,12000,1,Asha Iyer,F/ F,ckdia,12000,10000,"
            "DEL-BOM,204,10-Dec-2026 07:00:00 AM,BOM-DEL,205,10-Dec-2026 07:00:00 PM,,,\n"
        ),
        # One-way connection only: exact fare
        (
            f"20-Nov-2026,{stamp},ONEWAY,Approved,9000,1,Neha Das,R/ R,,9000,7500,"
            "CCU-DEL,6713,11-Dec-2026 06:00:00 AM,DEL-IXC,2012,11-Dec-2026 11:30:00 AM,,,\n"
        ),
    ]
    summary = analyze_transaction_report_csv(header + "".join(rows), reference_date=today)
    got = {(r.pnr, r.origin, r.destination, r.flight_number): r for r in summary.records}

    conn = got[("CONN01", "RPR", "GOI", "6E-7556/6E-311")]
    assert conn.fare_is_estimated is True  # two journeys share one PNR total
    assert conn.paid_fare == 6000.0  # 36000 / 3 pax / 2 journeys
    assert ("CONN01", "GOI", "RPR", "6E-210") in got

    assert ("DAYRT1", "DEL", "BOM", "6E-204") in got
    assert ("DAYRT1", "BOM", "DEL", "6E-205") in got

    oneway = got[("ONEWAY", "CCU", "IXC", "6E-6713/6E-2012")]
    assert oneway.fare_is_estimated is False
    assert oneway.paid_fare == 9000.0
    assert oneway.fare_family == "R"
    assert oneway.corporate_code is None


def test_search_parser_returns_connecting_journeys_with_product_class() -> None:
    payload = {
        "data": {
            "trips": [
                {
                    "journeysAvailable": [
                        {
                            "isSold": False,
                            "designator": {
                                "origin": "RPR",
                                "destination": "GOI",
                                "departure": "2030-01-15T09:30:00+05:30",
                                "arrival": "2030-01-15T16:10:00+05:30",
                            },
                            "segments": [
                                {"identifier": {"carrierCode": "6E", "identifier": "7556"}},
                                {"identifier": {"carrierCode": "6E", "identifier": "311"}},
                            ],
                            "passengerFares": [
                                {"totalFareAmount": 9100, "productClass": "F", "FareClass": "Economy"},
                                {"totalFareAmount": 7400, "productClass": "R", "FareClass": "Economy"},
                            ],
                        }
                    ]
                }
            ]
        }
    }
    offers = _parse_flight_search_json(
        payload,
        origin="RPR",
        destination="GOI",
        travel_date=date(2030, 1, 15),
        cabin="Economy",
        flight_number="6E-7556/6E-311",
    )
    assert [(o.flight_number, o.product_class, o.total_fare) for o in offers] == [
        ("6E-7556/6E-311", "R", 7400),
        ("6E-7556/6E-311", "F", 9100),
    ]
    assert all(o.comparison_status == "comparable" for o in offers)


def _offer(fare: float, product_class: str, flight: str = "6E-204") -> FlightOffer:
    dep = datetime(2030, 1, 15, 2, 0, tzinfo=UTC)
    return FlightOffer(
        vendor_code="indigo",
        vendor_name="IndiGo",
        airline_code="6E",
        airline_name="IndiGo",
        flight_number=flight,
        origin="DEL",
        destination="BOM",
        departure_time=dep,
        arrival_time=dep + timedelta(hours=2),
        cabin="Economy",
        total_fare=fare,
        product_class=product_class,
        is_corporate=True,
        corporate_code="CKDIA",
    )


def test_like_for_like_comparison_net_of_rebook_cost(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "indigo_estimated_rebook_cost_per_pax", 3000.0)
    sent: list[dict] = []
    monkeypatch.setattr(
        monitor_module, "send_price_drop_notification", lambda **kw: sent.append(kw) or "in_app"
    )
    travel = date.today() + timedelta(days=20)

    with db_module.SessionLocal() as db:
        tenant = db.get(AgencyTenant, "default_agency") or monitor_module.ensure_default_tenant(db)
        tenant.default_min_savings_amount = 100_00
        tenant.default_min_savings_pct = 0.0

        def watch(pnr: str, *, paid: float, pax: int, estimated: bool = False):
            pw = ensure_price_watch_for_pnr_record(
                db,
                tenant=tenant,
                pnr=pnr,
                passenger_last_name="RAO",
                supplier_code="indigo_6e",
                origin="DEL",
                destination="BOM",
                travel_date=travel,
                flight_number="6E-204",
                cabin="Economy",
                paid_fare=paid,
                corporate_code="CKDIA",
                is_corporate=True,
                pax_count=pax,
                product_class="F",
                fare_is_estimated=estimated,
            )
            db.commit()
            return pw

        # Only a different fare type is cheaper: not like-for-like, so no comparison.
        pw1 = watch("FARE01", paid=9000, pax=1)
        res = evaluate_price_watch_against_offers(db, pw1, [_offer(4000, "R")], tenant=tenant)
        assert res["status"] == "no_matching_offer"

        # Same fare type, 2 pax: (9000 - 5000 - 3000 rebook) x 2 = 2000 net saving.
        pw2 = watch("FARE02", paid=9000, pax=2)
        res = evaluate_price_watch_against_offers(
            db, pw2, [_offer(4000, "R"), _offer(5000, "F")], tenant=tenant
        )
        assert res["current_amount"] == 5000_00
        assert res["price_delta"] == 2000_00
        assert res["alert_sent"] is True
        assert len(sent) == 1

        # Saving smaller than the rebook cost: no drop, no alert.
        pw3 = watch("FARE03", paid=9000, pax=1)
        res = evaluate_price_watch_against_offers(db, pw3, [_offer(7000, "F")], tenant=tenant)
        assert res["price_delta"] == -1000_00
        assert res["alert_sent"] is False
        assert res["status"] == "active"

        # Estimated (multi-journey) booked fare: flagged on the card, but no automatic alert.
        pw4 = watch("FARE04", paid=9000, pax=1, estimated=True)
        res = evaluate_price_watch_against_offers(db, pw4, [_offer(3000, "F")], tenant=tenant)
        assert res["status"] == "price_dropped"
        assert res["alert_sent"] is False
        assert len(sent) == 1


def test_desktop_mode_serves_dashboard_and_keeps_api(tmp_path: Path) -> None:
    from fastapi import FastAPI

    from app.desktop import mount_dashboard, run_scheduler_once

    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("<html>dashboard</html>", encoding="utf-8")
    (dist / "assets" / "app.js").write_text("console.log(1)", encoding="utf-8")
    (tmp_path / "secret.txt").write_text("nope", encoding="utf-8")

    desktop_app = FastAPI()

    @desktop_app.get("/")
    def _root() -> dict:
        return {"json": True}

    @desktop_app.get("/api/v1/health")
    def _health() -> dict:
        return {"status": "ok"}

    mount_dashboard(desktop_app, dist)
    with TestClient(desktop_app) as client:
        assert "dashboard" in client.get("/").text
        assert "dashboard" in client.get("/price-watch").text  # SPA route
        assert client.get("/assets/app.js").text == "console.log(1)"
        assert client.get("/api/v1/health").json() == {"status": "ok"}
        assert client.get("/api/v1/missing").status_code == 404
        assert "nope" not in client.get("/..%2Fsecret.txt").text

    result = run_scheduler_once()
    assert result is not None
    assert result["checked"] == 0


def test_pilot_events_review_and_report(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    import importlib.util
    import json

    from app.db import PriceWatchCheckEvent
    from app.monitor import record_price_watch_failure

    monkeypatch.setattr(
        monitor_module, "send_price_drop_notification", lambda **kw: "in_app"
    )
    travel = date.today() + timedelta(days=15)
    with db_module.SessionLocal() as db:
        tenant = monitor_module.ensure_default_tenant(db)
        tenant.default_min_savings_amount = 100_00
        tenant.default_min_savings_pct = 0.0

        def watch(pnr: str):
            pw = ensure_price_watch_for_pnr_record(
                db, tenant=tenant, pnr=pnr, passenger_last_name="RAO",
                supplier_code="indigo_6e", origin="DEL", destination="BOM",
                travel_date=travel, flight_number="6E-204", cabin="Economy",
                paid_fare=9000, corporate_code="CKDIA", is_corporate=True,
                product_class="F",
            )
            db.commit()
            return pw

        dropped = watch("PILOT1")
        evaluate_price_watch_against_offers(db, dropped, [_offer(5000, "F")], tenant=tenant)
        nomatch = watch("PILOT2")
        evaluate_price_watch_against_offers(db, nomatch, [_offer(5000, "R")], tenant=tenant)
        failed = watch("PILOT3")
        record_price_watch_failure(
            db, failed, failure_code="CORPORATE_FARE_UNAVAILABLE", failure_reason="no corp fares"
        )
        outcomes = sorted(e.outcome for e in db.scalars(select(PriceWatchCheckEvent)).all())
        assert outcomes == ["CORPORATE_FARE_UNAVAILABLE", "no_matching_offer", "price_dropped"]
        dropped_id = dropped.id

    with TestClient(app) as client:
        resp = client.post(
            f"/api/v1/price-watches/{dropped_id}/review",
            json={"verdict": "wrong_alert", "note": "IndiGo shows 8,900"},
        )
        assert resp.status_code == 200
        assert resp.json()["review_verdict"] == "wrong_alert"
        assert client.post(
            "/api/v1/price-watches/nope/review", json={"verdict": "confirmed"}
        ).status_code == 404

    spec = importlib.util.spec_from_file_location("pilot_report", "scripts/pilot_report.py")
    pilot = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(pilot)  # type: ignore[union-attr]
    text, summary = pilot.build_report(7)
    assert summary["total"] == 3
    assert summary["no_match"] == 1
    assert summary["reviewed"] == 1 and summary["precision"] == 0.0
    assert summary["verdict"] == "NOT YET"
    assert "IndiGo shows 8,900" in text

    spec = importlib.util.spec_from_file_location("inspect", "scripts/inspect_search_samples.py")
    inspect_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(inspect_mod)  # type: ignore[union-attr]
    (tmp_path / "s1.json").write_text(
        json.dumps(
            {
                "data": {
                    "trips": [
                        {
                            "journeysAvailable": [
                                {
                                    "segments": [{}, {}],
                                    "passengerFares": [
                                        {"productClass": "F", "FareClass": "Corp",
                                         "totalFareAmount": 1, "specialFareCode": "ckdia"}
                                    ],
                                }
                            ]
                        }
                    ]
                }
            }
        ),
        encoding="utf-8",
    )
    info = inspect_mod.summarize_samples(tmp_path)
    assert info["classes"]["F"] == 1
    assert info["special_codes"]["CKDIA"] == 1
    assert info["connecting_journeys"] == 1


def test_downloaded_report_is_auto_imported_and_main_account_not_automated(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import os

    from app.report_inbox import import_new_reports

    downloads = tmp_path / "Downloads"
    downloads.mkdir()
    state = tmp_path / "state.json"
    travel = date.today() + timedelta(days=20)
    booked = datetime.now() - timedelta(days=2)
    (downloads / "notes.csv").write_text("a,b\n1,2\n", encoding="utf-8")
    report = downloads / "TransactionReport.csv"
    report.write_text(
        _REPORT_HEADER
        + _report_row("INBOX1", booked, total=6000, base=5200, legs=[("DEL-BOM", " 204", travel)]),
        encoding="utf-8",
    )
    first = import_new_reports(downloads, state)
    assert [r["file"] for r in first] == ["TransactionReport.csv"]
    assert first[0]["active_pnrs"] == 1
    assert import_new_reports(downloads, state) == []  # same file is not imported twice

    stat = report.stat()
    os.utime(report, (stat.st_atime, stat.st_mtime + 60))  # re-downloaded / overwritten
    assert len(import_new_reports(downloads, state)) == 1

    monkeypatch.setattr(settings, "indigo_main_account_automation", False)
    with TestClient(app) as client:
        resp = client.post(
            "/api/v1/connectors/indigo/connect",
            json={
                "account_role": "main_pnr",
                "login_id": "agent",
                "password": "secret-password",
                "otp_email_id": "a@example.com",
            },
        )
        assert resp.status_code == 409
        assert "Transaction Report" in resp.json()["detail"]
        assert client.post("/api/v1/connectors/indigo/sync-pnrs").status_code == 409
        watches = client.get("/api/v1/price-watches").json()["items"]
        assert [w["pnr"] for w in watches] == ["INBOX1"]


def test_chatdmc_fetch_in_page_capture_auth_lock_proxy_keepalive_and_error_codes(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import app.connectors.indigo_guard as guard_mod
    from app.connectors.indigo import (
        AccessPartnerSearchAdapter,
        PortalSessionExpiredError,
        _parse_flight_search_json,
        parse_proxy_config,
    )
    from app.connectors.indigo_guard import CircuitOpenError, indigo_guard
    from app.monitor import (
        PortalOtpRequiredError,
        auto_relogin_portal_connection,
        classify_watch_failure,
    )

    monkeypatch.setattr(guard_mod, "_SEARCH_TEMPLATE_DIR", tmp_path / "search_templates")

    # 1) Diagnostic capture toggle & sanitized search template endpoints
    indigo_guard.circuit_breaker.reset_manual()
    saved_tpl = indigo_guard.record_search_template(
        "access.goindigo.in",
        {
            "url": "https://api-6epartner-prod.goindigo.in/flightsearch/v1/search",
            "method": "POST",
            "headers": {"Authorization": "Bearer super_secret_token", "x-channel": "web"},
            "auth_sources": ["localStorage:bw_cntxt_val::bearer"],
            "body": {
                "criteria": [
                    {
                        "stations": {"originStationCodes": ["BOM"], "destinationStationCodes": ["MAA"]},
                        "dates": {"beginDate": "2026-12-01"},
                    }
                ],
                "passengers": {"types": [{"type": "ADT", "count": 1}]},
                "codes": {"promotionCode": ""},
            },
        },
    )
    assert saved_tpl["headers"]["Authorization"] == "<redacted>"
    assert saved_tpl["headers"]["x-channel"] == "web"

    # 2) fetchInPage adapter builds parameterized payload & handles 200 / 401 / 403
    travel = date.today() + timedelta(days=10)
    dep_dt = datetime.combine(travel, datetime.min.time()) + timedelta(hours=10)
    arr_dt = dep_dt + timedelta(hours=2)

    class _FakePage:
        def __init__(self, status: int, body_obj: dict) -> None:
            self._status = status
            self._body_obj = body_obj
            self.last_req: dict | None = None

        def evaluate(self, script: str, arg=None):
            if "localStorage" in script and arg is None:
                return {"localStorage:bw_cntxt_val": '{"token":"live_bearer_token_over_20_chars"}'}
            self.last_req = arg
            return {
                "status": self._status,
                "contentType": "application/json",
                "text": __import__("json").dumps(self._body_obj),
            }

    adapter = AccessPartnerSearchAdapter()
    ok_page = _FakePage(
        200,
        {
            "data": {
                "trips": [
                    {
                        "journeysAvailable": [
                            {
                                "designator": {
                                    "origin": "CCU",
                                    "destination": "DEL",
                                    "departure": dep_dt.isoformat(),
                                    "arrival": arr_dt.isoformat(),
                                },
                                "segments": [
                                    {"identifier": {"carrierCode": "6E", "identifier": "2191"}}
                                ],
                                "passengerFares": [
                                    {
                                        "productClass": "R",
                                        "fareClass": "Economy",
                                        "promoCode": "CORP1",
                                        "totalFareAmount": 6120.0,
                                    }
                                ],
                            }
                        ]
                    }
                ]
            }
        },
    )
    raw_json = adapter.search_in_page(
        ok_page,
        origin="CCU",
        destination="DEL",
        travel_date=travel,
        corporate_code="corp1",
        passenger_count=1,
        template=saved_tpl,
    )
    assert raw_json is not None
    assert ok_page.last_req is not None
    assert ok_page.last_req["headers"]["authorization"] == "Bearer live_bearer_token_over_20_chars"
    assert ok_page.last_req["body"]["criteria"][0]["stations"]["originStationCodes"] == ["CCU"]
    assert ok_page.last_req["body"]["criteria"][0]["stations"]["destinationStationCodes"] == ["DEL"]
    assert ok_page.last_req["body"]["criteria"][0]["dates"]["beginDate"] == travel.isoformat()
    assert ok_page.last_req["body"]["codes"]["promotionCode"] == "CORP1"
    parsed_offers = _parse_flight_search_json(
        raw_json, origin="CCU", destination="DEL", travel_date=travel, cabin="Economy"
    )
    assert len(parsed_offers) == 1
    assert parsed_offers[0].comparison_status == "comparable"
    assert parsed_offers[0].corporate_code == "CORP1"

    expired_page = _FakePage(401, {"error": "unauthorized"})
    with pytest.raises(PortalSessionExpiredError):
        adapter.search_in_page(
            expired_page,
            origin="CCU",
            destination="DEL",
            travel_date=travel,
            corporate_code=None,
            passenger_count=1,
            template=saved_tpl,
        )

    blocked_page = _FakePage(403, {"error": "Access Denied"})
    with pytest.raises(CircuitOpenError):
        adapter.search_in_page(
            blocked_page,
            origin="CCU",
            destination="DEL",
            travel_date=travel,
            corporate_code=None,
            passenger_count=1,
            template=saved_tpl,
        )
    indigo_guard.circuit_breaker.reset_manual()

    # 3) Sticky proxy parsing + structured error classification
    proxy_cfg = parse_proxy_config("http://agent_user:top_secret@isp-proxy.example.com:8080")
    assert proxy_cfg == {
        "server": "http://isp-proxy.example.com:8080",
        "username": "agent_user",
        "password": "top_secret",
    }
    assert classify_watch_failure("IndiGo returned HTTP 403 (Access Forbidden / WAF)")[0] == "AKAMAI_BLOCKED"
    assert classify_watch_failure("IndiGo returned HTTP 429 (Too Many Requests)")[0] == "RATE_LIMITED"

    # 4) Endpoints + single-flight OTP challenge reuse + keepalive
    with TestClient(app) as client:
        cap_on = client.post("/api/v1/connectors/indigo/capture-search-template", json={"enabled": True})
        assert cap_on.status_code == 200
        assert cap_on.json()["diagnostic_capture_enabled"] is True
        client.post("/api/v1/connectors/indigo/capture-search-template", json={"enabled": False})

        tpl_get = client.get("/api/v1/connectors/indigo/search-template")
        assert tpl_get.status_code == 200
        assert "access.goindigo.in" in tpl_get.json()["templates"]

        conn_resp = client.post(
            "/api/v1/connectors/indigo/connect",
            json={
                "account_role": "search_pricing",
                "login_id": "IND137094",
                "password": "secret-password",
                "otp_email_id": "otp@example.com",
                "proxy_url": "http://agent_user:top_secret@isp-proxy.example.com:8080",
            },
        )
        assert conn_resp.status_code == 200
        body = conn_resp.json()
        assert body["has_proxy"] is True
        assert body["proxy_masked"] == "http://***@isp-proxy.example.com:8080"
        assert "top_secret" not in str(body)
        assert body["otp_challenge_id"]

        client.post(
            "/api/v1/connectors/indigo/verify-otp",
            json={"account_role": "search_pricing", "otp_code": "123456"},
        )
        keep_resp = client.post("/api/v1/connectors/indigo/keepalive")
        assert keep_resp.status_code == 200
        assert keep_resp.json()["outcomes"][0]["status"] == "alive"

    # Single-flight lock reuses existing active challenge without triggering start_login twice
    login_calls = {"n": 0}

    def _counting_start(**kwargs):
        login_calls["n"] += 1
        return ("awaiting_otp", None, None)

    monkeypatch.setattr(CONNECTORS["indigo"], "start_login", _counting_start)
    with db_module.SessionLocal() as db:
        conn = db.scalar(select(db_module.VendorConnection).where(db_module.VendorConnection.account_role == "search_pricing"))
        assert conn is not None
        conn.status = "error"
        db.commit()
        first_cid = None
        with pytest.raises(PortalOtpRequiredError) as e1:
            auto_relogin_portal_connection(db, conn)
        first_cid = e1.value.challenge_id
        with pytest.raises(PortalOtpRequiredError) as e2:
            auto_relogin_portal_connection(db, conn)
        assert e2.value.challenge_id == first_cid
        assert login_calls["n"] == 1


def test_redacted_user_key_guard_spa_redirect_and_cooldown_status_preservation(tmp_path) -> None:
    from datetime import date as _date

    from playwright.sync_api import Error as PlaywrightError

    from app.connectors.indigo import (
        _LIVE_RUNTIME_HEADERS,
        AccessPartnerSearchAdapter,
        _goto_resilient,
    )
    from app.connectors.indigo_guard import CircuitOpenError, indigo_guard
    from app.db import Base, VendorConnection

    # 1. Redacted User_key with empty runtime headers must refuse fetchInPage (prevent headerless 403).
    adapter = AccessPartnerSearchAdapter()
    saved_tpl = {
        "url": "https://api-6epartner-prod.goindigo.in/flightsearch/v1/search",
        "method": "POST",
        "headers": {"Content-Type": "application/json", "User_key": "<redacted>"},
        "auth_sources": [],
        "body": {
            "trips": [{"origin": "CCU", "destination": "IXC", "departureDate": "2026-12-27"}],
            "passengers": {"types": [{"type": "ADT", "count": 1}]},
        },
    }

    class _MinPage:
        def evaluate(self, _script: str):
            return {}

    page = _MinPage()
    assert (
        adapter.build_request(
            page,
            origin="DEL",
            destination="BOM",
            travel_date=_date(2026, 12, 28),
            corporate_code=None,
            passenger_count=1,
            template=saved_tpl,
            runtime_headers={},
        )
        is None
    )
    rebuilt = adapter.build_request(
        page,
        origin="DEL",
        destination="BOM",
        travel_date=_date(2026, 12, 28),
        corporate_code=None,
        passenger_count=1,
        template=saved_tpl,
        runtime_headers={"User_key": "live-partner-key"},
    )
    assert rebuilt is not None
    assert rebuilt["headers"]["User_key"] == "live-partner-key"

    # 2. SPA redirect during page.goto must settle cleanly rather than crash.
    class _RedirectPage:
        def __init__(self) -> None:
            self.load_waits = 0

        def goto(self, _url: str, **_kwargs):
            raise PlaywrightError(
                'Page.goto: Navigation to "https://access.goindigo.in/" is interrupted by another navigation to "https://access.goindigo.in/"'
            )

        def wait_for_load_state(self, _state: str, timeout: int = 15000) -> None:
            assert timeout >= 1000
            self.load_waits += 1

        def wait_for_timeout(self, _ms: int) -> None:
            return None

    rpage = _RedirectPage()
    assert _goto_resilient(rpage, "https://access.goindigo.in/") is None
    assert rpage.load_waits == 1

    # 3. CircuitOpenError during connect must return 429 and preserve healthy connection status.
    _LIVE_RUNTIME_HEADERS.clear()
    db_path = tmp_path / "cooldown_test.db"
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    test_engine = create_engine(
        f"sqlite:///{db_path}", connect_args={"check_same_thread": False}, future=True
    )
    Base.metadata.create_all(bind=test_engine)
    session_cls = sessionmaker(bind=test_engine, autoflush=False, autocommit=False, future=True)
    db = session_cls()
    try:
        conn = VendorConnection(
            tenant_id="default_agency",
            vendor_code="indigo",
            account_role="search_pricing",
            login_id="SEC123",
            encrypted_password="enc",
            otp_email_id="sec@example.com",
            status="connected",
            last_error=None,
        )
        db.add(conn)
        db.commit()

        from unittest.mock import patch

        from fastapi import HTTPException

        from app.main import ConnectorConnectRequest, connect_indigo

        with patch(
            "app.connectors.indigo.IndigoConnector.start_login",
            side_effect=CircuitOpenError(
                "IndiGo cooldown active (15 min remaining)",
                remaining_seconds=900,
                status_label="rate_limited",
            ),
        ):
            try:
                connect_indigo(
                    ConnectorConnectRequest(
                        account_role="search_pricing",
                        login_id="SEC123",
                        password="secret",
                        otp_email_id="sec@example.com",
                    ),
                    db=db,
                )
                raise AssertionError("Expected HTTPException 429")
            except HTTPException as exc:
                assert exc.status_code == 429
        db.refresh(conn)
        assert conn.status == "connected"
        assert conn.last_error is None
    finally:
        db.close()
        test_engine.dispose()
        indigo_guard.circuit_breaker.reset_manual()

