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
    baggage: str | None = None
    refundable: bool | None = None
    total_fare: float
    currency: str = "INR"
    offer_ref: str
    comparison_status: Literal["comparable", "incomplete"] = "comparable"


class PnrRecord(BaseModel):
    """Normalized PNR imported from a main booking account."""

    pnr: str
    passenger_last_name: str
    airline_code: str
    origin: str
    destination: str
    travel_date: date
    flight_number: str
    cabin: str
    paid_fare: float


class BaseAirlineConnector(ABC):
    """Plugin interface so Air India, MakeMyTrip, etc. plug in as 1 file each."""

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
    ) -> list[FlightOffer]:
        """Search live fares using the dedicated search/pricing account."""

    @abstractmethod
    def fetch_pnrs(self, *, session_data: str | None = None) -> list[PnrRecord]:
        """Retrieve active PNRs from the main booking account."""
