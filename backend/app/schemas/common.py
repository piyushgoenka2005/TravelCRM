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
    """Normalized flight offer matching the architecture result contract."""

    agency_id: str
    vendor_id: str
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
