from datetime import date, timedelta

from fastapi.testclient import TestClient

from app.db import AlertLog, OtpInbox, PnrWatch, SessionLocal, VendorConnection, init_db
from app.main import app


def _reset_db() -> None:
    init_db()
    with SessionLocal() as db:
        db.query(AlertLog).delete()
        db.query(PnrWatch).delete()
        db.query(OtpInbox).delete()
        db.query(VendorConnection).delete()
        db.commit()


def test_health_endpoint() -> None:
    with TestClient(app) as client:
        resp = client.get("/api/v1/health")
        assert resp.status_code == 200
        assert resp.json()["status"] == "ok"


def test_dual_account_indigo_connect_and_otp_webhook() -> None:
    _reset_db()
    with TestClient(app) as client:
        # 1. Connect secondary pricing account (awaits OTP)
        conn_resp = client.post(
            "/api/v1/connectors/indigo/connect",
            json={
                "account_role": "search_pricing",
                "login_id": "pricing_agent_01",
                "password": "secret-password",
                "otp_email_id": "otp+pricing@example.com",
            },
        )
        assert conn_resp.status_code == 200
        assert conn_resp.json()["status"] == "awaiting_otp"

        # 2. Forwarded OTP arrives at inbound email webhook
        hook_resp = client.post(
            "/api/v1/webhooks/inbound-email",
            json={
                "to": "otp+pricing@example.com",
                "from": "noreply@goindigo.in",
                "subject": "IndiGo Login Verification",
                "text": "Your IndiGo OTP code is 482910. Valid for 10 mins.",
            },
        )
        assert hook_resp.status_code == 200
        body = hook_resp.json()
        assert body["otp_caught"] is True
        assert len(body["connections_verified"]) == 1

        # 3. Verify connector is now connected
        conns = client.get("/api/v1/connectors").json()
        assert len(conns) == 1
        assert conns[0]["status"] == "connected"
        assert conns[0]["account_role"] == "search_pricing"


def test_meta_search_pnr_sync_and_alert_deduplication() -> None:
    _reset_db()
    with TestClient(app) as client:
        travel = date.today() + timedelta(days=14)
        # Search flights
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

        # Sync PNRs from main_pnr fixture & run due cron check
        sync_resp = client.post("/api/v1/connectors/indigo/sync-pnrs")
        assert sync_resp.status_code == 200
        assert sync_resp.json()["newly_enrolled"] == 1

        cron_resp = client.post("/api/v1/cron/check-pnrs")
        assert cron_resp.status_code == 200
        assert cron_resp.json()["checked"] == 1
        assert cron_resp.json()["results"][0]["alert_sent"] is True

        # Second check should NOT duplicate alert for the same fare
        watches = client.get("/api/v1/pnr-watches").json()
        second_check = client.post(f"/api/v1/pnr-watches/{watches[0]['id']}/check").json()
        assert second_check["alert_sent"] is False
        assert len(client.get("/api/v1/alerts").json()) == 1
