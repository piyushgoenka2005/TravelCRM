from datetime import date, datetime
from typing import Literal

from pydantic import BaseModel, Field


class HealthResponse(BaseModel):
    """Standard health check payload."""

    status: str = "ok"
    app: str
    environment: str


class FlightSearchRequest(BaseModel):
    """Central flight meta-search input parameters."""

    origin: str = Field(..., min_length=3, max_length=3, examples=["CCU"])
    destination: str = Field(..., min_length=3, max_length=3, examples=["DEL"])
    departure_date: date
    return_date: date | None = None
    adults: int = Field(1, ge=1, le=9)
    children: int = Field(0, ge=0, le=9)
    infants: int = Field(0, ge=0, le=4)
    cabin: Literal["Economy", "Premium Economy", "Business", "First"] = "Economy"
    direct_only: bool = False


class StandardFlightResult(BaseModel):
    """Normalized flight offer returned by a supplier adapter."""

    vendor_id: str
    vendor_name: str
    search_id: str
    airline: str
    flight_number: str
    departure_airport: str
    arrival_airport: str
    departure_time: datetime
    arrival_time: datetime
    cabin: str
    fare_family: str | None = None
    baggage: str | None = None
    refundable: bool | None = None
    base_fare: float | None = None
    taxes: float | None = None
    total_fare: float
    currency: str = "INR"
    supplier_offer_reference: str
    price_checked_at: datetime
    comparison_status: Literal["comparable", "incomplete"] = "comparable"


class VendorSearchStatus(BaseModel):
    """Independent per-vendor search status returned alongside meta-search results."""

    vendor_id: str
    vendor_name: str
    status: Literal["ok", "timeout", "error", "unsupported"]
    result_count: int = 0
    error_message: str | None = None


class FlightSearchResponse(BaseModel):
    """Aggregated, price-ranked meta-search response across enabled connectors."""

    search_id: str
    vendor_statuses: list[VendorSearchStatus]
    results: list[StandardFlightResult]


class PriceWatchCreateRequest(BaseModel):
    """Request to enroll a flight itinerary into Price Watch."""

    reference_label: str = Field(..., min_length=1, max_length=120, examples=["CCU-DEL Morning"])
    origin: str = Field(..., min_length=3, max_length=3)
    destination: str = Field(..., min_length=3, max_length=3)
    travel_date: date
    flight_number: str = Field(..., min_length=2, max_length=24, examples=["SA-204"])
    cabin: Literal["Economy", "Premium Economy", "Business", "First"] = "Economy"
    original_fare: float = Field(..., gt=0)
    min_drop_amount: float = Field(100.0, ge=0)
    interval_minutes: int = Field(180, ge=15, le=1440)


class PriceWatchStatusUpdate(BaseModel):
    """Pause or resume an enrolled Price Watch item."""

    status: Literal["active", "paused"]


class PriceWatchItem(BaseModel):
    """Tracked Price Watch entry."""

    id: str
    reference_label: str
    origin: str
    destination: str
    travel_date: date
    flight_number: str
    cabin: str
    original_fare: float
    min_drop_amount: float
    interval_minutes: int
    status: Literal["active", "paused"]
    last_checked_at: datetime | None = None
    last_observed_fare: float | None = None
    last_observed_vendor: str | None = None


class PriceWatchAlertItem(BaseModel):
    """Alert generated when a comparable fare drops by at least min_drop_amount."""

    id: str
    watch_id: str
    reference_label: str
    route: str
    flight_number: str
    vendor_id: str
    reference_fare: float
    observed_fare: float
    gross_drop: float
    detected_at: datetime
    status: Literal["unread", "acknowledged"] = "unread"


class PriceWatchCheckResponse(BaseModel):
    """Result of executing an on-demand Price Watch check."""

    watch: PriceWatchItem
    lowest_offer: StandardFlightResult | None = None
    gross_drop: float | None = None
    alert_triggered: bool = False
    alert: PriceWatchAlertItem | None = None
