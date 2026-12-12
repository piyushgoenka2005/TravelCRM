from datetime import date

from fastapi.testclient import TestClient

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


def test_savings_preview_calculation() -> None:
    payload = {
        "original_ticket_value": 12000,
        "new_ticket_value": 9000,
        "airline_reissue_charges": 500,
        "supplier_fees": 0,
        "other_charges": 0,
        "commission_pct": 20,
    }
    response = client.post("/api/v1/price-watch/savings-preview", json=payload)
    assert response.status_code == 200
    body = response.json()
    assert body["estimated_net_savings"] == 2500.0
    assert body["platform_commission"] == 500.0
    assert body["agency_retained_savings"] == 2000.0
    assert body["qualifies_for_review"] is True
