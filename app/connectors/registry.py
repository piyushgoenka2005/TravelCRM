import asyncio
import uuid

from app.connectors.base import BaseSupplierAdapter
from app.connectors.mock_fixture import FixtureSupplierAdapter
from app.schemas.common import (
    FlightSearchRequest,
    FlightSearchResponse,
    StandardFlightResult,
    VendorSearchStatus,
)

ENABLED_ADAPTERS: list[BaseSupplierAdapter] = [
    FixtureSupplierAdapter("vendor_alpha", "Authorised Supplier A (Fixture)", fare_offset=0.0),
    FixtureSupplierAdapter("vendor_beta", "Authorised Supplier B (Fixture)", fare_offset=-350.0),
]


async def dispatch_meta_search(request: FlightSearchRequest) -> FlightSearchResponse:
    """Run parallel flight search across enabled adapters and sort comparable fares ascending."""
    search_id = f"srch_{uuid.uuid4().hex[:12]}"
    tasks = [adapter.search_flights(request, search_id) for adapter in ENABLED_ADAPTERS]
    outcomes = await asyncio.gather(*tasks, return_exceptions=True)

    results: list[StandardFlightResult] = []
    vendor_statuses: list[VendorSearchStatus] = []

    for adapter, outcome in zip(ENABLED_ADAPTERS, outcomes, strict=True):
        if isinstance(outcome, Exception):
            vendor_statuses.append(
                VendorSearchStatus(
                    vendor_id=adapter.vendor_id,
                    vendor_name=adapter.vendor_name,
                    status="error",
                    error_message=str(outcome),
                )
            )
        else:
            results.extend(outcome)
            vendor_statuses.append(
                VendorSearchStatus(
                    vendor_id=adapter.vendor_id,
                    vendor_name=adapter.vendor_name,
                    status="ok",
                    result_count=len(outcome),
                )
            )

    results.sort(key=lambda offer: offer.total_fare)
    return FlightSearchResponse(
        search_id=search_id,
        vendor_statuses=vendor_statuses,
        results=results,
    )
