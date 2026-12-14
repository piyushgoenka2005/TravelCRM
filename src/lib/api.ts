const API_BASE = import.meta.env.VITE_API_BASE_URL || "/api/v1";

export interface ConnectorPublic {
  id: string;
  vendor_code: string;
  account_role: "main_pnr" | "search_pricing";
  login_id: string;
  otp_email_id: string;
  status: string;
  last_error: string | null;
  last_verified_at: string | null;
}

export interface FlightOffer {
  vendor_code: string;
  vendor_name: string;
  airline_code: string;
  airline_name: string;
  flight_number: string;
  origin: string;
  destination: string;
  departure_time: string;
  arrival_time: string;
  cabin: string;
  fare_family: string | null;
  baggage: string | null;
  refundable: boolean | null;
  total_fare: number;
  currency: string;
  offer_ref: string;
  comparison_status: "comparable" | "incomplete";
}

export interface VendorStatus {
  vendor_code: string;
  vendor_name: string;
  status: string;
  result_count: number;
  error?: string;
}

export interface SearchResponse {
  vendor_statuses: VendorStatus[];
  results: FlightOffer[];
}

export interface PnrWatchItem {
  id: string;
  pnr: string;
  passenger_last_name: string;
  vendor_code: string;
  origin: string;
  destination: string;
  travel_date: string;
  flight_number: string;
  cabin: string;
  paid_fare: number;
  estimated_reissue_fee: number;
  min_savings_alert: number;
  last_observed_fare: number | null;
  status: "active" | "paused";
  interval_minutes: number;
  last_checked_at: string | null;
}

export interface AlertItem {
  id: string;
  pnr: string;
  passenger_last_name: string;
  travel_date: string;
  route: string;
  flight_number: string;
  vendor_code: string;
  old_fare: number;
  new_fare: number;
  net_savings: number;
  channel: string;
  sent_at: string;
}

async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  let body = "";
  try {
    body = (await res.text()).trim();
  } catch {
    body = "";
  }

  if (res.status >= 500 && !body) {
    return "Backend API is unreachable on port 8000. Run 'npm run dev' (or 'npm run dev:api' if Vite is already running).";
  }

  if (body) {
    try {
      const parsed = JSON.parse(body) as { detail?: unknown };
      if (typeof parsed.detail === "string" && parsed.detail) {
        return `${fallback}: ${parsed.detail}`;
      }
    } catch {
      // Fall through to plain-text error response
    }
    return `${fallback} (${res.status}): ${body}`;
  }

  return `${fallback} (${res.status})`;
}

export async function listConnectors(): Promise<ConnectorPublic[]> {
  const res = await fetch(`${API_BASE}/connectors`);
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to fetch connectors"));
  return res.json();
}

export async function connectIndigo(payload: {
  account_role: "main_pnr" | "search_pricing";
  login_id: string;
  password: string;
  otp_email_id: string;
}): Promise<ConnectorPublic> {
  const res = await fetch(`${API_BASE}/connectors/indigo/connect`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to connect IndiGo"));
  return res.json();
}

export async function verifyIndigoOtp(payload: {
  account_role: "main_pnr" | "search_pricing";
  otp_code: string;
}): Promise<ConnectorPublic> {
  const res = await fetch(`${API_BASE}/connectors/indigo/verify-otp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res, "OTP verification failed"));
  return res.json();
}

export async function syncMainAccountPnrs(): Promise<{ fetched: number; newly_enrolled: number }> {
  const res = await fetch(`${API_BASE}/connectors/indigo/sync-pnrs`, { method: "POST" });
  if (!res.ok) throw new Error(await readErrorMessage(res, "PNR sync failed"));
  return res.json();
}

export async function searchFlights(payload: {
  origin: string;
  destination: string;
  travel_date: string;
  cabin: string;
}): Promise<SearchResponse> {
  const res = await fetch(`${API_BASE}/search/flights`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Search failed"));
  return res.json();
}

export async function listPnrWatches(): Promise<PnrWatchItem[]> {
  const res = await fetch(`${API_BASE}/pnr-watches`);
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to load watches"));
  return res.json();
}

export async function createPnrWatch(payload: {
  pnr: string;
  passenger_last_name: string;
  origin: string;
  destination: string;
  travel_date: string;
  flight_number: string;
  cabin: string;
  paid_fare: number;
  estimated_reissue_fee: number;
  min_savings_alert: number;
  notify_target?: string;
}): Promise<{ id: string; pnr: string; status: string }> {
  const res = await fetch(`${API_BASE}/pnr-watches`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to enroll PNR"));
  return res.json();
}

export async function checkSinglePnr(watchId: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${API_BASE}/pnr-watches/${watchId}/check`, { method: "POST" });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Check failed"));
  return res.json();
}

export async function runDuePnrChecks(): Promise<{
  synced_fetched: number;
  synced_new: number;
  sync_error?: string | null;
  checked: number;
}> {
  const res = await fetch(`${API_BASE}/cron/check-pnrs`, { method: "POST" });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Batch check failed"));
  return res.json();
}

export async function updatePnrWatchStatus(
  watchId: string,
  status: "active" | "paused"
): Promise<void> {
  const res = await fetch(`${API_BASE}/pnr-watches/${watchId}/status`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status }),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Status update failed"));
}

export async function deletePnrWatch(watchId: string): Promise<void> {
  const res = await fetch(`${API_BASE}/pnr-watches/${watchId}`, {
    method: "DELETE",
  });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Delete failed"));
}

export async function listAlerts(): Promise<AlertItem[]> {
  const res = await fetch(`${API_BASE}/alerts`);
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to load alerts"));
  return res.json();
}
