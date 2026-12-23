import crypto from "node:crypto";
import { decryptSecret, encryptSecret, getPool, maskProxyUrl } from "./db.mjs";
import { matchWatchFare } from "./fareMatcher.mjs";
import { indigoConnector } from "./indigoConnector.mjs";
import { CircuitOpenError, PortalSessionExpiredError, indigoGuard } from "./indigoGuard.mjs";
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
    imap_auto_otp: false,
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

async function attemptAutoLoginForConn(conn) {
  const password = conn.encrypted_password ? decryptSecret(conn.encrypted_password) : "";
  if (!password) {
    throw new PortalSessionExpiredError("IndiGo credentials expired. Update on Suppliers.");
  }
  const proxyUrl = conn.encrypted_proxy_url ? decryptSecret(conn.encrypted_proxy_url) : "";
  const loginRes = await indigoConnector.startLogin({
    loginId: conn.login_id,
    password,
    otpEmail: conn.otp_email_id,
    proxyUrl,
    savedSessionJson: null,
  });
  if (loginRes.status === "awaiting_otp") {
    await withDb((c) =>
      c.query(
        `
        UPDATE vendor_connections
        SET status = 'awaiting_otp',
            otp_challenge_id = $1,
            otp_challenge_expires_at = $2,
            last_error = 'OTP required to continue live fare check.',
            updated_at = NOW()
        WHERE account_role = 'search_pricing'
        `,
        [loginRes.challengeId || null, loginRes.expiresAt || null]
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
        message: `Enter OTP sent to ${conn.otp_email_id} to continue.`,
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
            message: `Session expired for ${conn.login_id}. Enter OTP sent to ${conn.otp_email_id}.`,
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
  let conn = initialConn;
  try {
    for (const bucket of job._buckets) {
      if (job._completedBucketKeys.has(bucket.key)) continue;
      if (job.cancel_requested) {
        job.status = "cancelled";
        job.current_step = `Stopped at ${job.buckets_completed}/${job.buckets_total} route+dates.`;
        job.finished_at = new Date().toISOString();
        return { deferredByBreaker };
      }

      conn = (await getSearchConnection()) || conn;
      job.current_watch_ids = bucket.watches.map((w) => w.id);
      job.current_route_label = `${bucket.origin}→${bucket.destination} (${bucket.travelDate})`;
      job.current_step = `Checking ${bucket.origin}→${bucket.destination} (${bucket.travelDate}) for ${bucket.watches.length} PNR(s)…`;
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
          job.status = "awaiting_otp";
          job.otp_challenge = outcome.challenge;
          job.current_step = `Paused for OTP on ${bucket.origin}→${bucket.destination}.`;
          job.current_watch_ids = [];
          return { deferredByBreaker };
        }
        job.route_date_searches += 1;
        for (const w of bucket.watches) {
          try {
            const matched = matchWatchFare(outcome.flights, w);
            await saveMatchedWatchResult(w, matched);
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
          deferredByBreaker += bucket.watches.length;
          job.error_summary = bucketErr.message;
          job.current_step = `Paused by cooldown: ${bucketErr.message}`;
          break;
        }
        const bMsg = bucketErr instanceof Error ? bucketErr.message : "Route check failed.";
        for (const w of bucket.watches) {
          await saveFailedWatchResult(w, bMsg);
          job.items_failed += 1;
        }
        job.error_summary = bMsg;
        job._completedBucketKeys.add(bucket.key);
        job.buckets_completed += 1;
      }
    }

    if (job.cancel_requested) {
      job.status = "cancelled";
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

      if (body.resume_job_id && jobRegistry.has(String(body.resume_job_id))) {
        const existingJob = jobRegistry.get(String(body.resume_job_id));
        if (existingJob.status === "running") {
          return sendJson(res, 200, serializeJob(existingJob));
        }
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
      const connId = existing?.id || crypto.randomUUID().slice(0, 12);

      const encPass = encryptSecret(password);
      const encProxy = proxyUrl ? encryptSecret(proxyUrl) : null;

      await withDb((c) =>
        c.query(
          `
          INSERT INTO vendor_connections (
            id, tenant_id, vendor_code, account_role, login_id,
            encrypted_password, otp_email_id, encrypted_proxy_url, status, last_error
          ) VALUES ($1, 'default_agency', 'indigo', 'search_pricing', $2, $3, $4, $5, 'awaiting_otp', NULL)
          ON CONFLICT (account_role) DO UPDATE SET
            login_id = EXCLUDED.login_id,
            encrypted_password = EXCLUDED.encrypted_password,
            otp_email_id = EXCLUDED.otp_email_id,
            encrypted_proxy_url = COALESCE(EXCLUDED.encrypted_proxy_url, vendor_connections.encrypted_proxy_url),
            last_error = NULL,
            updated_at = NOW()
          `,
          [connId, loginId, encPass, otpEmail, encProxy]
        )
      );

      try {
        const result = await indigoConnector.startLogin({
          loginId,
          password,
          otpEmail,
          proxyUrl,
          savedSessionJson: prevSession,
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
                last_error = NULL,
                updated_at = NOW()
            WHERE account_role = 'search_pricing'
            RETURNING *
            `,
            [result.challengeId || null, result.expiresAt || null]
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
        const retried = await indigoConnector.retriggerOtp();
        const updated = await withDb(async (c) => {
          const r = await c.query(
            `
            UPDATE vendor_connections
            SET status = 'awaiting_otp',
                otp_challenge_id = $1,
                otp_challenge_expires_at = $2,
                last_error = NULL,
                updated_at = NOW()
            WHERE account_role = 'search_pricing'
            RETURNING *
            `,
            [retried.challengeId || null, retried.expiresAt || null]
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
      const conn = await withDb(async (c) => {
        const r = await c.query(
          "SELECT * FROM vendor_connections WHERE account_role = 'search_pricing'"
        );
        return r.rows[0] || null;
      });
      if (!conn || conn.status !== "connected") {
        return sendJson(res, 409, {
          detail: "Connect your IndiGo Search Account in Suppliers before searching fares.",
        });
      }
      const proxyUrl = conn.encrypted_proxy_url ? decryptSecret(conn.encrypted_proxy_url) : "";
      const savedSessionJson = conn.encrypted_session_data
        ? decryptSecret(conn.encrypted_session_data)
        : null;

      try {
        const results = await indigoConnector.searchFlights({
          origin: body.origin,
          destination: body.destination,
          travelDate: body.travel_date,
          cabin: body.cabin || "Economy",
          corporateCode: body.corporate_code || null,
          passengerCount: 1,
          proxyUrl,
          savedSessionJson,
        });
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
        if (err instanceof PortalSessionExpiredError) {
          await withDb((c) =>
            c.query(
              "UPDATE vendor_connections SET status = 'awaiting_otp', last_error = $1, updated_at = NOW() WHERE account_role = 'search_pricing'",
              [err.message]
            )
          );
          return sendJson(res, 409, {
            otp_required: true,
            account_role: "search_pricing",
            otp_email_id: conn.otp_email_id,
            login_id: conn.login_id,
            detail: err.message,
          });
        }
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
        await c.query("DELETE FROM price_watches WHERE depart_at <= NOW() + INTERVAL '48 hours'");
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
        await c.query("DELETE FROM price_watches WHERE depart_at <= NOW() + INTERVAL '48 hours'");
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

        const matched = matchWatchFare(outcome.flights, watch);
        const updated = await saveMatchedWatchResult(watch, matched);
        return sendJson(res, 200, { watch: updated, evaluation: matched.fareMeta });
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
