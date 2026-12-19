import { getPool } from "./db.mjs";
import { ensureSchema, importTransactionReportCsv } from "./importer.mjs";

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
      return sendJson(res, 200, []);
    }

    if (method === "GET" && pathname === "/api/v1/jobs") {
      return sendJson(res, 200, []);
    }

    if (method === "GET" && pathname === "/api/v1/connectors") {
      return sendJson(res, 200, []);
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

    const snapshotsMatch = pathname.match(/^\/api\/v1\/price-watches\/([^/]+)\/snapshots$/);
    if (method === "GET" && snapshotsMatch) {
      return sendJson(res, 200, []);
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
      detail: "This action requires a live IndiGo search worker, which is not yet configured.",
    });
  } catch (err) {
    console.error("[Neon API Error]", err);
    return sendJson(res, 500, {
      detail: err instanceof Error ? err.message : "Database request failed.",
    });
  }
}
