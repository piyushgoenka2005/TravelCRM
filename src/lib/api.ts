const API_BASE = import.meta.env.VITE_API_BASE_URL || "/api/v1";

export interface StandardFlightResult {
  vendor_id: string;
  vendor_name: string;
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

export interface PriceWatchItem {
  id: string;
  reference_label: string;
  origin: string;
  destination: string;
  travel_date: string;
  flight_number: string;
  cabin: string;
  original_fare: number;
  min_drop_amount: number;
  interval_minutes: number;
  status: "active" | "paused";
  last_checked_at: string | null;
  last_observed_fare: number | null;
  last_observed_vendor: string | null;
}

export interface PriceWatchAlertItem {
  id: string;
  watch_id: string;
  reference_label: string;
  route: string;
  flight_number: string;
  vendor_id: string;
  reference_fare: number;
  observed_fare: number;
  gross_drop: number;
  detected_at: string;
  status: "unread" | "acknowledged";
}

export interface PriceWatchCheckResponse {
  watch: PriceWatchItem;
  lowest_offer: StandardFlightResult | null;
  gross_drop: number | null;
  alert_triggered: boolean;
  alert: PriceWatchAlertItem | null;
}

export async function searchFlights(payload: {
  origin: string;
  destination: string;
  departure_date: string;
  return_date?: string | null;
  adults: number;
  cabin: string;
  direct_only: boolean;
}): Promise<FlightSearchResponse> {
  const res = await fetch(`${API_BASE}/search/flights`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Search failed: ${res.status}`);
  return res.json();
}

export async function listWatches(): Promise<PriceWatchItem[]> {
  const res = await fetch(`${API_BASE}/price-watch/watches`);
  if (!res.ok) throw new Error(`Failed to load watches: ${res.status}`);
  return res.json();
}

export async function createWatch(payload: {
  reference_label: string;
  origin: string;
  destination: string;
  travel_date: string;
  flight_number: string;
  cabin: string;
  original_fare: number;
  min_drop_amount: number;
  interval_minutes: number;
}): Promise<PriceWatchItem> {
  const res = await fetch(`${API_BASE}/price-watch/watches`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Failed to create watch: ${res.status}`);
  return res.json();
}

export async function checkWatchNow(watchId: string): Promise<PriceWatchCheckResponse> {
  const res = await fetch(`${API_BASE}/price-watch/watches/${watchId}/check`, {
    method: "POST",
  });
  if (!res.ok) throw new Error(`Check failed: ${res.status}`);
  return res.json();
}

export async function updateWatchStatus(
  watchId: string,
  status: "active" | "paused"
): Promise<PriceWatchItem> {
  const res = await fetch(`${API_BASE}/price-watch/watches/${watchId}/status`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status }),
  });
  if (!res.ok) throw new Error(`Failed to update watch status: ${res.status}`);
  return res.json();
}

export async function listAlerts(): Promise<PriceWatchAlertItem[]> {
  const res = await fetch(`${API_BASE}/price-watch/alerts`);
  if (!res.ok) throw new Error(`Failed to load alerts: ${res.status}`);
  return res.json();
}
