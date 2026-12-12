const API_BASE = import.meta.env.VITE_API_BASE_URL || "/api/v1";

export interface StandardFlightResult {
  agency_id: string;
  vendor_id: string;
  search_id: string;
  airline: string;
  flight_number: string;
  departure_airport: string;
  arrival_airport: string;
  departure_time: string;
  arrival_time: string;
  cabin: string;
  fare_family: string | null;
  baggage: string | null;
  refundable: boolean | null;
  base_fare: number | null;
  taxes: number | null;
  total_fare: number;
  currency: string;
  supplier_offer_reference: string;
  price_checked_at: string;
  comparison_status: "comparable" | "incomplete";
}

export interface VendorSearchStatus {
  vendor_id: string;
  vendor_name: string;
  status: "ok" | "timeout" | "error" | "unsupported";
  result_count: number;
  error_message: string | null;
}

export interface FlightSearchResponse {
  search_id: string;
  vendor_statuses: VendorSearchStatus[];
  results: StandardFlightResult[];
}

export interface SavingsPreviewResponse {
  estimated_net_savings: number;
  platform_commission: number;
  agency_retained_savings: number;
  qualifies_for_review: boolean;
}

export async function searchFlights(payload: {
  origin: string;
  destination: string;
  departure_date: string;
  adults: number;
  cabin: string;
}): Promise<FlightSearchResponse> {
  const res = await fetch(`${API_BASE}/search/flights`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Search failed: ${res.status}`);
  return res.json();
}

export async function previewSavings(payload: {
  original_ticket_value: number;
  new_ticket_value: number;
  airline_reissue_charges: number;
  supplier_fees: number;
  commission_pct: number;
}): Promise<SavingsPreviewResponse> {
  const res = await fetch(`${API_BASE}/price-watch/savings-preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Savings preview failed: ${res.status}`);
  return res.json();
}
