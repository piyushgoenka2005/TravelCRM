import crypto from "node:crypto";
import { decryptSecret, encryptSecret, getPool, maskProxyUrl } from "./db.mjs";
import {
  DEDUCTIBLE_CODE_META,
  PRODUCT_CLASS_CATALOG,
  calculateComparableTicketFare,
  normalizePnrLedgerRows,
  toNumericAmount,
} from "./fareCalculator.mjs";
import { matchWatchFare } from "./fareMatcher.mjs";
import { pollForIndigoOtp } from "./imapOtp.mjs";
import { indigoConnector } from "./indigoConnector.mjs";
import { CircuitOpenError, indigoGuard, loadSearchTemplate, PortalSessionExpiredError } from "./indigoGuard.mjs";
import { ensureSchema, importTransactionReportCsv } from "./importer.mjs";

function formatIstDateOnly(val) {
  const dt = val instanceof Date ? val : new Date(val);
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return fmt.format(dt);
}

const DEFAULT_TENANT = {
  id: "default_agency",
  slug: "default",
  name: "Choudhary Travel World",
  price_watch_enabled: true,
  subscription_status: "active",
  default_min_savings_amount: 0,
  default_min_savings_pct: 0,
};

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function mapConnectorRow(r) {
  const rawProxy = r.encrypted_proxy_url ? decryptSecret(r.encrypted_proxy_url) : "";
  return {
    id: r.id,
    vendor_code: r.vendor_code,
    tenant_id: r.tenant_id,
    account_role: r.account_role,
    login_id: r.login_id,
    otp_email_id: r.otp_email_id,
    imap_auto_otp: Boolean(r.encrypted_imap_app_password),
    has_proxy: Boolean(rawProxy),
    proxy_masked: maskProxyUrl(rawProxy),
    otp_challenge_id: r.otp_challenge_id,
    otp_challenge_expires_at:
      r.otp_challenge_expires_at instanceof Date
        ? r.otp_challenge_expires_at.toISOString()
        : r.otp_challenge_expires_at,
    last_keepalive_at:
      r.last_keepalive_at instanceof Date
        ? r.last_keepalive_at.toISOString()
        : r.last_keepalive_at,
    status: r.status,
    last_error: r.last_error,
    last_verified_at:
      r.last_verified_at instanceof Date
        ? r.last_verified_at.toISOString()
        : r.last_verified_at,
  };
}

export function buildPnrDetailPayload(pnr, watchRows = [], txDbRows = [], snapshotRows = []) {
  const watches = watchRows.map(mapWatchRow);
  const rawObjects = txDbRows
    .map((r) => (r?.raw_data ? { ...r.raw_data, _sourceFile: r.source_file || null } : r))
    .filter(Boolean);

  const ledgerRows = normalizePnrLedgerRows(rawObjects);
  const latest = ledgerRows[ledgerRows.length - 1] || {};
  const first = ledgerRows[0] || latest;
  const firstWatch = watches[0] || null;

  const paxCount = Math.max(
    1,
    Number(firstWatch?.pax_count ?? (toNumericAmount(latest.PaxCount) || 1))
  );
  const journeyShareCount = Math.max(1, watches.length || 1);
  const fareCalc =
    ledgerRows.length > 0
      ? calculateComparableTicketFare(ledgerRows, paxCount, journeyShareCount)
      : null;

  // Compute itemized Flight Summary + Refund Summary using same chronological Split-PNR scaling
  let airfare = 0;
  let fuelCharge = 0;
  let asf = 0;
  let udf = 0;
  let statutoryTax = 0;
  let gst = 0;
  let seatFee = 0;
  let totalRefundAbs = 0;
  let grossChargedBeforeSplit = 0;
  let hasSplitTransfer = false;

  const statutoryCols = [
    "TF", "PSF", "PSFR", "RCF", "PHF",
    "AE", "BQ", "C4", "E7", "F6", "G8", "H9", "JC", "L7", "LK", "M6", "OP", "SG", "TP", "TR", "TS", "ZR",
  ];

  let runningPax =
    ledgerRows.length > 0
      ? Math.max(1, Math.trunc(toNumericAmount(ledgerRows[0].PaxCount) || paxCount))
      : paxCount;

  const transactions = [];

  for (const r of ledgerRows) {
    const pNum = Math.trunc(toNumericAmount(r.PaymentNumber));
    const base = toNumericAmount(r.BaseFare);
    const total = toNumericAmount(r.Total);
    const payAmt = toNumericAmount(r.PaymentAmount);
    const otherFee = toNumericAmount(r.OtherFeeTotal);
    const rowPax = Math.max(1, Math.trunc(toNumericAmount(r.PaxCount) || runningPax));

    const isSplit =
      pNum >= 2 &&
      total === 0 &&
      base === 0 &&
      payAmt < 0 &&
      runningPax > 0 &&
      rowPax < runningPax;

    const rowDeductibles = [];
    for (const [code, meta] of Object.entries(DEDUCTIBLE_CODE_META)) {
      const v = toNumericAmount(r[code]);
      if (v) rowDeductibles.push({ code, full_form: meta.fullForm, amount_inr: v });
    }
    if (base === 0 && otherFee !== 0) {
      rowDeductibles.push({
        code: "OtherFeeTotal",
        full_form: "Post-Booking Convenience / Service Fee",
        amount_inr: otherFee,
      });
    }

    transactions.push({
      payment_number: r.PaymentNumber || "",
      transaction_date: r["Transaction Date"] || "",
      payment_dtm: r.PaymentDtm || "",
      payment_status: r.PaymentStatus || "",
      total_inr: total,
      base_fare_inr: base,
      payment_amount_inr: payAmt,
      pax_count: rowPax,
      first_leg: r["First Leg"] || "",
      flight_no: r["First Leg Flight No"] || "",
      dep_date: r["First Leg Dep Date"] || "",
      source_file: r._sourceFile || null,
      is_split_transfer: isSplit,
      deductibles: rowDeductibles,
    });

    if (isSplit) {
      hasSplitTransfer = true;
      const ratio = rowPax / runningPax;
      airfare *= ratio;
      fuelCharge *= ratio;
      asf *= ratio;
      udf *= ratio;
      statutoryTax *= ratio;
      gst *= ratio;
      seatFee *= ratio;
      totalRefundAbs += Math.abs(payAmt);
      runningPax = rowPax;
      continue;
    }

    runningPax = rowPax;
    if (total > 0) grossChargedBeforeSplit += total;
    if (total < 0) totalRefundAbs += Math.abs(total);

    airfare += base;
    if (base !== 0) fuelCharge += otherFee;
    asf += toNumericAmount(r.ASF);
    udf += toNumericAmount(r.UDF) + toNumericAmount(r.UDFR);
    gst += toNumericAmount(r.GST) + toNumericAmount(r.IGT);
    seatFee += toNumericAmount(r.SEAT);
    for (const col of statutoryCols) {
      statutoryTax += toNumericAmount(r[col]);
    }
  }

  const r2 = (n) => Math.round(n * 100) / 100;
  const rawPc = String(firstWatch?.product_class || latest.ProductClass || "F").split("/")[0].trim().toUpperCase();
  const fareMetaCatalog = PRODUCT_CLASS_CATALOG[rawPc] || null;
  const syncedPassengers = watchRows.find((w) => Array.isArray(w?.fare_breakdown_json?.synced_passengers))
    ?.fare_breakdown_json?.synced_passengers;

  const isCancelledAll =
    Boolean(fareCalc?.isCancelled) ||
    (watches.length > 0 && watches.every((w) => w.status === "cancelled"));

  return {
    pnr,
    booking_ref: firstWatch?.booking_ref || `BK-${pnr}`,
    status: isCancelledAll
      ? "cancelled"
      : firstWatch?.status || "active",
    booked_on: latest.BookingDate || first.BookingDate || null,
    booked_by: latest.SourceOrganizationCode || latest.SourceAgentCode || "KTCCU336",
    lead_passenger: latest.Name1 || firstWatch?.passenger_last_name || "",
    email: latest.EmailAddress || "",
    phone: latest.HomePhone || "",
    pax_count: paxCount,
    passengers:
      Array.isArray(syncedPassengers) && syncedPassengers.length > 0
        ? syncedPassengers
        : [
            {
              name: latest.Name1 || firstWatch?.passenger_last_name || "Lead Passenger",
              seat: null,
              pax_type: "ADT",
            },
          ],
    corporate_code:
      firstWatch?.corporate_code ||
      (latest.BookingPromoCode ? String(latest.BookingPromoCode).trim().toUpperCase() : null),
    product_class: firstWatch?.product_class || latest.ProductClass || null,
    fare_brand_label: fareMetaCatalog?.label || firstWatch?.cabin_class || "Economy",
    international: latest.International || "D",
    currency: firstWatch?.currency || latest.CurrencyCode || "INR",
    has_split_transfer: hasSplitTransfer,
    flight_summary: {
      total_booking_before_refunds_inr: r2(grossChargedBeforeSplit),
      total_refund_inr: r2(totalRefundAbs),
      airfare_charge_inr: r2(airfare),
      fuel_charge_inr: r2(fuelCharge),
      aviation_security_fee_inr: r2(asf),
      user_development_fee_inr: r2(udf),
      statutory_tax_inr: r2(statutoryTax),
      gst_inr: r2(gst),
      seat_fee_inr: r2(seatFee),
      total_gross_fare_inr: fareCalc?.grossReferenceInr ?? 0,
      comparable_ticket_fare_inr: fareCalc?.actualTicketTotalInr ?? 0,
      comparable_per_pax_inr:
        fareCalc?.perPaxTicketInr ??
        (firstWatch ? Math.round((firstWatch.booked_amount / 100) * 100) / 100 : 0),
      deducted_total_inr: fareCalc?.deductedExtrasTotalInr ?? 0,
      deducted_per_pax_inr: fareCalc?.perPaxExtrasInr ?? 0,
      deducted_items: fareCalc?.breakdown?.deducted_items || [],
    },
    watches,
    snapshots: snapshotRows.map((s) => ({
      id: s.id,
      watch_id: s.watch_id,
      checked_amount: Number(s.checked_amount ?? 0),
      currency: s.currency || "INR",
      raw_fare_meta: s.raw_fare_meta || null,
      checked_at: s.checked_at instanceof Date ? s.checked_at.toISOString() : String(s.checked_at),
    })),
    transactions,
  };
}

function mapWatchRow(r) {
  return {
    id: r.id,
    tenant_id: r.tenant_id,
    booking_id: r.booking_id,
    booking_ref: r.booking_ref,
    service_type: r.service_type,
    supplier_code: r.supplier_code,
    pnr: r.pnr,
    passenger_last_name: r.passenger_last_name || r.passenger_name || "",
    flight_number: r.flight_number,
    origin: r.origin,
    destination: r.destination,
    depart_at: r.depart_at instanceof Date ? r.depart_at.toISOString() : String(r.depart_at),
    arrive_at: r.arrive_at instanceof Date ? r.arrive_at.toISOString() : r.arrive_at,
    cabin_class: r.cabin_class,
    corporate_code: r.corporate_code,
    is_corporate: Boolean(r.is_corporate),
    pax_count: Number(r.pax_count ?? 1),
    product_class: r.product_class,
    booked_fare_estimated: Boolean(r.booked_fare_estimated),
    booked_amount: Number(r.booked_amount ?? 0),
    actual_ticket_fare_inr:
      r.actual_ticket_fare_inr != null ? Number(r.actual_ticket_fare_inr) : null,
    deducted_extras_inr:
      r.deducted_extras_inr != null ? Number(r.deducted_extras_inr) : 0,
    net_paid_inr: r.net_paid_inr != null ? Number(r.net_paid_inr) : null,
    fare_breakdown: r.fare_breakdown_json ?? null,
    currency: r.currency || "INR",
    status: r.status,
    current_amount: r.current_amount != null ? Number(r.current_amount) : null,
    price_delta: r.price_delta != null ? Number(r.price_delta) : null,
    last_checked_at:
      r.last_checked_at instanceof Date ? r.last_checked_at.toISOString() : r.last_checked_at,
    next_check_at:
      r.next_check_at instanceof Date ? r.next_check_at.toISOString() : r.next_check_at,
    consecutive_failures: Number(r.consecutive_failures ?? 0),
    failure_code: r.failure_code,
    failure_reason: r.failure_reason,
    review_verdict: r.review_verdict ?? null,
    review_note: r.review_note ?? null,
    reviewed_at: r.reviewed_at instanceof Date ? r.reviewed_at.toISOString() : (r.reviewed_at ?? null),
    created_at:
      r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
  };
}

const jobRegistry = new Map();

function serializeJob(job) {
  return {
    id: job.id,
    job_type: job.job_type,
    trigger: job.trigger,
    status: job.status,
    items_total: job.items_total,
    items_succeeded: job.items_succeeded,
    items_failed: job.items_failed,
    route_date_searches: job.route_date_searches,
    buckets_total: job.buckets_total,
    buckets_completed: job.buckets_completed,
    current_step: job.current_step,
    current_watch_ids: job.current_watch_ids || [],
    current_route_label: job.current_route_label || null,
    cancel_requested: Boolean(job.cancel_requested),
    error_summary: job.error_summary,
    otp_challenge: job.otp_challenge || null,
    started_at: job.started_at,
    finished_at: job.finished_at,
  };
}

function recordJob(job) {
  jobRegistry.set(job.id, job);
  if (jobRegistry.size > 20) {
    const oldestKey = jobRegistry.keys().next().value;
    if (oldestKey) jobRegistry.delete(oldestKey);
  }
}

async function getSearchConnection() {
  return withDb(async (c) => {
    const r = await c.query(
      "SELECT * FROM vendor_connections WHERE account_role = 'search_pricing'"
    );
    return r.rows[0] || null;
  });
}

async function resolveLoginWithAutoOtp({ startResult, otpEmail, imapAppPassword, triggeredAtMs }) {
  if (startResult?.status !== "awaiting_otp") {
    return { ...startResult, autoOtpError: null };
  }
  const cleanAppPassword = String(imapAppPassword || "").replace(/\s+/g, "").trim();
  if (!otpEmail) {
    return {
      ...startResult,
      autoOtpError: "Gmail address for OTP is not configured on Suppliers.",
    };
  }
  if (!cleanAppPassword) {
    return {
      ...startResult,
      autoOtpError:
        "Gmail App Password is not saved on Suppliers yet. Save your 16-char App Password to enable Auto-OTP.",
    };
  }

  try {
    console.log(`[Auto-OTP] Polling ${otpEmail} for up to 60s for forwarded IndiGo OTP email...`);
    const otpMatch = await pollForIndigoOtp({
      email: otpEmail,
      appPassword: cleanAppPassword,
      sinceMs: triggeredAtMs || Date.now(),
      timeoutMs: 60_000,
      pollIntervalMs: 3000,
    });
    if (!otpMatch?.otp) {
      return {
        ...startResult,
        autoOtpError: `No forwarded IndiGo OTP email arrived in ${otpEmail} within 60s. Check your Gmail forwarding rule (donotreply@goindigo.in -> ${otpEmail}) or enter the OTP manually.`,
      };
    }

    console.log(`[Auto-OTP] Found OTP from "${otpMatch.subject || "IndiGo"}"; submitting automatically.`);
    const verified = await indigoConnector.verifyOtp({ otpCode: otpMatch.otp });
    return {
      status: verified.status || "connected",
      sessionData: verified.sessionData,
      autoOtpError: null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err || "IMAP auto-OTP failed");
    console.warn(`[Auto-OTP] Fallback to manual OTP: ${msg}`);
    return {
      ...startResult,
      autoOtpError: msg,
    };
  }
}

let inFlightAutoLoginPromise = null;
let lastAutoLoginCompletedAt = 0;

export async function runSingleFlightAutoLogin(
  conn,
  {
    staleThresholdMs = 30_000,
    fetchLatestConn = () => getSearchConnection(),
    loginRunner = _attemptAutoLoginForConnOnce,
  } = {}
) {
  if (inFlightAutoLoginPromise) {
    return inFlightAutoLoginPromise;
  }

  inFlightAutoLoginPromise = (async () => {
    const freshConn = (await fetchLatestConn().catch(() => null)) || conn;
    const recentlyConnected = Date.now() - lastAutoLoginCompletedAt < staleThresholdMs;
    if (
      freshConn?.status === "connected" &&
      freshConn?.encrypted_session_data &&
      (recentlyConnected || conn?.status !== "connected")
    ) {
      return {
        otpRequired: false,
        savedSessionJson: decryptSecret(freshConn.encrypted_session_data),
      };
    }

    const res = await loginRunner(freshConn);
    if (!res?.otpRequired && res?.savedSessionJson) {
      lastAutoLoginCompletedAt = Date.now();
    }
    return res;
  })().finally(() => {
    inFlightAutoLoginPromise = null;
  });

  return inFlightAutoLoginPromise;
}

async function _attemptAutoLoginForConnOnce(conn) {
  const password = conn.encrypted_password ? decryptSecret(conn.encrypted_password) : "";
  if (!password) {
    throw new PortalSessionExpiredError("IndiGo credentials expired. Update on Suppliers.");
  }
  const proxyUrl = conn.encrypted_proxy_url ? decryptSecret(conn.encrypted_proxy_url) : "";
  const imapAppPassword = conn.encrypted_imap_app_password
    ? decryptSecret(conn.encrypted_imap_app_password)
    : "";
  const loginTriggeredAt = Date.now();
  const startRes = await indigoConnector.startLogin({
    loginId: conn.login_id,
    password,
    otpEmail: conn.otp_email_id,
    proxyUrl,
    savedSessionJson: null,
  });
  const loginRes = await resolveLoginWithAutoOtp({
    startResult: startRes,
    otpEmail: conn.otp_email_id,
    imapAppPassword,
    triggeredAtMs: startRes.otpRequestedAt || loginTriggeredAt,
  });
  if (loginRes.status === "awaiting_otp") {
    const challengeMsg =
      loginRes.autoOtpError || `Enter OTP sent to ${conn.otp_email_id} to continue.`;
    await withDb((c) =>
      c.query(
        `
        UPDATE vendor_connections
        SET status = 'awaiting_otp',
            otp_challenge_id = $1,
            otp_challenge_expires_at = $2,
            last_error = $3,
            updated_at = NOW()
        WHERE account_role = 'search_pricing'
        `,
        [loginRes.challengeId || null, loginRes.expiresAt || null, challengeMsg]
      )
    );
    return {
      otpRequired: true,
      challenge: {
        account_role: "search_pricing",
        otp_email_id: conn.otp_email_id,
        login_id: conn.login_id,
        challenge_id: loginRes.challengeId ?? null,
        expires_at: loginRes.expiresAt ?? null,
        message: challengeMsg,
      },
    };
  }
  const encSess = encryptSecret(loginRes.sessionData);
  await withDb((c) =>
    c.query(
      `
      UPDATE vendor_connections
      SET status = 'connected',
          encrypted_session_data = $1,
          otp_challenge_id = NULL,
          otp_challenge_expires_at = NULL,
          last_verified_at = NOW(),
          last_error = NULL,
          updated_at = NOW()
      WHERE account_role = 'search_pricing'
      `,
      [encSess]
    )
  );
  conn.status = "connected";
  conn.encrypted_session_data = encSess;
  return { otpRequired: false, savedSessionJson: loginRes.sessionData };
}

async function attemptAutoLoginForConn(conn) {
  return runSingleFlightAutoLogin(conn);
}

async function fetchFlightsWithAutoRelogin({
  conn,
  origin,
  destination,
  travelDate,
  corporateCode = null,
  priority = 0,
}) {
  const proxyUrl = conn.encrypted_proxy_url ? decryptSecret(conn.encrypted_proxy_url) : "";
  let savedSessionJson = conn.encrypted_session_data
    ? decryptSecret(conn.encrypted_session_data)
    : null;

  if (conn.status !== "connected") {
    const auth = await attemptAutoLoginForConn(conn);
    if (auth.otpRequired) return { otpRequired: true, challenge: auth.challenge, flights: [] };
    savedSessionJson = auth.savedSessionJson;
  }

  try {
    const flights = await indigoConnector.searchFlightsDetailed({
      origin,
      destination,
      travelDate,
      corporateCode,
      passengerCount: 1,
      useUiClickSearch: false,
      priority,
      proxyUrl,
      savedSessionJson,
    });
    return { otpRequired: false, flights };
  } catch (err) {
    if (err instanceof PortalSessionExpiredError) {
      const auth = await attemptAutoLoginForConn(conn);
      if (auth.otpRequired) {
        return {
          otpRequired: true,
          challenge: {
            ...auth.challenge,
            message:
              auth.challenge?.message ||
              `Session expired for ${conn.login_id}. Enter OTP sent to ${conn.otp_email_id}.`,
          },
          flights: [],
        };
      }
      const flights = await indigoConnector.searchFlightsDetailed({
        origin,
        destination,
        travelDate,
        corporateCode,
        passengerCount: 1,
        useUiClickSearch: false,
        priority,
        proxyUrl,
        savedSessionJson: auth.savedSessionJson,
      });
      return { otpRequired: false, flights };
    }
    throw err;
  }
}

async function saveMatchedWatchResult(watch, matched) {
  const snapId = crypto.randomUUID().slice(0, 12);
  return withDb(async (c) => {
    await c.query(
      `
      INSERT INTO price_watch_snapshots (id, watch_id, checked_amount, currency, raw_fare_meta)
      VALUES ($1, $2, $3, $4, $5::jsonb)
      `,
      [
        snapId,
        watch.id,
        matched.checkedAmountMinor,
        watch.currency || "INR",
        JSON.stringify(matched.fareMeta),
      ]
    );
    const resUp = await c.query(
      `
      UPDATE price_watches
      SET current_amount = $2,
          price_delta = $3,
          status = CASE WHEN status = 'paused' THEN 'paused' ELSE $4 END,
          last_checked_at = NOW(),
          consecutive_failures = 0,
          failure_code = NULL,
          failure_reason = NULL,
          updated_at = NOW()
      WHERE id = $1
      RETURNING *
      `,
      [watch.id, matched.checkedAmountMinor, matched.priceDeltaMinor, matched.nextStatus]
    );
    return mapWatchRow(resUp.rows[0]);
  });
}

async function saveFailedWatchResult(watch, msg) {
  const nextFailCount = Number(watch.consecutive_failures ?? 0) + 1;
  const failStatus = nextFailCount >= 3 ? "failing" : watch.status;
  return withDb(async (c) => {
    const r = await c.query(
      `
      UPDATE price_watches
      SET consecutive_failures = $2,
          failure_code = 'SUPPLIER_ERROR',
          failure_reason = $3,
          status = $4,
          last_checked_at = NOW(),
          updated_at = NOW()
      WHERE id = $1
      RETURNING *
      `,
      [watch.id, nextFailCount, msg, failStatus]
    );
    return mapWatchRow(r.rows[0]);
  });
}

async function syncWatchScheduleFromPortal(conn, watch, priority = 0) {
  const proxyUrl = conn.encrypted_proxy_url ? decryptSecret(conn.encrypted_proxy_url) : "";
  const savedSessionJson = conn.encrypted_session_data
    ? decryptSecret(conn.encrypted_session_data)
    : null;
  const emailRow = await withDb(async (c) => {
    const r = await c.query(
      "SELECT email FROM transaction_report_rows WHERE pnr = $1 ORDER BY imported_at DESC LIMIT 1",
      [watch.pnr]
    );
    return r.rows[0]?.email || "";
  });

  const synced = await indigoConnector.syncBookingFromPortal({
    pnr: watch.pnr,
    lastName: watch.passenger_last_name || watch.passenger_name || "",
    email: emailRow || conn.otp_email_id || "",
    proxyUrl,
    savedSessionJson,
    priority,
  });

  if (synced.isCancelled) {
    const updatedCancelled = await withDb(async (c) => {
      const r = await c.query(
        `
        UPDATE price_watches
        SET status = 'cancelled',
            failure_code = NULL,
            failure_reason = 'Cancelled on IndiGo Access portal.',
            updated_at = NOW()
        WHERE id = $1
        RETURNING *
        `,
        [watch.id]
      );
      return r.rows[0];
    });
    return { watchRow: updatedCancelled, cancelled: true };
  }

  const idxMatch = String(watch.id).match(/_(\d+)$/);
  const jIdx = idxMatch ? Number(idxMatch[1]) : 0;
  const journey =
    synced.journeys.find(
      (j) =>
        j.origin === String(watch.origin).toUpperCase() &&
        j.destination === String(watch.destination).toUpperCase()
    ) ||
    synced.journeys[jIdx] ||
    synced.journeys[0];

  if (!journey) {
    throw new Error(`IndiGo returned no active itinerary legs for PNR ${watch.pnr}.`);
  }

  const shouldFillBooked =
    Number(watch.booked_amount ?? 0) <= 0 && synced.totalFareInr != null && synced.journeys.length === 1;
  const newBookedMinor = shouldFillBooked ? Math.round(synced.totalFareInr * 100) : Number(watch.booked_amount ?? 0);
  const newActualInr = shouldFillBooked ? synced.totalFareInr : watch.actual_ticket_fare_inr;
  const passengerPatch =
    Array.isArray(synced.passengers) && synced.passengers.length > 0
      ? JSON.stringify({ synced_passengers: synced.passengers })
      : null;

  const updatedRow = await withDb(async (c) => {
    const r = await c.query(
      `
      UPDATE price_watches
      SET flight_number = $2,
          origin = $3,
          destination = $4,
          depart_at = $5,
          booked_amount = $6,
          actual_ticket_fare_inr = $7,
          fare_breakdown_json = CASE
            WHEN $8::jsonb IS NOT NULL THEN COALESCE(fare_breakdown_json, '{}'::jsonb) || $8::jsonb
            ELSE fare_breakdown_json
          END,
          status = CASE WHEN status = 'changed' THEN 'active' ELSE status END,
          failure_code = NULL,
          failure_reason = NULL,
          updated_at = NOW()
      WHERE id = $1
      RETURNING *
      `,
      [
        watch.id,
        journey.flightNumber || watch.flight_number,
        journey.origin,
        journey.destination,
        journey.departAt,
        newBookedMinor,
        newActualInr,
        passengerPatch,
      ]
    );
    return r.rows[0];
  });
  return { watchRow: updatedRow, cancelled: false };
}

async function evaluateAndSaveWatchWithScheduleSync({ conn, flights, watch, priority = 0 }) {
  try {
    const matched = matchWatchFare(flights, watch);
    const saved = await saveMatchedWatchResult(watch, matched);
    return { watch: saved, matched, otpRequired: false };
  } catch (matchErr) {
    const msg = matchErr instanceof Error ? matchErr.message : String(matchErr);
    const isScheduleMiss =
      msg.includes("Could not find IndiGo flight") ||
      msg.includes("No IndiGo flights returned");
    if (!isScheduleMiss || conn.status !== "connected") {
      throw matchErr;
    }

    let syncRes;
    try {
      syncRes = await syncWatchScheduleFromPortal(conn, watch, priority);
    } catch {
      throw matchErr;
    }

    if (syncRes.cancelled) {
      return {
        watch: mapWatchRow(syncRes.watchRow),
        matched: { fareMeta: { synced_status: "cancelled" } },
        otpRequired: false,
      };
    }

    const syncedWatch = syncRes.watchRow;
    const sameRouteAndDate =
      syncedWatch.origin === watch.origin &&
      syncedWatch.destination === watch.destination &&
      formatIstDateOnly(syncedWatch.depart_at) === formatIstDateOnly(watch.depart_at);

    let searchFlights = flights;
    if (!sameRouteAndDate) {
      const outcome = await fetchFlightsWithAutoRelogin({
        conn,
        origin: syncedWatch.origin,
        destination: syncedWatch.destination,
        travelDate: formatIstDateOnly(syncedWatch.depart_at),
        corporateCode: null,
        priority,
      });
      if (outcome.otpRequired) {
        return { otpRequired: true, challenge: outcome.challenge };
      }
      searchFlights = outcome.flights;
    }

    const matchedAfterSync = matchWatchFare(searchFlights, syncedWatch);
    const saved = await saveMatchedWatchResult(syncedWatch, matchedAfterSync);
    return { watch: saved, matched: matchedAfterSync, otpRequired: false };
  }
}

function buildRouteDateBuckets(watches) {
  const buckets = new Map();
  for (const w of watches) {
    const travelDate = formatIstDateOnly(w.depart_at);
    const key = `${String(w.origin).toUpperCase()}|${String(w.destination).toUpperCase()}|${travelDate}`;
    if (!buckets.has(key)) {
      buckets.set(key, {
        key,
        origin: String(w.origin).toUpperCase(),
        destination: String(w.destination).toUpperCase(),
        travelDate,
        watches: [],
      });
    }
    buckets.get(key).watches.push(w);
  }
  return Array.from(buckets.values());
}

async function executeDeduplicatedJob(job, initialConn) {
  let deferredByBreaker = 0;
  const remainingBuckets = job._buckets.filter((b) => !job._completedBucketKeys.has(b.key));
  const desiredConcurrency = Math.min(4, Math.max(1, Number(job.concurrency || 3)));
  indigoGuard.rateLimiter.setDesiredConcurrency(desiredConcurrency);

  const workerCount = Math.min(desiredConcurrency, Math.max(1, remainingBuckets.length));
  const activeWatchIds = new Set();
  const activeRoutes = new Map();
  let cursor = 0;
  const halt = { stop: false, otpChallenge: null };

  const syncProgressLabels = () => {
    job.current_watch_ids = Array.from(activeWatchIds);
    const routes = Array.from(activeRoutes.values());
    job.current_route_label = routes.length > 0 ? routes.slice(0, 4).join(" · ") : null;
    if (routes.length > 0) {
      job.current_step = `Checking ${routes.length} route+date(s) (${job.buckets_completed}/${job.buckets_total} done)…`;
    }
  };

  async function processSingleBucket(bucket) {
    const conn = (await getSearchConnection()) || initialConn;
    const routeLabel = `${bucket.origin}→${bucket.destination} (${bucket.travelDate})`;
    activeRoutes.set(bucket.key, routeLabel);
    for (const w of bucket.watches) activeWatchIds.add(w.id);
    syncProgressLabels();

    try {
      const outcome = await fetchFlightsWithAutoRelogin({
        conn,
        origin: bucket.origin,
        destination: bucket.destination,
        travelDate: bucket.travelDate,
        corporateCode: null,
        priority: 1,
      });
      if (outcome.otpRequired) {
        halt.stop = true;
        halt.otpChallenge = outcome.challenge;
        job.status = "awaiting_otp";
        job.otp_challenge = outcome.challenge;
        job.error_summary = outcome.challenge?.message || null;
        job.current_step = `Paused for OTP on ${bucket.origin}→${bucket.destination}.`;
        return;
      }
      job.route_date_searches += 1;

      for (const w of bucket.watches) {
        if (job.cancel_requested || halt.stop) break;
        try {
          const evalRes = await evaluateAndSaveWatchWithScheduleSync({
            conn,
            flights: outcome.flights,
            watch: w,
            priority: 1,
          });
          if (evalRes.otpRequired) {
            halt.stop = true;
            halt.otpChallenge = evalRes.challenge;
            job.status = "awaiting_otp";
            job.otp_challenge = evalRes.challenge;
            job.error_summary = evalRes.challenge?.message || null;
            job.current_step = `Paused for OTP on ${w.pnr}.`;
            return;
          }
          job.items_succeeded += 1;
        } catch (watchErr) {
          const wMsg = watchErr instanceof Error ? watchErr.message : "Fare match failed.";
          await saveFailedWatchResult(w, wMsg);
          job.items_failed += 1;
          job.error_summary = wMsg;
        }
      }
      job._completedBucketKeys.add(bucket.key);
      job.buckets_completed += 1;
    } catch (bucketErr) {
      if (bucketErr instanceof CircuitOpenError) {
        halt.stop = true;
        deferredByBreaker += bucket.watches.length;
        job.error_summary = bucketErr.message;
        job.current_step = `Paused by cooldown: ${bucketErr.message}`;
        return;
      }
      const bMsg = bucketErr instanceof Error ? bucketErr.message : "Route check failed.";
      for (const w of bucket.watches) {
        await saveFailedWatchResult(w, bMsg);
        job.items_failed += 1;
      }
      job.error_summary = bMsg;
      job._completedBucketKeys.add(bucket.key);
      job.buckets_completed += 1;
    } finally {
      activeRoutes.delete(bucket.key);
      for (const w of bucket.watches) activeWatchIds.delete(w.id);
      syncProgressLabels();
    }
  }

  // Single-flight pre-check before fanning out parallel workers: prevents 3 workers
  // from launching competing logins/OTPs or hitting uiClickLock simultaneously on cold start.
  if (remainingBuckets.length > 0 && !job.cancel_requested && !halt.stop) {
    const preConn = (await getSearchConnection()) || initialConn;
    if (preConn && preConn.status !== "connected") {
      job.current_step = preConn.encrypted_imap_app_password
        ? "Signing in to IndiGo & capturing Gmail Auto-OTP…"
        : "Signing in to IndiGo (OTP required)…";
      try {
        const preAuth = await attemptAutoLoginForConn(preConn);
        if (preAuth.otpRequired) {
          halt.stop = true;
          halt.otpChallenge = preAuth.challenge;
          job.status = "awaiting_otp";
          job.otp_challenge = preAuth.challenge;
          job.error_summary = preAuth.challenge?.message || null;
          job.current_step = preAuth.challenge?.message || "Paused waiting for OTP.";
        }
      } catch (preErr) {
        if (preErr instanceof CircuitOpenError) {
          halt.stop = true;
          deferredByBreaker = remainingBuckets.reduce((sum, b) => sum + b.watches.length, 0);
          job.error_summary = preErr.message;
          job.current_step = `Paused by cooldown: ${preErr.message}`;
        } else {
          halt.stop = true;
          const pMsg = preErr instanceof Error ? preErr.message : "IndiGo login failed.";
          job.error_summary = pMsg;
          job.current_step = pMsg;
        }
      }
    }

    // If search template is cold, run only the first bucket sequentially so 1 worker
    // warms up the IndiGo API template before parallel fetchInPage workers fan out.
    if (!halt.stop && !job.cancel_requested && !loadSearchTemplate("access.goindigo.in")) {
      const firstBucket = remainingBuckets[0];
      cursor = 1;
      if (firstBucket) {
        await processSingleBucket(firstBucket);
      }
    }
  }

  async function runBucketWorker() {
    while (!job.cancel_requested && !halt.stop) {
      const idx = cursor;
      cursor += 1;
      const bucket = remainingBuckets[idx];
      if (!bucket) break;
      await processSingleBucket(bucket);
    }
  }

  try {
    if (remainingBuckets.length > 0 && !job.cancel_requested) {
      await Promise.all(Array.from({ length: workerCount }, () => runBucketWorker()));
    }

    if (halt.otpChallenge) {
      job.current_watch_ids = [];
      return { deferredByBreaker };
    }

    if (job.cancel_requested) {
      job.status = "cancelled";
      job.current_step = `Stopped at ${job.buckets_completed}/${job.buckets_total} route+dates.`;
    } else if (deferredByBreaker > 0) {
      job.status = "interrupted";
    } else if (job.items_failed > 0) {
      job.status = "completed_with_errors";
    } else {
      job.status = "completed";
    }
    job.current_step = null;
    job.current_watch_ids = [];
    job.current_route_label = null;
    job.finished_at = new Date().toISOString();
    return { deferredByBreaker };
  } catch (fatalErr) {
    job.status = "completed_with_errors";
    job.current_watch_ids = [];
    job.current_route_label = null;
    job.error_summary = fatalErr instanceof Error ? fatalErr.message : "Price check failed.";
    job.finished_at = new Date().toISOString();
    return { deferredByBreaker };
  }
}

let schemaReady = false;
let schemaPromise = null;

function isTransientDbError(err) {
  const code = String(err?.code || "").toUpperCase();
  const msg = String(err?.message || err || "").toLowerCase();
  return (
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "EPIPE" ||
    code === "ECONNREFUSED" ||
    msg.includes("econnreset") ||
    msg.includes("connection terminated") ||
    msg.includes("connection timeout") ||
    msg.includes("timeout exceeded") ||
    msg.includes("trying to connect") ||
    msg.includes("connection error") ||
    msg.includes("terminating connection")
  );
}

async function withDb(fn) {
  const pool = getPool();
  for (let attempt = 0; attempt < 2; attempt++) {
    let client = null;
    let connBroken = false;
    const onClientError = (err) => {
      connBroken = true;
      console.warn("[Neon Client Error]", err?.message || err);
    };
    try {
      client = await pool.connect();
      client.on("error", onClientError);
      if (!schemaReady) {
        if (!schemaPromise) {
          schemaPromise = ensureSchema(client)
            .then(() => {
              schemaReady = true;
            })
            .catch((err) => {
              schemaPromise = null;
              throw err;
            });
        }
        await schemaPromise;
      }
      return await fn(client);
    } catch (err) {
      if (isTransientDbError(err)) {
        connBroken = true;
        if (attempt === 0) continue;
      }
      throw err;
    } finally {
      if (client) {
        client.off("error", onClientError);
        try {
          client.release(connBroken);
        } catch {}
      }
    }
  }
}

export async function handleApiRequest(req, res) {
  const method = (req.method || "GET").toUpperCase();
  const urlObj = new URL(req.url || "/", "http://localhost");
  const pathname = urlObj.pathname;

  try {
    if (method === "GET" && pathname === "/api/v1/health") {
      await withDb((c) => c.query("SELECT 1"));
      return sendJson(res, 200, { status: "ok", database: "neon_postgres" });
    }

    if (method === "GET" && pathname === "/api/v1/alerts") {
      const alerts = await withDb(async (c) => {
        const resAlerts = await c.query(`
          SELECT *
          FROM price_watches
          WHERE status = 'price_dropped'
            AND depart_at > NOW() + INTERVAL '48 hours'
            AND current_amount IS NOT NULL
            AND price_delta > 0
          ORDER BY last_checked_at DESC NULLS LAST
          LIMIT 30
        `);
        return resAlerts.rows.map((r) => {
          const oldInr = Math.round(Number(r.booked_amount ?? 0) / 100);
          const newInr = Math.round(Number(r.current_amount ?? 0) / 100);
          const diffInr = Math.max(0, oldInr - newInr);
          const checkedIso =
            r.last_checked_at instanceof Date
              ? r.last_checked_at.toISOString()
              : String(r.last_checked_at || r.updated_at || new Date().toISOString());
          return {
            id: `alert-${r.id}`,
            pnr: r.pnr,
            passenger_last_name: r.passenger_last_name || r.passenger_name || "",
            travel_date: formatIstDateOnly(r.depart_at),
            route: `${r.origin}-${r.destination}`,
            flight_number: r.flight_number,
            vendor_code: "indigo",
            is_corporate: Boolean(r.is_corporate),
            corporate_code: r.corporate_code,
            old_fare: oldInr,
            new_fare: newInr,
            price_difference: diffInr,
            net_savings: diffInr,
            channel: "web",
            checked_at: checkedIso,
            sent_at: checkedIso,
          };
        });
      });
      return sendJson(res, 200, alerts);
    }

    if (method === "GET" && pathname === "/api/v1/jobs") {
      const list = Array.from(jobRegistry.values()).reverse().map(serializeJob);
      return sendJson(res, 200, list);
    }

    const jobCancelMatch = pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/cancel$/);
    if (method === "POST" && jobCancelMatch) {
      const job = jobRegistry.get(decodeURIComponent(jobCancelMatch[1]));
      if (!job) return sendJson(res, 404, { detail: "Job not found." });
      job.cancel_requested = true;
      return sendJson(res, 200, serializeJob(job));
    }

    const jobGetMatch = pathname.match(/^\/api\/v1\/jobs\/([^/]+)$/);
    if (method === "GET" && jobGetMatch) {
      const job = jobRegistry.get(decodeURIComponent(jobGetMatch[1]));
      if (!job) return sendJson(res, 404, { detail: "Job not found." });
      return sendJson(res, 200, serializeJob(job));
    }

    if (method === "POST" && pathname === "/api/v1/price-watch/run-async") {
      const body = await readJsonBody(req);
      const conn = await getSearchConnection();
      if (!conn) {
        return sendJson(res, 409, {
          detail: "Connect your IndiGo Search Account on Suppliers before running live checks.",
        });
      }

      const requestedConcurrency = Math.min(4, Math.max(1, Number(body.concurrency || 3)));

      if (body.resume_job_id && jobRegistry.has(String(body.resume_job_id))) {
        const existingJob = jobRegistry.get(String(body.resume_job_id));
        if (existingJob.status === "running") {
          return sendJson(res, 200, serializeJob(existingJob));
        }
        existingJob.concurrency = requestedConcurrency;
        existingJob.status = "running";
        existingJob.otp_challenge = null;
        existingJob.error_summary = null;
        existingJob.cancel_requested = false;
        existingJob.finished_at = null;
        void executeDeduplicatedJob(existingJob, conn);
        return sendJson(res, 200, serializeJob(existingJob));
      }

      for (const active of jobRegistry.values()) {
        if (active.job_type === "price_watch" && active.status === "running") {
          return sendJson(res, 200, serializeJob(active));
        }
      }

      const enforceDue = Boolean(body.enforce_due);
      const eligible = await withDb(async (c) => {
        await c.query("DELETE FROM price_watches WHERE depart_at <= NOW() + INTERVAL '48 hours'");
        const dueClause = enforceDue
          ? "AND (last_checked_at IS NULL OR last_checked_at <= NOW() - INTERVAL '4 hours')"
          : "";
        const r = await c.query(`
          SELECT *
          FROM price_watches
          WHERE service_type = 'flight'
            AND status IN ('active', 'price_dropped', 'failing')
            AND depart_at > NOW() + INTERVAL '48 hours'
            ${dueClause}
          ORDER BY depart_at ASC
        `);
        return r.rows;
      });

      const buckets = buildRouteDateBuckets(eligible);
      const job = {
        id: crypto.randomUUID().slice(0, 12),
        job_type: "price_watch",
        trigger: "manual_web",
        concurrency: requestedConcurrency,
        status: buckets.length === 0 ? "completed" : "running",
        items_total: eligible.length,
        items_succeeded: 0,
        items_failed: 0,
        route_date_searches: 0,
        buckets_total: buckets.length,
        buckets_completed: 0,
        current_step: buckets.length === 0 ? null : `Queued ${buckets.length} route+date search(es)…`,
        cancel_requested: false,
        error_summary: null,
        otp_challenge: null,
        started_at: new Date().toISOString(),
        finished_at: buckets.length === 0 ? new Date().toISOString() : null,
        _buckets: buckets,
        _completedBucketKeys: new Set(),
      };
      recordJob(job);
      if (buckets.length > 0) {
        void executeDeduplicatedJob(job, conn);
      }
      return sendJson(res, 200, serializeJob(job));
    }

    if (method === "POST" && pathname === "/api/v1/price-watches/scheduler/tick") {
      const conn = await getSearchConnection();
      if (!conn) {
        return sendJson(res, 409, {
          detail: "Connect your IndiGo Search Account on Suppliers before running live checks.",
        });
      }
      const enforceDue = urlObj.searchParams.get("enforce_due") === "true";
      const eligible = await withDb(async (c) => {
        await c.query("DELETE FROM price_watches WHERE depart_at <= NOW() + INTERVAL '48 hours'");
        const dueClause = enforceDue
          ? "AND (last_checked_at IS NULL OR last_checked_at <= NOW() - INTERVAL '4 hours')"
          : "";
        const r = await c.query(`
          SELECT *
          FROM price_watches
          WHERE service_type = 'flight'
            AND status IN ('active', 'price_dropped', 'failing')
            AND depart_at > NOW() + INTERVAL '48 hours'
            ${dueClause}
          ORDER BY depart_at ASC
        `);
        return r.rows;
      });
      const buckets = buildRouteDateBuckets(eligible);
      const job = {
        id: crypto.randomUUID().slice(0, 12),
        job_type: "scheduler_tick",
        trigger: "scheduler_tick",
        status: buckets.length === 0 ? "completed" : "running",
        items_total: eligible.length,
        items_succeeded: 0,
        items_failed: 0,
        route_date_searches: 0,
        buckets_total: buckets.length,
        buckets_completed: 0,
        current_step: null,
        cancel_requested: false,
        error_summary: null,
        otp_challenge: null,
        started_at: new Date().toISOString(),
        finished_at: buckets.length === 0 ? new Date().toISOString() : null,
        _buckets: buckets,
        _completedBucketKeys: new Set(),
      };
      recordJob(job);
      const { deferredByBreaker } =
        buckets.length > 0 ? await executeDeduplicatedJob(job, conn) : { deferredByBreaker: 0 };
      if (job.status === "awaiting_otp" && job.otp_challenge) {
        return sendJson(res, 409, {
          otp_required: true,
          ...job.otp_challenge,
          detail: job.otp_challenge.message,
        });
      }
      return sendJson(res, 200, {
        job_id: job.id,
        due_watches: eligible.length,
        deduplicated_lookups: job.route_date_searches,
        checked: job.items_succeeded + job.items_failed,
        succeeded: job.items_succeeded,
        failed: job.items_failed,
        deferred_by_breaker: deferredByBreaker,
      });
    }

    if (method === "GET" && pathname === "/api/v1/connectors") {
      const list = await withDb(async (c) => {
        const resConn = await c.query(
          "SELECT * FROM vendor_connections WHERE account_role = 'search_pricing' ORDER BY updated_at DESC"
        );
        return resConn.rows.map(mapConnectorRow);
      });
      return sendJson(res, 200, list);
    }

    if (method === "GET" && pathname === "/api/v1/connectors/indigo/guard-status") {
      return sendJson(res, 200, {
        session_partition: "persist:search_pricing",
        home_url: "https://access.goindigo.in/",
        manage_booking_url: "https://www.goindigo.in/edit-booking.html",
        whitelisted_origins: [],
        otp_timeout_seconds: 180,
        status: indigoGuard.circuitBreaker.state === "open" ? "rate_limited" : "idle",
        status_message: indigoGuard.circuitBreaker.lastReason,
        rate_limiter: {
          ...indigoGuard.rateLimiter.snapshot(),
          cooldown_remaining_ms: indigoGuard.circuitBreaker.remainingMs(),
        },
        circuit_breaker: indigoGuard.circuitBreaker.snapshot(),
        recent_captured_count: indigoGuard.liveRuntimeHeaders.size,
        recent_events: [],
      });
    }

    if (method === "POST" && pathname === "/api/v1/connectors/indigo/reset-cooldown") {
      indigoGuard.circuitBreaker.resetManual();
      return sendJson(res, 200, {
        status: "idle",
        circuit_breaker: indigoGuard.circuitBreaker.snapshot(),
      });
    }

    if (method === "POST" && pathname === "/api/v1/connectors/indigo/connect") {
      const body = await readJsonBody(req);
      const loginId = String(body.login_id || "").trim();
      const password = String(body.password || "");
      const otpEmail = String(body.otp_email_id || "").trim().toLowerCase();
      const proxyUrl = String(body.proxy_url || "").trim();
      const imapAppPasswordInput = String(body.imap_app_password || "")
        .replace(/\s+/g, "")
        .trim();
      if (!loginId || !password || !otpEmail) {
        return sendJson(res, 400, { detail: "Login ID, Password, and Gmail Address are required." });
      }

      const existing = await withDb(async (c) => {
        const resEx = await c.query(
          "SELECT * FROM vendor_connections WHERE account_role = 'search_pricing'"
        );
        return resEx.rows[0] || null;
      });
      const prevSession =
        existing?.status === "connected" && existing?.encrypted_session_data
          ? decryptSecret(existing.encrypted_session_data)
          : null;
      const effectiveImapPass =
        imapAppPasswordInput ||
        (existing?.encrypted_imap_app_password
          ? decryptSecret(existing.encrypted_imap_app_password)
          : "");
      const connId = existing?.id || crypto.randomUUID().slice(0, 12);

      const encPass = encryptSecret(password);
      const encProxy = proxyUrl ? encryptSecret(proxyUrl) : null;
      const encImapPass = imapAppPasswordInput ? encryptSecret(imapAppPasswordInput) : null;

      await withDb((c) =>
        c.query(
          `
          INSERT INTO vendor_connections (
            id, tenant_id, vendor_code, account_role, login_id,
            encrypted_password, otp_email_id, encrypted_proxy_url,
            encrypted_imap_app_password, status, last_error
          ) VALUES ($1, 'default_agency', 'indigo', 'search_pricing', $2, $3, $4, $5, $6, 'awaiting_otp', NULL)
          ON CONFLICT (account_role) DO UPDATE SET
            login_id = EXCLUDED.login_id,
            encrypted_password = EXCLUDED.encrypted_password,
            otp_email_id = EXCLUDED.otp_email_id,
            encrypted_proxy_url = COALESCE(EXCLUDED.encrypted_proxy_url, vendor_connections.encrypted_proxy_url),
            encrypted_imap_app_password = COALESCE(EXCLUDED.encrypted_imap_app_password, vendor_connections.encrypted_imap_app_password),
            last_error = NULL,
            updated_at = NOW()
          `,
          [connId, loginId, encPass, otpEmail, encProxy, encImapPass]
        )
      );

      try {
        const loginTriggeredAt = Date.now();
        const startRes = await indigoConnector.startLogin({
          loginId,
          password,
          otpEmail,
          proxyUrl,
          savedSessionJson: prevSession,
        });
        const result = await resolveLoginWithAutoOtp({
          startResult: startRes,
          otpEmail,
          imapAppPassword: effectiveImapPass,
          triggeredAtMs: startRes.otpRequestedAt || loginTriggeredAt,
        });

        const updated = await withDb(async (c) => {
          if (result.status === "connected") {
            const encSess = encryptSecret(result.sessionData);
            const r = await c.query(
              `
              UPDATE vendor_connections
              SET status = 'connected',
                  encrypted_session_data = $1,
                  otp_challenge_id = NULL,
                  otp_challenge_expires_at = NULL,
                  last_verified_at = NOW(),
                  last_error = NULL,
                  updated_at = NOW()
              WHERE account_role = 'search_pricing'
              RETURNING *
              `,
              [encSess]
            );
            return mapConnectorRow(r.rows[0]);
          }
          const r = await c.query(
            `
            UPDATE vendor_connections
            SET status = 'awaiting_otp',
                otp_challenge_id = $1,
                otp_challenge_expires_at = $2,
                last_error = $3,
                updated_at = NOW()
            WHERE account_role = 'search_pricing'
            RETURNING *
            `,
            [result.challengeId || null, result.expiresAt || null, result.autoOtpError || null]
          );
          return mapConnectorRow(r.rows[0]);
        });
        return sendJson(res, 200, updated);
      } catch (err) {
        if (err instanceof CircuitOpenError) {
          return sendJson(res, 429, { detail: err.message });
        }
        const msg = err instanceof Error ? err.message : "IndiGo login failed.";
        await withDb((c) =>
          c.query(
            "UPDATE vendor_connections SET status = 'error', last_error = $1, updated_at = NOW() WHERE account_role = 'search_pricing'",
            [msg]
          )
        );
        return sendJson(res, 400, { detail: msg });
      }
    }

    if (method === "POST" && pathname === "/api/v1/connectors/indigo/verify-otp") {
      const body = await readJsonBody(req);
      const otpCode = String(body.otp_code || "").trim();
      if (!otpCode) {
        return sendJson(res, 400, { detail: "OTP code is required." });
      }
      try {
        const verified = await indigoConnector.verifyOtp({ otpCode });
        const encSess = encryptSecret(verified.sessionData);
        const updated = await withDb(async (c) => {
          const r = await c.query(
            `
            UPDATE vendor_connections
            SET status = 'connected',
                encrypted_session_data = $1,
                otp_challenge_id = NULL,
                otp_challenge_expires_at = NULL,
                last_verified_at = NOW(),
                last_error = NULL,
                updated_at = NOW()
            WHERE account_role = 'search_pricing'
            RETURNING *
            `,
            [encSess]
          );
          return mapConnectorRow(r.rows[0]);
        });
        return sendJson(res, 200, updated);
      } catch (err) {
        if (err instanceof CircuitOpenError) {
          return sendJson(res, 429, { detail: err.message });
        }
        const msg = err instanceof Error ? err.message : "OTP verification failed.";
        return sendJson(res, 400, { detail: msg });
      }
    }

    if (method === "POST" && pathname === "/api/v1/connectors/indigo/retrigger-otp") {
      try {
        const conn = await getSearchConnection();
        const triggeredAt = Date.now();
        const retried = await indigoConnector.retriggerOtp();
        const imapAppPassword = conn?.encrypted_imap_app_password
          ? decryptSecret(conn.encrypted_imap_app_password)
          : "";
        const resolved = await resolveLoginWithAutoOtp({
          startResult: retried,
          otpEmail: conn?.otp_email_id || "",
          imapAppPassword,
          triggeredAtMs: triggeredAt,
        });

        const updated = await withDb(async (c) => {
          if (resolved.status === "connected" && resolved.sessionData) {
            const encSess = encryptSecret(resolved.sessionData);
            const r = await c.query(
              `
              UPDATE vendor_connections
              SET status = 'connected',
                  encrypted_session_data = $1,
                  otp_challenge_id = NULL,
                  otp_challenge_expires_at = NULL,
                  last_verified_at = NOW(),
                  last_error = NULL,
                  updated_at = NOW()
              WHERE account_role = 'search_pricing'
              RETURNING *
              `,
              [encSess]
            );
            lastAutoLoginCompletedAt = Date.now();
            return mapConnectorRow(r.rows[0]);
          }
          const r = await c.query(
            `
            UPDATE vendor_connections
            SET status = 'awaiting_otp',
                otp_challenge_id = $1,
                otp_challenge_expires_at = $2,
                last_error = $3,
                updated_at = NOW()
            WHERE account_role = 'search_pricing'
            RETURNING *
            `,
            [
              resolved.challengeId || null,
              resolved.expiresAt || null,
              resolved.autoOtpError || null,
            ]
          );
          return mapConnectorRow(r.rows[0]);
        });
        return sendJson(res, 200, updated);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Could not resend OTP.";
        return sendJson(res, 400, { detail: msg });
      }
    }

    if (method === "POST" && pathname === "/api/v1/search/flights") {
      const body = await readJsonBody(req);
      const conn = await getSearchConnection();
      if (!conn) {
        return sendJson(res, 409, {
          detail: "Connect your IndiGo Search Account in Suppliers before searching fares.",
        });
      }

      try {
        const proxyUrl = conn.encrypted_proxy_url ? decryptSecret(conn.encrypted_proxy_url) : "";
        let savedSessionJson = conn.encrypted_session_data
          ? decryptSecret(conn.encrypted_session_data)
          : null;

        if (conn.status !== "connected") {
          const auth = await attemptAutoLoginForConn(conn);
          if (auth.otpRequired) {
            return sendJson(res, 409, {
              otp_required: true,
              ...auth.challenge,
              detail: auth.challenge.message,
            });
          }
          savedSessionJson = auth.savedSessionJson;
        }

        let results;
        try {
          results = await indigoConnector.searchFlights({
            origin: body.origin,
            destination: body.destination,
            travelDate: body.travel_date,
            cabin: body.cabin || "Economy",
            corporateCode: body.corporate_code || null,
            passengerCount: 1,
            proxyUrl,
            savedSessionJson,
          });
        } catch (searchErr) {
          if (searchErr instanceof PortalSessionExpiredError) {
            const auth = await attemptAutoLoginForConn(conn);
            if (auth.otpRequired) {
              return sendJson(res, 409, {
                otp_required: true,
                ...auth.challenge,
                detail: auth.challenge.message,
              });
            }
            results = await indigoConnector.searchFlights({
              origin: body.origin,
              destination: body.destination,
              travelDate: body.travel_date,
              cabin: body.cabin || "Economy",
              corporateCode: body.corporate_code || null,
              passengerCount: 1,
              proxyUrl,
              savedSessionJson: auth.savedSessionJson,
            });
          } else {
            throw searchErr;
          }
        }

        return sendJson(res, 200, {
          vendor_statuses: [
            {
              vendor_code: "indigo",
              vendor_name: "IndiGo Search Portal",
              status: "ok",
              result_count: results.length,
            },
          ],
          results,
        });
      } catch (err) {
        if (err instanceof CircuitOpenError) {
          return sendJson(res, 429, { detail: err.message });
        }
        return sendJson(res, 502, {
          detail: err instanceof Error ? err.message : "IndiGo flight search failed.",
        });
      }
    }

    if (method === "GET" && pathname === "/api/v1/connectors/indigo/report-inbox") {
      return sendJson(res, 200, { enabled: false, folder: "", last_import: null });
    }

    if (method === "GET" && pathname === "/api/v1/pnr-watches") {
      const items = await withDb(async (c) => {
        const result = await c.query(`
          SELECT *
          FROM price_watches
          WHERE status IN ('active', 'price_dropped', 'paused')
            AND depart_at > NOW() + INTERVAL '48 hours'
          ORDER BY depart_at ASC
          LIMIT 25
        `);
        return result.rows.map((r) => {
          const iso =
            r.depart_at instanceof Date ? r.depart_at.toISOString() : String(r.depart_at);
          return {
            id: r.id,
            pnr: r.pnr,
            passenger_last_name: r.passenger_last_name || r.passenger_name || "",
            vendor_code: "indigo",
            source_channel: "transaction_report",
            origin: r.origin,
            destination: r.destination,
            travel_date: iso.slice(0, 10),
            flight_number: r.flight_number,
            cabin: r.cabin_class || "Economy",
            fare_family: r.product_class,
            fare_basis: null,
            corporate_code: r.corporate_code,
            is_corporate: Boolean(r.is_corporate),
            pax_count: Number(r.pax_count ?? 1),
            paid_fare: Math.round(Number(r.booked_amount ?? 0) / 100),
            estimated_reissue_fee: 0,
            min_savings_alert: 0,
            last_observed_fare:
              r.current_amount != null ? Math.round(Number(r.current_amount) / 100) : null,
            status: r.status === "paused" ? "paused" : "active",
            interval_minutes: 480,
            last_checked_at: r.last_checked_at,
            next_check_at: r.next_check_at,
          };
        });
      });
      return sendJson(res, 200, items);
    }

    if (method === "GET" && pathname === "/api/v1/price-watches") {
      const statusFilter = (urlObj.searchParams.get("status") || "").trim();
      const q = (urlObj.searchParams.get("q") || "").trim().toUpperCase();

      const data = await withDb(async (c) => {
        const allRes = await c.query(`
          SELECT *
          FROM price_watches
          WHERE depart_at > NOW() + INTERVAL '48 hours'
          ORDER BY
            CASE status
              WHEN 'price_dropped' THEN 0
              WHEN 'active' THEN 1
              WHEN 'failing' THEN 2
              WHEN 'paused' THEN 3
              WHEN 'ancillary_only' THEN 4
              WHEN 'flown' THEN 5
              WHEN 'cancelled' THEN 6
              ELSE 7
            END,
            depart_at ASC
        `);

        const allItems = allRes.rows.map(mapWatchRow);
        const kpis = {
          total_count: allItems.length,
          active_count: allItems.filter((i) => i.status === "active").length,
          price_dropped_count: allItems.filter((i) => i.status === "price_dropped").length,
          failing_count: allItems.filter((i) => i.status === "failing").length,
          paused_count: allItems.filter((i) => i.status === "paused").length,
          total_potential_savings_minor: allItems.reduce(
            (sum, i) => sum + (i.price_delta && i.price_delta > 0 ? i.price_delta : 0),
            0
          ),
        };

        const filtered = allItems.filter((item) => {
          if (statusFilter && statusFilter !== "all" && item.status !== statusFilter) {
            return false;
          }
          if (!q) return true;
          return (
            item.pnr.toUpperCase().includes(q) ||
            item.booking_ref.toUpperCase().includes(q) ||
            item.passenger_last_name.toUpperCase().includes(q) ||
            item.flight_number.toUpperCase().includes(q) ||
            item.origin.toUpperCase().includes(q) ||
            item.destination.toUpperCase().includes(q) ||
            (item.corporate_code ?? "").toUpperCase().includes(q)
          );
        });

        return { tenant: DEFAULT_TENANT, kpis, items: filtered };
      });
      return sendJson(res, 200, data);
    }

    const statusMatch = pathname.match(/^\/api\/v1\/price-watches\/([^/]+)\/status$/);
    if (method === "PATCH" && statusMatch) {
      const watchId = decodeURIComponent(statusMatch[1]);
      const body = await readJsonBody(req);
      const nextStatus =
        body.action === "paused"
          ? "paused"
          : body.action === "resolve" || body.action === "active"
            ? "active"
            : null;
      if (!nextStatus) {
        return sendJson(res, 400, { detail: "Invalid watch status action." });
      }
      const updated = await withDb(async (c) => {
        const resUpdate = await c.query(
          `
          UPDATE price_watches
          SET status = $2,
              consecutive_failures = CASE WHEN $3 = 'resolve' THEN 0 ELSE consecutive_failures END,
              failure_code = CASE WHEN $3 = 'resolve' THEN NULL ELSE failure_code END,
              failure_reason = CASE WHEN $3 = 'resolve' THEN NULL ELSE failure_reason END,
              updated_at = NOW()
          WHERE id = $1
          RETURNING *
          `,
          [watchId, nextStatus, body.action]
        );
        return resUpdate.rows[0] ? mapWatchRow(resUpdate.rows[0]) : null;
      });
      if (!updated) return sendJson(res, 404, { detail: "Price watch not found." });
      return sendJson(res, 200, updated);
    }

    const reviewMatch = pathname.match(/^\/api\/v1\/price-watches\/([^/]+)\/review$/);
    if (method === "POST" && reviewMatch) {
      const watchId = decodeURIComponent(reviewMatch[1]);
      const body = await readJsonBody(req);
      const verdict =
        body.verdict === "confirmed" || body.verdict === "wrong_alert" ? body.verdict : null;
      const note = verdict && body.note ? String(body.note).slice(0, 500) : null;
      const updated = await withDb(async (c) => {
        const r = await c.query(
          `
          UPDATE price_watches
          SET review_verdict = $2,
              review_note = $3,
              reviewed_at = CASE WHEN $2 IS NULL THEN NULL ELSE NOW() END,
              updated_at = NOW()
          WHERE id = $1
          RETURNING *
          `,
          [watchId, verdict, note]
        );
        return r.rows[0] ? mapWatchRow(r.rows[0]) : null;
      });
      if (!updated) return sendJson(res, 404, { detail: "Price watch not found." });
      return sendJson(res, 200, updated);
    }

    const recheckMatch = pathname.match(/^\/api\/v1\/price-watches\/([^/]+)\/recheck$/);
    if (method === "POST" && recheckMatch) {
      const watchId = decodeURIComponent(recheckMatch[1]);
      const watch = await withDb(async (c) => {
        const r = await c.query("SELECT * FROM price_watches WHERE id = $1", [watchId]);
        return r.rows[0] || null;
      });
      if (!watch) {
        return sendJson(res, 404, { detail: "Price watch not found." });
      }

      const conn = await getSearchConnection();
      if (!conn) {
        return sendJson(res, 409, {
          detail: "Connect your IndiGo Search Account on Suppliers before running live checks.",
        });
      }

      const travelDate = formatIstDateOnly(watch.depart_at);

      try {
        const outcome = await fetchFlightsWithAutoRelogin({
          conn,
          origin: watch.origin,
          destination: watch.destination,
          travelDate,
          corporateCode: null,
          priority: 0,
        });
        if (outcome.otpRequired) {
          return sendJson(res, 409, {
            otp_required: true,
            ...outcome.challenge,
            detail: outcome.challenge.message,
          });
        }

        const evalRes = await evaluateAndSaveWatchWithScheduleSync({
          conn,
          flights: outcome.flights,
          watch,
          priority: 0,
        });
        if (evalRes.otpRequired) {
          return sendJson(res, 409, {
            otp_required: true,
            ...evalRes.challenge,
            detail: evalRes.challenge.message,
          });
        }
        return sendJson(res, 200, { watch: evalRes.watch, evaluation: evalRes.matched.fareMeta });
      } catch (err) {
        if (err instanceof CircuitOpenError) {
          return sendJson(res, 200, {
            watch: mapWatchRow(watch),
            error: err.message,
          });
        }
        const msg = err instanceof Error ? err.message : "IndiGo fare check failed.";
        const updatedFail = await saveFailedWatchResult(watch, msg);
        return sendJson(res, 200, { watch: updatedFail, error: msg });
      }
    }

    const syncMatch = pathname.match(/^\/api\/v1\/price-watches\/([^/]+)\/sync-booking$/);
    if (method === "POST" && syncMatch) {
      const watchId = decodeURIComponent(syncMatch[1]);
      const watch = await withDb(async (c) => {
        const r = await c.query("SELECT * FROM price_watches WHERE id = $1", [watchId]);
        return r.rows[0] || null;
      });
      if (!watch) {
        return sendJson(res, 404, { detail: "Price watch not found." });
      }
      const conn = await getSearchConnection();
      if (!conn || conn.status !== "connected") {
        return sendJson(res, 409, {
          detail: "Connect and verify OTP on Suppliers before syncing live PNR itinerary details.",
        });
      }
      try {
        const syncRes = await syncWatchScheduleFromPortal(conn, watch, 0);
        return sendJson(res, 200, {
          watch: mapWatchRow(syncRes.watchRow),
          cancelled: Boolean(syncRes.cancelled),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Failed to sync PNR from IndiGo portal.";
        return sendJson(res, 200, { watch: mapWatchRow(watch), error: msg });
      }
    }

    const pnrMatch = pathname.match(/^\/api\/v1\/pnrs\/([A-Za-z0-9]+)$/);
    if (method === "GET" && pnrMatch) {
      const targetPnr = pnrMatch[1].trim().toUpperCase();
      const detail = await withDb(async (c) => {
        const [watchRes, txRes] = await Promise.all([
          c.query(
            "SELECT * FROM price_watches WHERE pnr = $1 ORDER BY depart_at ASC",
            [targetPnr]
          ),
          c.query(
            "SELECT source_file, raw_data FROM transaction_report_rows WHERE pnr = $1",
            [targetPnr]
          ),
        ]);
        if (watchRes.rows.length === 0 && txRes.rows.length === 0) {
          return null;
        }
        const watchIds = watchRes.rows.map((w) => w.id);
        let snapRows = [];
        if (watchIds.length > 0) {
          const snapRes = await c.query(
            `
            SELECT id, watch_id, checked_amount, currency, raw_fare_meta, checked_at
            FROM price_watch_snapshots
            WHERE watch_id = ANY($1::text[])
            ORDER BY checked_at DESC
            LIMIT 60
            `,
            [watchIds]
          );
          snapRows = snapRes.rows;
        }
        return buildPnrDetailPayload(targetPnr, watchRes.rows, txRes.rows, snapRows);
      });
      if (!detail) {
        return sendJson(res, 404, { detail: `PNR ${targetPnr} not found.` });
      }
      return sendJson(res, 200, detail);
    }

    const snapshotsMatch = pathname.match(/^\/api\/v1\/price-watches\/([^/]+)\/snapshots$/);
    if (method === "GET" && snapshotsMatch) {
      const watchId = decodeURIComponent(snapshotsMatch[1]);
      const snaps = await withDb(async (c) => {
        const r = await c.query(
          `
          SELECT id, watch_id, checked_amount, currency, raw_fare_meta, checked_at
          FROM price_watch_snapshots
          WHERE watch_id = $1
          ORDER BY checked_at DESC
          LIMIT 50
          `,
          [watchId]
        );
        return r.rows.map((s) => ({
          id: s.id,
          watch_id: s.watch_id,
          checked_amount: Number(s.checked_amount ?? 0),
          currency: s.currency || "INR",
          raw_fare_meta: s.raw_fare_meta || null,
          checked_at:
            s.checked_at instanceof Date ? s.checked_at.toISOString() : String(s.checked_at),
        }));
      });
      return sendJson(res, 200, snaps);
    }

    const deleteMatch = pathname.match(/^\/api\/v1\/price-watches\/([^/]+)$/);
    if (method === "DELETE" && deleteMatch) {
      const watchId = decodeURIComponent(deleteMatch[1]);
      await withDb((c) => c.query("DELETE FROM price_watches WHERE id = $1", [watchId]));
      return sendJson(res, 200, { deleted: true, id: watchId });
    }

    if (
      method === "POST" &&
      pathname === "/api/v1/connectors/indigo/import-transaction-report"
    ) {
      const body = await readJsonBody(req);
      if (!body.csv_text || typeof body.csv_text !== "string") {
        return sendJson(res, 400, { detail: "Missing csv_text payload." });
      }
      const summary = await withDb((c) =>
        importTransactionReportCsv(c, body.csv_text, body.file_name || "uploaded_report.csv")
      );
      return sendJson(res, 200, {
        fetched: summary.uniquePnrsInFile,
        newly_enrolled: summary.watchJourneysUpserted,
        active_pnrs: summary.uniquePnrsInFile,
        legs_to_watch: summary.watchJourneysUpserted,
        report_rows: summary.rawUpserted,
      });
    }

    return sendJson(res, 501, {
      detail: "Price Watch scheduler endpoint not yet enabled on this endpoint.",
    });
  } catch (err) {
    console.error("[Neon API Error]", err);
    return sendJson(res, 500, {
      detail: err instanceof Error ? err.message : "Database request failed.",
    });
  }
}
