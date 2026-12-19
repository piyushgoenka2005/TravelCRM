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
    created_at:
      r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
  };
}

let schemaReady = false;

async function withDb(fn) {
  const pool = getPool();
  const client = await pool.connect();
  try {
    if (!schemaReady) {
      await ensureSchema(client);
      schemaReady = true;
    }
    return await fn(client);
  } finally {
    client.release();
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
      return sendJson(res, 200, []);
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
      const prevSession = existing?.encrypted_session_data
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

      const conn = await withDb(async (c) => {
        const r = await c.query(
          "SELECT * FROM vendor_connections WHERE account_role = 'search_pricing'"
        );
        return r.rows[0] || null;
      });
      if (!conn) {
        return sendJson(res, 409, {
          detail: "Connect your IndiGo Search Account on Suppliers before running live checks.",
        });
      }

      let proxyUrl = conn.encrypted_proxy_url ? decryptSecret(conn.encrypted_proxy_url) : "";
      let savedSessionJson = conn.encrypted_session_data
        ? decryptSecret(conn.encrypted_session_data)
        : null;
      const travelDate = formatIstDateOnly(watch.depart_at);

      const attemptAutoLogin = async () => {
        const password = conn.encrypted_password ? decryptSecret(conn.encrypted_password) : "";
        if (!password) {
          throw new PortalSessionExpiredError("IndiGo credentials expired. Update on Suppliers.");
        }
        const loginRes = await indigoConnector.startLogin({
          loginId: conn.login_id,
          password,
          otpEmail: conn.otp_email_id,
          proxyUrl,
          savedSessionJson,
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
          return { otpRequired: true, loginRes };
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
        savedSessionJson = loginRes.sessionData;
        return { otpRequired: false };
      };

      try {
        if (conn.status !== "connected") {
          const authOutcome = await attemptAutoLogin();
          if (authOutcome.otpRequired) {
            return sendJson(res, 409, {
              otp_required: true,
              account_role: "search_pricing",
              otp_email_id: conn.otp_email_id,
              login_id: conn.login_id,
              challenge_id: authOutcome.loginRes.challengeId ?? null,
              expires_at: authOutcome.loginRes.expiresAt ?? null,
              detail: `Enter OTP sent to ${conn.otp_email_id} to continue.`,
            });
          }
        }

        let flights;
        try {
          flights = await indigoConnector.searchFlightsDetailed({
            origin: watch.origin,
            destination: watch.destination,
            travelDate,
            corporateCode: null,
            passengerCount: 1,
            useUiClickSearch: true,
            proxyUrl,
            savedSessionJson,
          });
        } catch (innerErr) {
          if (innerErr instanceof PortalSessionExpiredError) {
            const authOutcome = await attemptAutoLogin();
            if (authOutcome.otpRequired) {
              return sendJson(res, 409, {
                otp_required: true,
                account_role: "search_pricing",
                otp_email_id: conn.otp_email_id,
                login_id: conn.login_id,
                challenge_id: authOutcome.loginRes.challengeId ?? null,
                expires_at: authOutcome.loginRes.expiresAt ?? null,
                detail: `Session expired for ${conn.login_id}. Enter OTP sent to ${conn.otp_email_id}.`,
              });
            }
            flights = await indigoConnector.searchFlightsDetailed({
              origin: watch.origin,
              destination: watch.destination,
              travelDate,
              corporateCode: null,
              passengerCount: 1,
              useUiClickSearch: true,
              proxyUrl,
              savedSessionJson,
            });
          } else {
            throw innerErr;
          }
        }

        const matched = matchWatchFare(flights, watch);
        const snapId = crypto.randomUUID().slice(0, 12);

        const updated = await withDb(async (c) => {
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

        return sendJson(res, 200, { watch: updated, evaluation: matched.fareMeta });
      } catch (err) {
        if (err instanceof CircuitOpenError) {
          return sendJson(res, 200, {
            watch: mapWatchRow(watch),
            error: err.message,
          });
        }
        const msg = err instanceof Error ? err.message : "IndiGo fare check failed.";
        const nextFailCount = Number(watch.consecutive_failures ?? 0) + 1;
        const failStatus = nextFailCount >= 3 ? "failing" : watch.status;
        const updatedFail = await withDb(async (c) => {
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
