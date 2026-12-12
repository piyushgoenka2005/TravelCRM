import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, HTTPException

from app.connectors.registry import dispatch_meta_search
from app.schemas.common import (
    FlightSearchRequest,
    PriceWatchAlertItem,
    PriceWatchCheckResponse,
    PriceWatchCreateRequest,
    PriceWatchItem,
    PriceWatchStatusUpdate,
)

router = APIRouter(prefix="/price-watch", tags=["price-watch"])

_WATCHES: dict[str, PriceWatchItem] = {}
_ALERTS: list[PriceWatchAlertItem] = []


def reset_price_watch_store() -> None:
    """Reset in-memory Price Watch state (used in automated tests)."""
    _WATCHES.clear()
    _ALERTS.clear()


@router.get("/watches", response_model=list[PriceWatchItem])
async def list_watches() -> list[PriceWatchItem]:
    """List all Price Watch items."""
    return list(_WATCHES.values())


@router.post("/watches", response_model=PriceWatchItem, status_code=201)
async def create_watch(payload: PriceWatchCreateRequest) -> PriceWatchItem:
    """Enroll a flight itinerary into Price Watch monitoring."""
    watch = PriceWatchItem(
        id=f"pw_{uuid.uuid4().hex[:10]}",
        reference_label=payload.reference_label,
        origin=payload.origin.upper(),
        destination=payload.destination.upper(),
        travel_date=payload.travel_date,
        flight_number=payload.flight_number.upper(),
        cabin=payload.cabin,
        original_fare=payload.original_fare,
        min_drop_amount=payload.min_drop_amount,
        interval_minutes=payload.interval_minutes,
        status="active",
    )
    _WATCHES[watch.id] = watch
    return watch


@router.patch("/watches/{watch_id}/status", response_model=PriceWatchItem)
async def update_watch_status(
    watch_id: str, payload: PriceWatchStatusUpdate
) -> PriceWatchItem:
    """Pause or resume a Price Watch item."""
    watch = _WATCHES.get(watch_id)
    if watch is None:
        raise HTTPException(status_code=404, detail="Price Watch item not found")
    updated = watch.model_copy(update={"status": payload.status})
    _WATCHES[watch_id] = updated
    return updated


@router.post("/watches/{watch_id}/check", response_model=PriceWatchCheckResponse)
async def check_watch_now(watch_id: str) -> PriceWatchCheckResponse:
    """Poll connected suppliers for an enrolled flight and generate a drop alert if qualified."""
    watch = _WATCHES.get(watch_id)
    if watch is None:
        raise HTTPException(status_code=404, detail="Price Watch item not found")
    if watch.status != "active":
        raise HTTPException(status_code=409, detail="Price Watch item is paused")

    search_resp = await dispatch_meta_search(
        FlightSearchRequest(
            origin=watch.origin,
            destination=watch.destination,
            departure_date=watch.travel_date,
            cabin=watch.cabin,  # type: ignore[arg-type]
        )
    )

    matching = [
        offer
        for offer in search_resp.results
        if offer.flight_number.upper() == watch.flight_number.upper()
        and offer.cabin == watch.cabin
        and offer.comparison_status == "comparable"
    ]
    lowest = matching[0] if matching else (search_resp.results[0] if search_resp.results else None)

    now = datetime.now(UTC)
    if lowest is None:
        updated = watch.model_copy(update={"last_checked_at": now})
        _WATCHES[watch_id] = updated
        return PriceWatchCheckResponse(watch=updated)

    gross_drop = round(watch.original_fare - lowest.total_fare, 2)
    updated = watch.model_copy(
        update={
            "last_checked_at": now,
            "last_observed_fare": lowest.total_fare,
            "last_observed_vendor": lowest.vendor_id,
        }
    )
    _WATCHES[watch_id] = updated

    alert: PriceWatchAlertItem | None = None
    triggered = gross_drop >= watch.min_drop_amount and gross_drop > 0
    if triggered:
        alert = PriceWatchAlertItem(
            id=f"al_{uuid.uuid4().hex[:10]}",
            watch_id=watch.id,
            reference_label=watch.reference_label,
            route=f"{watch.origin}-{watch.destination}",
            flight_number=watch.flight_number,
            vendor_id=lowest.vendor_id,
            reference_fare=watch.original_fare,
            observed_fare=lowest.total_fare,
            gross_drop=gross_drop,
            detected_at=now,
        )
        _ALERTS.insert(0, alert)

    return PriceWatchCheckResponse(
        watch=updated,
        lowest_offer=lowest,
        gross_drop=gross_drop,
        alert_triggered=triggered,
        alert=alert,
    )


@router.get("/alerts", response_model=list[PriceWatchAlertItem])
async def list_alerts() -> list[PriceWatchAlertItem]:
    """List detected Price Watch fare-drop alerts."""
    return _ALERTS
