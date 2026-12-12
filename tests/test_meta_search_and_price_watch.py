from datetime import date

from fastapi.testclient import TestClient

from app.api.v1.price_watch import reset_price_watch_store
from app.main import app

client = TestClient(app)


def test_health_endpoint() -> None:
    response = client.get("/api/v1/health")
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"


def test_meta_search_ranks_cheapest_first() -> None:
    payload = {
        "origin": "CCU",
        "destination": "DEL",
        "departure_date": str(date(2026, 12, 20)),
        "adults": 1,
        "cabin": "Economy",
    }
    response = client.post("/api/v1/search/flights", json=payload)
    assert response.status_code == 200
    body = response.json()
    assert len(body["vendor_statuses"]) == 2
    assert len(body["results"]) == 2
    fares = [offer["total_fare"] for offer in body["results"]]
    assert fares == sorted(fares)


def test_price_watch_enroll_check_alert_and_pause() -> None:
    reset_price_watch_store()
    create_resp = client.post(
        "/api/v1/price-watch/watches",
        json={
            "reference_label": "CCU-DEL Morning Flight",
            "origin": "CCU",
            "destination": "DEL",
            "travel_date": str(date(2026, 12, 20)),
            "flight_number": "SA-204",
            "cabin": "Economy",
            "original_fare": 5500,
            "min_drop_amount": 200,
            "interval_minutes": 120,
        },
    )
    assert create_resp.status_code == 201
    watch_id = create_resp.json()["id"]

    check_resp = client.post(f"/api/v1/price-watch/watches/{watch_id}/check")
    assert check_resp.status_code == 200
    check_body = check_resp.json()
    assert check_body["alert_triggered"] is True
    assert check_body["lowest_offer"]["total_fare"] == 4800.0
    assert check_body["gross_drop"] == 700.0

    alerts_resp = client.get("/api/v1/price-watch/alerts")
    assert alerts_resp.status_code == 200
    assert len(alerts_resp.json()) == 1

    pause_resp = client.patch(
        f"/api/v1/price-watch/watches/{watch_id}/status", json={"status": "paused"}
    )
    assert pause_resp.status_code == 200
    assert pause_resp.json()["status"] == "paused"
