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
  tenant_id?: string;
  account_role: "main_pnr" | "search_pricing";
  login_id: string;
  otp_email_id: string;
  imap_auto_otp: boolean;
  has_proxy?: boolean;
  proxy_masked?: string | null;
  otp_challenge_id?: string | null;
  otp_challenge_expires_at?: string | null;
  last_keepalive_at?: string | null;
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
  base_fare: number | null;
  taxes: number | null;
  total_fare: number;
  currency: string;
  offer_ref: string | null;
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
  challenge_id?: string | null;
  expires_at?: string | null;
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
        challenge_id?: string;
        expires_at?: string;
      };
      if (parsed.otp_required && parsed.account_role && parsed.otp_email_id) {
        throw new OtpRequiredError({
          account_role: parsed.account_role,
          otp_email_id: parsed.otp_email_id,
          login_id: parsed.login_id ?? "IndiGo",
          challenge_id: parsed.challenge_id ?? null,
          expires_at: parsed.expires_at ?? null,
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
  proxy_url?: string;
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

export interface PnrReportSyncResult {
  fetched: number;
  newly_enrolled: number;
  retired?: { cancelled: number; changed: number; flown: number };
  report_rows?: number;
  active_pnrs?: number;
  cancelled_pnrs?: number;
  flown_pnrs?: number;
  unknown_fare_pnrs?: number;
  legs_to_watch?: number;
  date_range_applied?: boolean | null;
  warnings?: string[];
}

export interface ReportInboxStatus {
  enabled: boolean;
  folder: string;
  main_account_automation: boolean;
  last_import: (PnrReportSyncResult & { file: string; imported_at: string; error?: string }) | null;
}

export async function getReportInboxStatus(): Promise<ReportInboxStatus> {
  const res = await fetch(`${API_BASE}/connectors/indigo/report-inbox`);
  if (!res.ok) throw new Error(await readErrorMessage(res, "Report inbox status failed"));
  return res.json();
}

export async function syncMainAccountPnrs(): Promise<PnrReportSyncResult> {
  const res = await fetch(`${API_BASE}/connectors/indigo/sync-pnrs`, { method: "POST" });
  if (!res.ok) throw new Error(await readErrorMessage(res, "PNR sync failed"));
  return res.json();
}

export async function importTransactionReport(csvText: string): Promise<PnrReportSyncResult> {
  const res = await fetch(`${API_BASE}/connectors/indigo/import-transaction-report`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ csv_text: csvText }),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Transaction Report import failed"));
  return res.json();
}

export function describePnrReportSync(res: PnrReportSyncResult, source: string): string {
  const retired = res.retired ?? { cancelled: 0, changed: 0, flown: 0 };
  const parts = [
    `${source}: ${res.active_pnrs ?? res.fetched} active PNR(s), ${res.legs_to_watch ?? res.fetched} journey(s) watched (${res.newly_enrolled} new).`,
  ];
  if (res.report_rows != null) {
    parts.push(
      `Stopped watching ${retired.cancelled} cancelled, ${retired.changed} changed and ${retired.flown} flown leg(s).`
    );
  }
  for (const warning of res.warnings ?? []) parts.push(`Note: ${warning}`);
  return parts.join(" ");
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

export interface IndiGoGuardSnapshot {
  session_partition: string;
  home_url: string;
  manage_booking_url: string;
  whitelisted_origins: string[];
  otp_timeout_seconds: number;
  status: string;
  status_message: string | null;
  rate_limiter: {
    concurrency: number;
    active: boolean;
    queued_live: number;
    queued_background: number;
    requests_last_minute: number;
    max_per_minute: number;
    requests_last_hour: number;
    max_per_hour: number;
    cooldown_remaining_ms: number;
  };
  circuit_breaker: {
    state: "closed" | "open";
    status_label: string;
    consecutive_trips: number;
    cooldown_until: string | null;
    remaining_cooldown_ms: number;
    last_reason: string | null;
  };
  diagnostic_capture_enabled?: boolean;
  captured_search_hosts?: string[];
  recent_captured_count: number;
  recent_events: Array<{
    url: string;
    method: string;
    status: number;
    transport: string;
    captured_at: string;
  }>;
}

export interface SearchTemplateSummary {
  host: string;
  url: string;
  method: string;
  headers: Record<string, string>;
  auth_sources: string[];
  body: unknown;
  response_status?: number | null;
  captured_at?: string | null;
}

export async function getIndiGoSearchTemplates(): Promise<{
  diagnostic_capture_enabled: boolean;
  templates: Record<string, SearchTemplateSummary>;
}> {
  const res = await fetch(`${API_BASE}/connectors/indigo/search-template`);
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to load search templates"));
  return res.json();
}

export async function toggleIndiGoDiagnosticCapture(enabled: boolean): Promise<{
  diagnostic_capture_enabled: boolean;
  templates: Record<string, SearchTemplateSummary>;
  guard: IndiGoGuardSnapshot;
}> {
  const res = await fetch(`${API_BASE}/connectors/indigo/capture-search-template`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to toggle diagnostic capture"));
  return res.json();
}

export async function runIndiGoKeepalive(): Promise<{
  outcomes: Array<{ role: string; status: string; detail?: string }>;
  guard: IndiGoGuardSnapshot;
}> {
  const res = await fetch(`${API_BASE}/connectors/indigo/keepalive`, { method: "POST" });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Session keepalive failed"));
  return res.json();
}

export async function getIndiGoGuardStatus(): Promise<IndiGoGuardSnapshot> {
  const res = await fetch(`${API_BASE}/connectors/indigo/guard-status`);
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to load IndiGo guard status"));
  return res.json();
}

export async function resetIndiGoCooldown(): Promise<IndiGoGuardSnapshot> {
  const res = await fetch(`${API_BASE}/connectors/indigo/reset-cooldown`, { method: "POST" });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to reset IndiGo cooldown"));
  return res.json();
}

export async function inspectIndiGoManageBooking(payload: {
  pnr: string;
  last_name: string;
  account_role?: "main_pnr" | "search_pricing";
}): Promise<{
  result: { pnr: string; last_name: string; url: string; captured_events: unknown[] };
  guard: IndiGoGuardSnapshot;
}> {
  const res = await fetch(`${API_BASE}/connectors/indigo/manage-booking`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Manage booking inspection failed"));
  return res.json();
}

export interface TenantConfig {
  id: string;
  slug: string;
  name: string;
  price_watch_enabled: boolean;
  subscription_status: "active" | "past_due" | "unpaid" | "trial";
  default_min_savings_amount: number;
  default_min_savings_pct: number;
}

export interface SaaSPriceWatchItem {
  id: string;
  tenant_id: string;
  booking_id: string;
  booking_ref: string;
  service_type: "flight" | "hotel";
  supplier_code: string;
  pnr: string;
  passenger_last_name: string;
  flight_number: string;
  origin: string;
  destination: string;
  depart_at: string;
  arrive_at: string | null;
  cabin_class: string;
  corporate_code: string | null;
  is_corporate: boolean;
  pax_count?: number;
  product_class?: string | null;
  booked_fare_estimated?: boolean;
  review_verdict?: "confirmed" | "wrong_alert" | null;
  review_note?: string | null;
  reviewed_at?: string | null;
  booked_amount: number;
  currency: string;
  status: "active" | "price_dropped" | "failing" | "paused" | "cancelled" | "changed" | "flown";
  current_amount: number | null;
  price_delta: number | null;
  last_checked_at: string | null;
  next_check_at: string | null;
  consecutive_failures: number;
  failure_code: string | null;
  failure_reason: string | null;
  created_at: string;
}

export interface PriceWatchKpis {
  total_count: number;
  active_count: number;
  price_dropped_count: number;
  failing_count: number;
  paused_count: number;
  total_potential_savings_minor: number;
}

export interface PriceWatchListResponse {
  tenant: TenantConfig;
  kpis: PriceWatchKpis;
  items: SaaSPriceWatchItem[];
}

export interface PriceWatchSnapshotItem {
  id: string;
  watch_id: string;
  checked_amount: number;
  currency: string;
  raw_fare_meta: Record<string, unknown> | null;
  checked_at: string;
}

export function formatMinorCurrency(minorAmount: number | null | undefined, currency = "INR"): string {
  if (minorAmount == null) return "—";
  const major = minorAmount / 100;
  try {
    return new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: currency || "INR",
      maximumFractionDigits: major % 1 === 0 ? 0 : 2,
    }).format(major);
  } catch {
    return `${currency} ${major.toLocaleString("en-IN")}`;
  }
}

export async function listSaaSPriceWatches(
  status?: string,
  q?: string
): Promise<PriceWatchListResponse> {
  const params = new URLSearchParams();
  if (status && status !== "all") params.set("status", status);
  if (q && q.trim()) params.set("q", q.trim());
  const qs = params.toString();
  const res = await fetch(`${API_BASE}/price-watches${qs ? `?${qs}` : ""}`);
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to load price watches"));
  return res.json();
}

export async function recheckSaaSPriceWatch(
  watchId: string
): Promise<{ watch: SaaSPriceWatchItem; evaluation?: Record<string, unknown>; error?: string }> {
  const res = await fetch(`${API_BASE}/price-watches/${watchId}/recheck`, { method: "POST" });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Re-check failed"));
  return res.json();
}

export async function reviewSaaSPriceWatch(
  watchId: string,
  verdict: "confirmed" | "wrong_alert" | "clear",
  note?: string
): Promise<SaaSPriceWatchItem> {
  const res = await fetch(`${API_BASE}/price-watches/${watchId}/review`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ verdict, note: note ?? null }),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Saving review failed"));
  return res.json();
}

export async function updateSaaSPriceWatchStatus(
  watchId: string,
  action: "active" | "paused" | "resolve"
): Promise<SaaSPriceWatchItem> {
  const res = await fetch(`${API_BASE}/price-watches/${watchId}/status`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action }),
  });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Status update failed"));
  return res.json();
}

export async function listPriceWatchSnapshots(
  watchId: string
): Promise<PriceWatchSnapshotItem[]> {
  const res = await fetch(`${API_BASE}/price-watches/${watchId}/snapshots`);
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to load fare snapshots"));
  return res.json();
}

export async function deleteSaaSPriceWatch(watchId: string): Promise<void> {
  const res = await fetch(`${API_BASE}/price-watches/${watchId}`, { method: "DELETE" });
  if (!res.ok) throw new Error(await readErrorMessage(res, "Failed to delete watch"));
}

export async function runPriceWatchSchedulerTick(enforceDue = false): Promise<{
  job_id: string;
  due_watches: number;
  deduplicated_lookups: number;
  checked: number;
  succeeded: number;
  failed: number;
  deferred_by_breaker: number;
}> {
  const res = await fetch(
    `${API_BASE}/price-watches/scheduler/tick?enforce_due=${enforceDue ? "true" : "false"}`,
    { method: "POST" }
  );
  if (!res.ok) throw new Error(await readErrorMessage(res, "Scheduler tick failed"));
  return res.json();
}
