from fastapi import APIRouter
from pydantic import BaseModel

router = APIRouter(prefix="/price-watch", tags=["price-watch"])


class SavingsPreviewRequest(BaseModel):
    """Inputs to calculate estimated net reissue savings and platform commission."""

    original_ticket_value: float
    new_ticket_value: float
    airline_reissue_charges: float = 0.0
    supplier_fees: float = 0.0
    other_charges: float = 0.0
    commission_pct: float = 20.0


class SavingsPreviewResponse(BaseModel):
    """Calculated net savings and platform vs. agency share."""

    estimated_net_savings: float
    platform_commission: float
    agency_retained_savings: float
    qualifies_for_review: bool


@router.post("/savings-preview", response_model=SavingsPreviewResponse)
async def preview_savings(payload: SavingsPreviewRequest) -> SavingsPreviewResponse:
    """Compute estimated net savings after reissue charges and platform commission share."""
    net = (
        payload.original_ticket_value
        - payload.new_ticket_value
        - payload.airline_reissue_charges
        - payload.supplier_fees
        - payload.other_charges
    )
    qualifies = net > 0
    commission = round(max(net, 0.0) * (payload.commission_pct / 100.0), 2)
    retained = round(max(net, 0.0) - commission, 2)
    return SavingsPreviewResponse(
        estimated_net_savings=round(net, 2),
        platform_commission=commission,
        agency_retained_savings=retained,
        qualifies_for_review=qualifies,
    )
