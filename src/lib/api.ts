const API_BASE = import.meta.env.VITE_API_BASE_URL || "/api/v1";

export interface NdcConnectionPublic {
  id: string;
  provider: string;
  environment: "sandbox" | "production";
  agency_code: string;
  client_id: string;
  base_url: string;
  status: string;
  token_expires_at: string | null;
  last_error: string | null;
  last_verified_at: string | null;
  last_synced_at: string | null;
}

export interface ConnectorPublic {
  id: string;
  vendor_code: string;
  account_role: "main_pnr" | "search_pricing";
  login_id: string;
  otp_email_id: string;
  imap_auto_otp: boolean;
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
  fare_basis: string | null;
  corporate_code: string | null;
  is_corporate: boolean;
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
  source_channel: string;
  origin: string;
  destination: string;
  travel_date: string;
  flight_number: string;
  cabin: string;
  fare_family: string | null;
  fare_basis: string | null;
  corporate_code: string | null;
  is_corporate: boolean;
  pax_count: number;
  paid_fare: number;
  estimated_reissue_fee: number;
  min_savings_alert: number;
  last_observed_fare: number | null;
  status: "active" | "paused";
  interval_minutes: number;
  last_checked_at: string | null;
  next_check_at: string | null;
  last_error?: string | null;
}

export interface FareHistoryItem {
  id: string;
  observed_fare: number;
  fare_family: string | null;
  fare_basis: string | null;
  is_corporate: boolean;
  price_difference: number;
  checked_at: string;
}

export interface AlertItem {
  id: string;
  pnr: string;
  passenger_last_name: string;
  travel_date: string;
  route: string;
  flight_number: string;
  vendor_code: string;
  is_corporate: boolean;
  corporate_code: string | null;
  old_fare: number;
  new_fare: number;
  price_difference: number;
  net_savings: number;
  channel: string;
  checked_at: string;
  sent_at: string;
}

export interface JobRunItem {
  id: string;
  job_type: string;
  trigger: string;
  status: string;
  items_total: number;
  items_succeeded: number;
  items_failed: number;
  route_date_searches: number;
  buckets_total: number;
  buckets_completed: number;
  current_step: string | null;
  cancel_requested?: boolean;
  error_summary: string | null;
  otp_challenge?: OtpChallenge | null;
  started_at: string;
  finished_at: string | null;
}

export interface OtpChallenge {
  account_role: "main_pnr" | "search_pricing";
  otp_email_id: string;
  login_id: string;
  message: string;
}

export class OtpRequiredError extends Error {
  challenge: OtpChallenge;
  constructor(challenge: OtpChallenge) {
    super(challenge.message);
    this.name = "OtpRequiredError";
    this.challenge = challenge;
  }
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
      const parsed = JSON.parse(body) as {
        detail?: unknown;
        otp_required?: boolean;
        account_role?: "main_pnr" | "search_pricing";
        otp_email_id?: string;
        login_id?: string;
      };
      if (parsed.otp_required && parsed.account_role && parsed.otp_email_id) {
        throw new OtpRequiredError({
          account_role: parsed.account_role,
          otp_email_id: parsed.otp_email_id,
          login_id: parsed.login_id ?? "IndiGo",
          message:
            typeof parsed.detail === "string" && parsed.detail
              ? parsed.detail
              : `Enter OTP sent to ${parsed.otp_email_id}`,
        });
      }
      if (typeof parsed.detail === "string" && parsed.detail) {
        return `${fallback}: ${parsed.detail}`;
      }
    } catch (err) {
      if (err instanceof OtpRequiredError) throw err;
      // Fall through to plain-text error response
    }
    return `${fallback} (${res.status}): ${body}`;
  }

  return `${fallback} (${res.status})`;
}

export async function listNdcConnections(): Promise<NdcConnectionPublic[]> {
  const res = await fetch(`${API_BASE}/connectors/ndc`);
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to load NDC status"));
  return res.json();
}

export async function connectIndigoNdc(payload: {
  environment: "sandbox" | "production";
  agency_code: string;
  client_id: string;
  client_secret: string;
  api_key?: string;
  base_url?: string;
}): Promise<NdcConnectionPublic> {
  const res = await fetch(`${API_BASE}/connectors/ndc/connect`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to connect IndiGo NDC"));
  return res.json();
}

export async function syncNdcPnrs(): Promise<{
  fetched: number;
  newly_enrolled: number;
  job_id: string;
}> {
  const res = await fetch(`${API_BASE}/connectors/ndc/sync-pnrs`, { method: "POST" });
  if (!res.ok) throw new Error(await readErrorMessage(res, "NDC PNR sync failed"));
  return res.json();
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
  imap_app_password?: string;
}): Promise<ConnectorPublic> {
  const res = await fetch(`${API_BASE}/connectors/indigo/connect`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to connect IndiGo"));
  return res.json();
}

export async function retriggerIndigoOtp(
  accountRole: "main_pnr" | "search_pricing"
): Promise<ConnectorPublic> {
  const res = await fetch(`${API_BASE}/connectors/indigo/retrigger-otp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ account_role: accountRole }),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Could not request fresh OTP"));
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
  corporate_code?: string;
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

export async function getPnrFareHistory(watchId: string): Promise<FareHistoryItem[]> {
  const res = await fetch(`${API_BASE}/pnr-watches/${watchId}/fare-history`);
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to load fare history"));
  return res.json();
}

export async function checkSinglePnr(watchId: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${API_BASE}/pnr-watches/${watchId}/check`, { method: "POST" });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Check failed"));
  return res.json();
}

export async function runDuePnrChecks(): Promise<{
  job_id?: string;
  synced_fetched: number;
  synced_new: number;
  sync_error?: string | null;
  route_date_searches?: number;
  checked: number;
  succeeded?: number;
  failed?: number;
  first_error?: string | null;
}> {
  const res = await fetch(`${API_BASE}/cron/check-pnrs?enforce_due=false`, { method: "POST" });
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

export async function listJobRuns(): Promise<JobRunItem[]> {
  const res = await fetch(`${API_BASE}/jobs`);
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to load jobs"));
  return res.json();
}

export async function startAsyncPriceCheck(payload?: {
  enforce_due?: boolean;
  include_sync?: boolean;
  resume_job_id?: string | null;
}): Promise<JobRunItem> {
  const res = await fetch(`${API_BASE}/price-watch/run-async`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      enforce_due: payload?.enforce_due ?? false,
      include_sync: payload?.include_sync ?? false,
      resume_job_id: payload?.resume_job_id ?? null,
    }),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to start price check"));
  return res.json();
}

export async function getJobStatus(jobId: string): Promise<JobRunItem> {
  const res = await fetch(`${API_BASE}/jobs/${jobId}`);
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to load job status"));
  return res.json();
}

export async function cancelJobRun(jobId: string): Promise<JobRunItem> {
  const res = await fetch(`${API_BASE}/jobs/${jobId}/cancel`, { method: "POST" });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to stop price check"));
  return res.json();
}
