from abc import ABC, abstractmethod
from datetime import date, datetime
from typing import Literal

from pydantic import BaseModel


class FlightOffer(BaseModel):
    """Normalized flight offer returned by any airline/OTA connector."""

    vendor_code: str
    vendor_name: str
    airline_code: str
    airline_name: str
    flight_number: str
    origin: str
    destination: str
    departure_time: datetime
    arrival_time: datetime
    cabin: str
    fare_family: str | None = None
    fare_basis: str | None = None
    corporate_code: str | None = None
    is_corporate: bool = False
    baggage: str | None = None
    refundable: bool | None = None
    base_fare: float | None = None
    taxes: float | None = None
    total_fare: float
    currency: str = "INR"
    offer_ref: str | None = None
    comparison_status: Literal["comparable", "incomplete"] = "comparable"
    # Raw IndiGo product class (fare type code, e.g. "F", "R"), compared with the booking's.
    product_class: str | None = None


class PnrRecord(BaseModel):
    """Normalized PNR imported from an airline NDC API or portal account."""

    pnr: str
    passenger_last_name: str
    airline_code: str
    origin: str
    destination: str
    travel_date: date
    flight_number: str
    cabin: str
    paid_fare: float
    source_channel: Literal["ndc_api", "portal_fallback"] = "portal_fallback"
    ndc_order_id: str | None = None
    fare_family: str | None = None
    fare_basis: str | None = None
    corporate_code: str | None = None
    is_corporate: bool = False
    pax_count: int = 1
    # True when the paid fare is an even split of a multi-journey PNR total (not exact).
    fare_is_estimated: bool = False


class BaseAirlineConnector(ABC):
    """Plugin interface so IndiGo NDC, IndiGo Portal fallback, Air India, etc. stay modular."""

    vendor_code: str
    display_name: str

    @abstractmethod
    def search_flights(
        self,
        *,
        origin: str,
        destination: str,
        travel_date: date,
        cabin: str,
        session_data: str | None = None,
        corporate_code: str | None = None,
        flight_number: str | None = None,
        passenger_count: int = 1,
    ) -> list[FlightOffer]:
        """Search live fares using the connector's pricing session/credentials."""

    @abstractmethod
    def fetch_pnrs(self, *, session_data: str | None = None) -> list[PnrRecord]:
        """Retrieve active PNRs from the airline account or NDC channel."""
