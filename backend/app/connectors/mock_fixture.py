import uuid
from datetime import UTC, datetime, time, timedelta

from app.connectors.base import BaseSupplierAdapter
from app.schemas.common import FlightSearchRequest, StandardFlightResult


class FixtureSupplierAdapter(BaseSupplierAdapter):
    """Deterministic test-fixture supplier used for development and workflow verification."""

    def __init__(self, vendor_id: str, vendor_name: str, fare_offset: float = 0.0) -> None:
        self.vendor_id = vendor_id
        self.vendor_name = vendor_name
        self.fare_offset = fare_offset

    async def search_flights(
        self, request: FlightSearchRequest, agency_id: str, search_id: str
    ) -> list[StandardFlightResult]:
        dep_dt = datetime.combine(request.departure_date, time(8, 15), tzinfo=UTC)
        arr_dt = dep_dt + timedelta(hours=2, minutes=25)
        base = 4400.0 + self.fare_offset
        taxes = 750.0
        return [
            StandardFlightResult(
                agency_id=agency_id,
                vendor_id=self.vendor_id,
                search_id=search_id,
                airline="Sample Air",
                flight_number="SA-204",
                departure_airport=request.origin.upper(),
                arrival_airport=request.destination.upper(),
                departure_time=dep_dt,
                arrival_time=arr_dt,
                cabin=request.cabin,
                fare_family="Standard",
                baggage="15 kg check-in / 7 kg cabin",
                refundable=False,
                base_fare=base,
                taxes=taxes,
                total_fare=base + taxes,
                currency="INR",
                supplier_offer_reference=f"{self.vendor_id}-{uuid.uuid4().hex[:8]}",
                price_checked_at=datetime.now(UTC),
                comparison_status="comparable",
            )
        ]

    async def health_check(self) -> bool:
        return True
