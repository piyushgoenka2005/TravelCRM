from fastapi import APIRouter

from app.connectors.registry import dispatch_meta_search
from app.schemas.common import FlightSearchRequest, FlightSearchResponse

router = APIRouter(prefix="/search", tags=["meta-search"])


@router.post("/flights", response_model=FlightSearchResponse)
async def search_flights(payload: FlightSearchRequest) -> FlightSearchResponse:
    """Dispatch a parallel flight search across enabled supplier adapters and rank by price."""
    return await dispatch_meta_search(payload)
