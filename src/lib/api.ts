const API_BASE = import.meta.env.VITE_API_BASE_URL || "/api/v1";

export type PortalAccountRole = "search_pricing";

export interface ConnectorPublic {
  id: string;
  vendor_code: string;
  tenant_id?: string;
  account_role: PortalAccountRole;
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
  current_watch_ids?: string[];
  current_route_label?: string | null;
  cancel_requested?: boolean;
  error_summary: string | null;
  otp_challenge?: OtpChallenge | null;
  started_at: string;
  finished_at: string | null;
}

export interface OtpChallenge {
  account_role: PortalAccountRole;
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

export class BackendUnavailableError extends Error {
  constructor(message = "No backend API connected yet (frontend-only mode).") {
    super(message);
    this.name = "BackendUnavailableError";
  }
}

function isJsonResponse(res: Response): boolean {
  const ct = res.headers.get("content-type") || "";
  return ct.toLowerCase().includes("application/json");
}

async function fetchJsonOrFallback<T>(url: string, fallback: T): Promise<T> {
  try {
    const res = await fetch(url);
    if (!res.ok || !isJsonResponse(res)) return fallback;
    return (await res.json()) as T;
  } catch {
    return fallback;
  }
}

async function ensureOk(res: Response, fallback: string): Promise<void> {
  if (!res.ok || !isJsonResponse(res)) {
    const msg = await readErrorMessage(res, fallback);
    if (msg === "No backend API connected yet (frontend-only mode).") {
      throw new BackendUnavailableError(msg);
    }
    throw new Error(msg);
  }
}

async function parseJsonOrThrow<T>(res: Response, fallback: string): Promise<T> {
  await ensureOk(res, fallback);
  return (await res.json()) as T;
}

async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  let body = "";
  try {
    body = (await res.text()).trim();
  } catch {
    body = "";
  }

  if (
    res.status === 404 ||
    (res.status >= 500 && (!body || body.startsWith("<")))
  ) {
    return "No backend API connected yet (frontend-only mode).";
  }

  if (body) {
    if (body.startsWith("<!doctype") || body.startsWith("<html") || body.startsWith("<")) {
      return "No backend API connected yet (frontend-only mode).";
    }
    try {
      const parsed = JSON.parse(body) as {
        detail?: unknown;
        otp_required?: boolean;
        account_role?: PortalAccountRole;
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

export async function listConnectors(): Promise<ConnectorPublic[]> {
  return fetchJsonOrFallback(`${API_BASE}/connectors`, []);
}

export async function connectIndigo(payload: {
  account_role: PortalAccountRole;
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
  }).catch(() => {
    throw new BackendUnavailableError();
  });
  return parseJsonOrThrow(res, "Failed to connect IndiGo");
}

export async function retriggerIndigoOtp(
  accountRole: PortalAccountRole
): Promise<ConnectorPublic> {
  const res = await fetch(`${API_BASE}/connectors/indigo/retrigger-otp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ account_role: accountRole }),
  }).catch(() => {
    throw new BackendUnavailableError();
  });
  return parseJsonOrThrow(res, "Could not request fresh OTP");
}

export async function verifyIndigoOtp(payload: {
  account_role: PortalAccountRole;
  otp_code: string;
}): Promise<ConnectorPublic> {
  const res = await fetch(`${API_BASE}/connectors/indigo/verify-otp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }).catch(() => {
    throw new BackendUnavailableError();
  });
  return parseJsonOrThrow(res, "OTP verification failed");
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
  last_import: (PnrReportSyncResult & { file: string; imported_at: string; error?: string }) | null;
}

export async function getReportInboxStatus(): Promise<ReportInboxStatus | null> {
  return fetchJsonOrFallback(`${API_BASE}/connectors/indigo/report-inbox`, null);
}

export async function importTransactionReport(
  csvText: string,
  fileName?: string
): Promise<PnrReportSyncResult> {
  const res = await fetch(`${API_BASE}/connectors/indigo/import-transaction-report`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ csv_text: csvText, file_name: fileName }),
  });
  return parseJsonOrThrow(res, "Transaction Report import failed");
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
  if (!res.ok || !isJsonResponse(res)) {
    throw new Error(await readErrorMessage(res, "Search failed"));
  }
  return res.json();
}

export async function listPnrWatches(): Promise<PnrWatchItem[]> {
  return fetchJsonOrFallback(`${API_BASE}/pnr-watches`, []);
}

export async function getPnrFareHistory(watchId: string): Promise<FareHistoryItem[]> {
  const res = await fetch(`${API_BASE}/pnr-watches/${watchId}/fare-history`);
  return parseJsonOrThrow(res, "Failed to load fare history");
}

export async function checkSinglePnr(watchId: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${API_BASE}/pnr-watches/${watchId}/check`, { method: "POST" });
  return parseJsonOrThrow(res, "Check failed");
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
  return parseJsonOrThrow(res, "Batch check failed");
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
  await ensureOk(res, "Status update failed");
}

export async function deletePnrWatch(watchId: string): Promise<void> {
  const res = await fetch(`${API_BASE}/pnr-watches/${watchId}`, {
    method: "DELETE",
  });
  await ensureOk(res, "Delete failed");
}

export async function listAlerts(): Promise<AlertItem[]> {
  return fetchJsonOrFallback(`${API_BASE}/alerts`, []);
}

export async function listJobRuns(): Promise<JobRunItem[]> {
  return fetchJsonOrFallback(`${API_BASE}/jobs`, []);
}

export async function startAsyncPriceCheck(payload?: {
  enforce_due?: boolean;
  include_sync?: boolean;
  resume_job_id?: string | null;
  concurrency?: number;
}): Promise<JobRunItem> {
  const res = await fetch(`${API_BASE}/price-watch/run-async`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      enforce_due: payload?.enforce_due ?? false,
      include_sync: payload?.include_sync ?? false,
      resume_job_id: payload?.resume_job_id ?? null,
      concurrency: payload?.concurrency ?? 3,
    }),
  });
  return parseJsonOrThrow(res, "Failed to start price check");
}

export async function getJobStatus(jobId: string): Promise<JobRunItem> {
  const res = await fetch(`${API_BASE}/jobs/${jobId}`);
  return parseJsonOrThrow(res, "Failed to load job status");
}

export async function cancelJobRun(jobId: string): Promise<JobRunItem> {
  const res = await fetch(`${API_BASE}/jobs/${jobId}/cancel`, { method: "POST" });
  return parseJsonOrThrow(res, "Failed to stop price check");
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
  return fetchJsonOrFallback(`${API_BASE}/connectors/indigo/search-template`, {
    diagnostic_capture_enabled: false,
    templates: {},
  });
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
  return parseJsonOrThrow(res, "Failed to toggle diagnostic capture");
}

export async function runIndiGoKeepalive(): Promise<{
  outcomes: Array<{ role: string; status: string; detail?: string }>;
  guard: IndiGoGuardSnapshot;
}> {
  const res = await fetch(`${API_BASE}/connectors/indigo/keepalive`, { method: "POST" });
  return parseJsonOrThrow(res, "Session keepalive failed");
}

export async function getIndiGoGuardStatus(): Promise<IndiGoGuardSnapshot | null> {
  return fetchJsonOrFallback<IndiGoGuardSnapshot | null>(
    `${API_BASE}/connectors/indigo/guard-status`,
    null
  );
}

export async function resetIndiGoCooldown(): Promise<IndiGoGuardSnapshot> {
  const res = await fetch(`${API_BASE}/connectors/indigo/reset-cooldown`, { method: "POST" });
  return parseJsonOrThrow(res, "Failed to reset IndiGo cooldown");
}

export async function inspectIndiGoManageBooking(payload: {
  pnr: string;
  last_name: string;
  account_role?: PortalAccountRole;
}): Promise<{
  result: { pnr: string; last_name: string; url: string; captured_events: unknown[] };
  guard: IndiGoGuardSnapshot;
}> {
  const res = await fetch(`${API_BASE}/connectors/indigo/manage-booking`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return parseJsonOrThrow(res, "Manage booking inspection failed");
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
  actual_ticket_fare_inr?: number | null;
  deducted_extras_inr?: number;
  net_paid_inr?: number | null;
  fare_breakdown?: {
    formula?: string;
    gross_total_inr?: number;
    actual_ticket_total_inr?: number;
    per_pax_ticket_inr?: number;
    deducted_total_inr?: number;
    per_pax_deducted_inr?: number;
    kept_fuel_cute_fee_inr?: number;
    pax_count?: number;
    journey_share_count?: number;
    deducted_items?: Array<{
      code: string;
      full_form: string;
      category: string;
      amount_inr: number;
    }>;
  } | null;
  review_verdict?: "confirmed" | "wrong_alert" | null;
  review_note?: string | null;
  reviewed_at?: string | null;
  booked_amount: number;
  currency: string;
  status:
    | "active"
    | "price_dropped"
    | "failing"
    | "paused"
    | "cancelled"
    | "changed"
    | "flown"
    | "ancillary_only";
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

const EMPTY_PRICE_WATCH_RESPONSE: PriceWatchListResponse = {
  tenant: {
    id: "default_agency",
    slug: "default",
    name: "Agency",
    price_watch_enabled: true,
    subscription_status: "active",
    default_min_savings_amount: 0,
    default_min_savings_pct: 0,
  },
  kpis: {
    total_count: 0,
    active_count: 0,
    price_dropped_count: 0,
    failing_count: 0,
    paused_count: 0,
    total_potential_savings_minor: 0,
  },
  items: [],
};

export async function listSaaSPriceWatches(
  status?: string,
  q?: string
): Promise<PriceWatchListResponse> {
  const params = new URLSearchParams();
  if (status && status !== "all") params.set("status", status);
  if (q && q.trim()) params.set("q", q.trim());
  const qs = params.toString();
  return fetchJsonOrFallback(
    `${API_BASE}/price-watches${qs ? `?${qs}` : ""}`,
    EMPTY_PRICE_WATCH_RESPONSE
  );
}

export async function recheckSaaSPriceWatch(
  watchId: string
): Promise<{ watch: SaaSPriceWatchItem; evaluation?: Record<string, unknown>; error?: string }> {
  const res = await fetch(`${API_BASE}/price-watches/${watchId}/recheck`, { method: "POST" });
  return parseJsonOrThrow(res, "Re-check failed");
}

export interface PnrDetailResponse {
  pnr: string;
  booking_ref: string;
  status: string;
  booked_on: string | null;
  booked_by: string;
  lead_passenger: string;
  email: string;
  phone: string;
  pax_count: number;
  passengers: Array<{ name: string; seat: string | null; pax_type: string }>;
  corporate_code: string | null;
  product_class: string | null;
  fare_brand_label: string;
  international: string;
  currency: string;
  has_split_transfer: boolean;
  flight_summary: {
    total_booking_before_refunds_inr: number;
    total_refund_inr: number;
    airfare_charge_inr: number;
    fuel_charge_inr: number;
    aviation_security_fee_inr: number;
    user_development_fee_inr: number;
    statutory_tax_inr: number;
    gst_inr: number;
    seat_fee_inr: number;
    total_gross_fare_inr: number;
    comparable_ticket_fare_inr: number;
    comparable_per_pax_inr: number;
    deducted_total_inr: number;
    deducted_per_pax_inr: number;
    deducted_items: Array<{
      code: string;
      full_form: string;
      category: string;
      amount_inr: number;
    }>;
  };
  watches: SaaSPriceWatchItem[];
  snapshots: PriceWatchSnapshotItem[];
  transactions: Array<{
    payment_number: string;
    transaction_date: string;
    payment_dtm: string;
    payment_status: string;
    total_inr: number;
    base_fare_inr: number;
    payment_amount_inr: number;
    pax_count: number;
    first_leg: string;
    flight_no: string;
    dep_date: string;
    source_file: string | null;
    is_split_transfer: boolean;
    deductibles: Array<{ code: string; full_form: string; amount_inr: number }>;
  }>;
}

export async function getPnrDetail(pnr: string): Promise<PnrDetailResponse> {
  const res = await fetch(`${API_BASE}/pnrs/${encodeURIComponent(pnr.trim().toUpperCase())}`);
  return parseJsonOrThrow(res, "Failed to load PNR details");
}

export async function syncSaaSPriceWatchBooking(
  watchId: string
): Promise<{ watch: SaaSPriceWatchItem; cancelled?: boolean; error?: string }> {
  const res = await fetch(`${API_BASE}/price-watches/${watchId}/sync-booking`, { method: "POST" });
  return parseJsonOrThrow(res, "Booking sync failed");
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
  return parseJsonOrThrow(res, "Saving review failed");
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
  return parseJsonOrThrow(res, "Status update failed");
}

export async function listPriceWatchSnapshots(
  watchId: string
): Promise<PriceWatchSnapshotItem[]> {
  const res = await fetch(`${API_BASE}/price-watches/${watchId}/snapshots`);
  return parseJsonOrThrow(res, "Failed to load fare snapshots");
}

export async function deleteSaaSPriceWatch(watchId: string): Promise<void> {
  const res = await fetch(`${API_BASE}/price-watches/${watchId}`, { method: "DELETE" });
  await ensureOk(res, "Failed to delete watch");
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
  return parseJsonOrThrow(res, "Scheduler tick failed");
}
