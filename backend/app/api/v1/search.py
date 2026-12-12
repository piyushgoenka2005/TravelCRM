import asyncio
import uuid

from fastapi import APIRouter

from app.connectors.mock_fixture import FixtureSupplierAdapter
from app.schemas.common import (
    FlightSearchRequest,
    FlightSearchResponse,
    StandardFlightResult,
    VendorSearchStatus,
)

router = APIRouter(prefix="/search", tags=["meta-search"])

_ADAPTERS = [
    FixtureSupplierAdapter("vendor_alpha", "Authorised Supplier A (Fixture)", fare_offset=0.0),
    FixtureSupplierAdapter("vendor_beta", "Authorised Supplier B (Fixture)", fare_offset=-350.0),
]


@router.post("/flights", response_model=FlightSearchResponse)
async def search_flights(payload: FlightSearchRequest) -> FlightSearchResponse:
    """Dispatch a parallel flight search across enabled supplier adapters and rank by price."""
    search_id = f"srch_{uuid.uuid4().hex[:12]}"
    agency_id = "demo_agency_001"

    tasks = [adapter.search_flights(payload, agency_id, search_id) for adapter in _ADAPTERS]
    outcomes = await asyncio.gather(*tasks, return_exceptions=True)

    results: list[StandardFlightResult] = []
    vendor_statuses: list[VendorSearchStatus] = []

    for adapter, outcome in zip(_ADAPTERS, outcomes, strict=True):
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
