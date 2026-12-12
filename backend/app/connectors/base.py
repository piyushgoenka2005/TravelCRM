from abc import ABC, abstractmethod

from app.schemas.common import FlightSearchRequest, StandardFlightResult


class BaseSupplierAdapter(ABC):
    """Internal adapter contract for authorised travel supplier integrations."""

    vendor_id: str
    vendor_name: str

    @abstractmethod
    async def search_flights(
        self, request: FlightSearchRequest, agency_id: str, search_id: str
    ) -> list[StandardFlightResult]:
        """Dispatch a search request to an authorised supplier and normalize results."""

    @abstractmethod
    async def health_check(self) -> bool:
        """Check whether the supplier connection is healthy."""
