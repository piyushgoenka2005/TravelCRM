import crypto from "node:crypto";
import {
  calculateComparableTicketFare,
  sortPnrLedgerRows,
  toNumericAmount,
} from "./fareCalculator.mjs";
import { classifyFareCabin } from "./fareMatcher.mjs";

const MONTHS = {
  jan: "01",
  feb: "02",
  mar: "03",
  apr: "04",
  may: "05",
  jun: "06",
  jul: "07",
  aug: "08",
  sep: "09",
  oct: "10",
  nov: "11",
  dec: "12",
};

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((v) => v.trim() !== ""));
}

function csvToObjects(text) {
  const matrix = parseCsv(text);
  if (matrix.length < 2) return [];
  const headers = matrix[0].map((h) => h.trim());
  const out = [];
  for (let i = 1; i < matrix.length; i++) {
    const values = matrix[i];
    const obj = {};
    for (let c = 0; c < headers.length; c++) {
      if (!headers[c]) continue;
      obj[headers[c]] = (values[c] ?? "").trim();
    }
    out.push(obj);
  }
  return out;
}

function toNum(raw) {
  const cleaned = String(raw ?? "").replace(/,/g, "").trim();
  if (!cleaned) return 0;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function parseIndigoDateTime(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const m = text.match(
    /^(\d{1,2})-([A-Za-z]{3})-(\d{4})(?:\s+(\d{1,2}):(\d{2}):(\d{2})\s*(AM|PM))?$/i
  );
  if (!m) return null;
  const day = m[1].padStart(2, "0");
  const month = MONTHS[m[2].toLowerCase()];
  const year = m[3];
  if (!month) return null;

  let hh = 0;
  let mm = "00";
  let ss = "00";
  if (m[4]) {
    hh = Number(m[4]);
    mm = m[5];
    ss = m[6];
    const ampm = m[7].toUpperCase();
    if (ampm === "PM" && hh < 12) hh += 12;
    if (ampm === "AM" && hh === 12) hh = 0;
  }
  const iso = `${year}-${month}-${day}T${String(hh).padStart(2, "0")}:${mm}:${ss}+05:30`;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function normalizeFlightNo(raw) {
  const clean = String(raw ?? "").replace(/\s+/g, "").toUpperCase();
  if (!clean) return "";
  if (clean.includes("-")) return clean;
  if (/^\d+$/.test(clean)) return `6E-${clean}`;
  if (clean.startsWith("6E") && /^\d+$/.test(clean.slice(2))) {
    return `6E-${clean.slice(2)}`;
  }
  return clean;
}

function lastNameFromFull(fullName) {
  const parts = String(fullName ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1].toUpperCase() : "";
}

function buildJourneys(row, productClasses) {
  const rawLegs = [
    {
      route: row["First Leg"],
      flight: row["First Leg Flight No"],
      dep: row["First Leg Dep Date"],
    },
    {
      route: row["Second Leg"],
      flight: row["Second Leg Flight No"],
      dep: row["Second Leg Dep Date"],
    },
    {
      route: row["Third Leg"],
      flight: row["Third Leg Flight No"],
      dep: row["Third Leg Dep Date"],
    },
    {
      route: row["Fourth Leg"],
      flight: row["Fourth Leg Flight No"],
      dep: row["Fourth Leg Dep Date"],
    },
  ]
    .map((l) => {
      const [origin = "", destination = ""] = String(l.route ?? "")
        .split("-")
        .map((s) => s.trim().toUpperCase());
      const depDate = parseIndigoDateTime(l.dep);
      return {
        origin,
        destination,
        flightNumber: normalizeFlightNo(l.flight),
        depDate,
      };
    })
    .filter((l) => l.origin && l.destination && l.depDate);

  if (rawLegs.length === 0) return [];

  const journeys = [];
  let idx = 0;
  while (idx < rawLegs.length) {
    const group = [rawLegs[idx]];
    while (idx + 1 < rawLegs.length) {
      const curr = group[group.length - 1];
      const next = rawLegs[idx + 1];
      const gapHours = (next.depDate.getTime() - curr.depDate.getTime()) / 3600000;
      const isConnection =
        curr.destination === next.origin && gapHours >= 0 && gapHours <= 10;
      if (!isConnection) break;
      group.push(next);
      idx++;
    }
    const journeyIndex = journeys.length;
    journeys.push({
      origin: group[0].origin,
      destination: group[group.length - 1].destination,
      flightNumber: group.map((g) => g.flightNumber).filter(Boolean).join(" / "),
      departAt: group[0].depDate,
      productClass: productClasses[journeyIndex] || productClasses[0] || null,
    });
    idx++;
  }
  return journeys;
}

export async function ensureSchema(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS transaction_report_rows (
      id TEXT PRIMARY KEY,
      source_file TEXT NOT NULL,
      transaction_date TEXT,
      payment_dtm TEXT,
      booking_date TEXT,
      pnr TEXT NOT NULL,
      payment_method_code TEXT,
      payment_number INTEGER NOT NULL DEFAULT 0,
      payment_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
      payment_status TEXT,
      promo_code TEXT,
      product_class TEXT,
      pax_count INTEGER NOT NULL DEFAULT 1,
      passenger_name TEXT,
      email TEXT,
      phone TEXT,
      currency TEXT NOT NULL DEFAULT 'INR',
      total_fare NUMERIC(12, 2) NOT NULL DEFAULT 0,
      base_fare NUMERIC(12, 2) NOT NULL DEFAULT 0,
      other_fee_total NUMERIC(12, 2) NOT NULL DEFAULT 0,
      other_ssr_total NUMERIC(12, 2) NOT NULL DEFAULT 0,
      first_leg TEXT,
      first_leg_flight_no TEXT,
      first_leg_dep_date TEXT,
      second_leg TEXT,
      second_leg_flight_no TEXT,
      second_leg_dep_date TEXT,
      third_leg TEXT,
      third_leg_flight_no TEXT,
      third_leg_dep_date TEXT,
      raw_data JSONB NOT NULL,
      imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_tr_rows_pnr ON transaction_report_rows (pnr);

    CREATE TABLE IF NOT EXISTS price_watches (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL DEFAULT 'default_agency',
      booking_id TEXT NOT NULL,
      booking_ref TEXT NOT NULL,
      service_type TEXT NOT NULL DEFAULT 'flight',
      supplier_code TEXT NOT NULL DEFAULT 'indigo_6e',
      pnr TEXT NOT NULL,
      passenger_name TEXT NOT NULL DEFAULT '',
      passenger_last_name TEXT NOT NULL DEFAULT '',
      flight_number TEXT NOT NULL,
      origin TEXT NOT NULL,
      destination TEXT NOT NULL,
      depart_at TIMESTAMPTZ NOT NULL,
      arrive_at TIMESTAMPTZ,
      cabin_class TEXT NOT NULL DEFAULT 'Economy',
      corporate_code TEXT,
      is_corporate BOOLEAN NOT NULL DEFAULT FALSE,
      pax_count INTEGER NOT NULL DEFAULT 1,
      product_class TEXT,
      booked_fare_estimated BOOLEAN NOT NULL DEFAULT FALSE,
      booked_amount BIGINT NOT NULL,
      actual_ticket_fare_inr NUMERIC(12, 2),
      deducted_extras_inr NUMERIC(12, 2) NOT NULL DEFAULT 0,
      fare_breakdown_json JSONB,
      net_paid_inr NUMERIC(12, 2) NOT NULL DEFAULT 0,
      base_fare_inr NUMERIC(12, 2) NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'INR',
      status TEXT NOT NULL DEFAULT 'active',
      current_amount BIGINT,
      price_delta BIGINT,
      last_checked_at TIMESTAMPTZ,
      next_check_at TIMESTAMPTZ,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      failure_code TEXT,
      failure_reason TEXT,
      source_file TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_pw_pnr ON price_watches (pnr);
    CREATE INDEX IF NOT EXISTS idx_pw_status ON price_watches (status);
    CREATE INDEX IF NOT EXISTS idx_pw_route_dep ON price_watches (origin, destination, depart_at);

    CREATE TABLE IF NOT EXISTS vendor_connections (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL DEFAULT 'default_agency',
      vendor_code TEXT NOT NULL DEFAULT 'indigo',
      account_role TEXT NOT NULL UNIQUE,
      login_id TEXT NOT NULL,
      encrypted_password TEXT NOT NULL,
      otp_email_id TEXT NOT NULL DEFAULT '',
      encrypted_imap_app_password TEXT,
      encrypted_proxy_url TEXT,
      encrypted_session_data TEXT,
      otp_challenge_id TEXT,
      otp_challenge_expires_at TIMESTAMPTZ,
      last_keepalive_at TIMESTAMPTZ,
      status TEXT NOT NULL DEFAULT 'awaiting_otp',
      last_error TEXT,
      last_verified_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS price_watch_snapshots (
      id TEXT PRIMARY KEY,
      watch_id TEXT NOT NULL REFERENCES price_watches(id) ON DELETE CASCADE,
      checked_amount BIGINT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'INR',
      raw_fare_meta JSONB,
      checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_pws_watch_checked
      ON price_watch_snapshots (watch_id, checked_at DESC);

    ALTER TABLE price_watches ADD COLUMN IF NOT EXISTS review_verdict TEXT;
    ALTER TABLE price_watches ADD COLUMN IF NOT EXISTS review_note TEXT;
    ALTER TABLE price_watches ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
    ALTER TABLE price_watches ADD COLUMN IF NOT EXISTS actual_ticket_fare_inr NUMERIC(12, 2);
    ALTER TABLE price_watches ADD COLUMN IF NOT EXISTS deducted_extras_inr NUMERIC(12, 2) NOT NULL DEFAULT 0;
    ALTER TABLE price_watches ADD COLUMN IF NOT EXISTS fare_breakdown_json JSONB;
    ALTER TABLE vendor_connections ADD COLUMN IF NOT EXISTS encrypted_imap_app_password TEXT;
  `);
}

function buildWatchesForPnrMap(pnrGroupMap, fallbackSourceFile = "stored_rows") {
  const MIN_WATCH_LEAD_MS = 48 * 3600 * 1000;
  const now = new Date();
  const watchCutoffMs = now.getTime() + MIN_WATCH_LEAD_MS;
  const watchById = new Map();

  for (const [pnr, rawGroup] of pnrGroupMap.entries()) {
    const group = sortPnrLedgerRows(rawGroup);
    if (group.length === 0) continue;
    const latest = group[group.length - 1];
    const paxCount = Math.max(1, Math.trunc(toNumericAmount(latest.PaxCount) || 1));

    const productClasses = String(latest.ProductClass ?? "")
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean);
    const promoRaw = String(latest.BookingPromoCode ?? "").trim();
    const promoUpper = promoRaw ? promoRaw.toUpperCase() : null;

    const journeys = buildJourneys(latest, productClasses);
    const journeyShareCount = Math.max(1, journeys.length);
    const fareCalc = calculateComparableTicketFare(group, paxCount, journeyShareCount);
    const isEstimated =
      journeyShareCount > 1 ||
      !fareCalc.hasInitialBookingRow ||
      fareCalc.netBaseFareInr <= 0;

    for (let jIdx = 0; jIdx < journeys.length; jIdx++) {
      const j = journeys[jIdx];
      if (j.departAt.getTime() <= watchCutoffMs) {
        continue;
      }
      const watchId = `${pnr}_${jIdx}`;
      let status = "active";
      let failureCode = null;
      let failureReason = null;

      if (fareCalc.isCancelled) {
        status = "cancelled";
      } else if (fareCalc.isMissingInitialFare) {
        status = "changed";
        failureCode = "PRE_REPORT_BOOKING";
        failureReason =
          "Initial booking predates imported CSV dates; upload older month CSV or Sync PNR from IndiGo.";
      } else if (fareCalc.isAncillaryOnly) {
        status = "ancillary_only";
      } else if (j.departAt.getTime() <= now.getTime()) {
        status = "flown";
      }

      const cabinClass = classifyFareCabin(j.productClass);
      const sourceLabel = latest._sourceFile || fallbackSourceFile;

      watchById.set(watchId, [
        watchId,
        `BK-${pnr}`,
        `BK-${pnr}`,
        pnr,
        latest.Name1 || "",
        lastNameFromFull(latest.Name1),
        j.flightNumber,
        j.origin,
        j.destination,
        j.departAt.toISOString(),
        cabinClass,
        promoUpper,
        Boolean(promoUpper),
        paxCount,
        j.productClass,
        isEstimated,
        fareCalc.bookedAmountMinor,
        fareCalc.perPaxTicketInr,
        fareCalc.perPaxExtrasInr,
        JSON.stringify(fareCalc.breakdown),
        fareCalc.grossReferenceInr,
        fareCalc.netBaseFareInr,
        latest.CurrencyCode || "INR",
        status,
        failureCode,
        failureReason,
        sourceLabel,
      ]);
    }
  }
  return Array.from(watchById.values());
}

async function upsertWatchRecords(client, watchRecords) {
  const CHUNK_SIZE = 100;
  let watchUpserts = 0;
  for (let start = 0; start < watchRecords.length; start += CHUNK_SIZE) {
    const chunk = watchRecords.slice(start, start + CHUNK_SIZE);
    const params = [];
    const valuesSql = chunk
      .map((row) => {
        const base = params.length;
        params.push(...row);
        return `(
          $${base + 1}, 'default_agency', $${base + 2}, $${base + 3}, 'flight', 'indigo_6e',
          $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7},
          $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12},
          $${base + 13}, $${base + 14}, $${base + 15}, $${base + 16},
          $${base + 17}, $${base + 18}, $${base + 19}, $${base + 20}::jsonb,
          $${base + 21}, $${base + 22}, $${base + 23}, $${base + 24}, $${base + 25}, $${base + 26}, $${base + 27}
        )`;
      })
      .join(", ");

    const res = await client.query(
      `
      INSERT INTO price_watches (
        id, tenant_id, booking_id, booking_ref, service_type, supplier_code,
        pnr, passenger_name, passenger_last_name, flight_number,
        origin, destination, depart_at, cabin_class, corporate_code,
        is_corporate, pax_count, product_class, booked_fare_estimated,
        booked_amount, actual_ticket_fare_inr, deducted_extras_inr, fare_breakdown_json,
        net_paid_inr, base_fare_inr, currency, status, failure_code, failure_reason, source_file
      ) VALUES ${valuesSql}
      ON CONFLICT (id) DO UPDATE SET
        passenger_name = EXCLUDED.passenger_name,
        passenger_last_name = EXCLUDED.passenger_last_name,
        flight_number = EXCLUDED.flight_number,
        origin = EXCLUDED.origin,
        destination = EXCLUDED.destination,
        depart_at = EXCLUDED.depart_at,
        cabin_class = EXCLUDED.cabin_class,
        corporate_code = EXCLUDED.corporate_code,
        is_corporate = EXCLUDED.is_corporate,
        pax_count = EXCLUDED.pax_count,
        product_class = EXCLUDED.product_class,
        booked_fare_estimated = EXCLUDED.booked_fare_estimated,
        booked_amount = EXCLUDED.booked_amount,
        actual_ticket_fare_inr = EXCLUDED.actual_ticket_fare_inr,
        deducted_extras_inr = EXCLUDED.deducted_extras_inr,
        fare_breakdown_json = EXCLUDED.fare_breakdown_json,
        net_paid_inr = EXCLUDED.net_paid_inr,
        base_fare_inr = EXCLUDED.base_fare_inr,
        price_delta = CASE
          WHEN price_watches.current_amount IS NOT NULL
            THEN EXCLUDED.booked_amount - price_watches.current_amount
          ELSE NULL
        END,
        status = CASE
          WHEN EXCLUDED.status IN ('cancelled', 'flown', 'ancillary_only', 'changed') THEN EXCLUDED.status
          WHEN price_watches.status = 'paused' THEN 'paused'
          WHEN price_watches.current_amount IS NOT NULL THEN
            CASE
              WHEN (EXCLUDED.booked_amount - price_watches.current_amount) > 0 THEN 'price_dropped'
              ELSE 'active'
            END
          ELSE EXCLUDED.status
        END,
        failure_code = CASE
          WHEN EXCLUDED.failure_code IS NOT NULL THEN EXCLUDED.failure_code
          WHEN price_watches.failure_code = 'PRE_REPORT_BOOKING' AND EXCLUDED.status = 'active' THEN NULL
          WHEN EXCLUDED.status = 'cancelled' THEN NULL
          ELSE price_watches.failure_code
        END,
        failure_reason = CASE
          WHEN EXCLUDED.failure_reason IS NOT NULL THEN EXCLUDED.failure_reason
          WHEN price_watches.failure_code = 'PRE_REPORT_BOOKING' AND EXCLUDED.status = 'active' THEN NULL
          WHEN EXCLUDED.status = 'cancelled' THEN NULL
          ELSE price_watches.failure_reason
        END,
        review_verdict = CASE
          WHEN price_watches.booked_amount IS DISTINCT FROM EXCLUDED.booked_amount THEN NULL
          ELSE price_watches.review_verdict
        END,
        source_file = EXCLUDED.source_file,
        updated_at = NOW()
      `,
      params
    );
    watchUpserts += res.rowCount || 0;
  }
  return watchUpserts;
}

export async function importTransactionReportCsv(client, csvText, sourceFile = "upload.csv") {
  const rows = csvToObjects(csvText);
  if (rows.length === 0) {
    throw new Error(`No data rows found in ${sourceFile}`);
  }
  const firstRow = rows[0];
  if (!("RecordLocator" in firstRow) || !("First Leg" in firstRow)) {
    throw new Error("CSV is missing required IndiGo Transaction Report columns (RecordLocator, First Leg).");
  }

  const occCounts = new Map();
  const txById = new Map();
  const touchedPnrSet = new Set();

  for (let idx = 0; idx < rows.length; idx++) {
    const r = rows[idx];
    const pnr = String(r.RecordLocator ?? "").trim().toUpperCase();
    if (!pnr) continue;
    touchedPnrSet.add(pnr);

    // Key by business fields + intra-file occurrence count (NOT CSV line index) so
    // re-importing overlapping date ranges never duplicates identical ledger rows.
    const sig = JSON.stringify([
      pnr,
      r["Transaction Date"],
      r.PaymentDtm,
      r.BookingDate,
      r.PaymentNumber,
      r.PaymentAmount,
      r.Total,
      r.BaseFare,
      r["First Leg"],
      r["First Leg Dep Date"],
    ]);
    const occInFile = occCounts.get(sig) || 0;
    occCounts.set(sig, occInFile + 1);

    const rowId = crypto
      .createHash("sha256")
      .update(`${sig}|${occInFile}`)
      .digest("hex")
      .slice(0, 24);

    txById.set(rowId, [
      rowId,
      sourceFile,
      r["Transaction Date"] || null,
      r.PaymentDtm || null,
      r.BookingDate || null,
      pnr,
      r.PaymentMethodCode || null,
      Math.trunc(toNum(r.PaymentNumber)),
      toNum(r.PaymentAmount),
      r.PaymentStatus || null,
      r.BookingPromoCode || null,
      r.ProductClass || null,
      Math.max(1, Math.trunc(toNum(r.PaxCount) || 1)),
      r.Name1 || null,
      r.EmailAddress || null,
      r.HomePhone || null,
      r.CurrencyCode || "INR",
      toNum(r.Total),
      toNum(r.BaseFare),
      toNum(r.OtherFeeTotal),
      toNum(r.OtherSSRTotal),
      r["First Leg"] || null,
      r["First Leg Flight No"] || null,
      r["First Leg Dep Date"] || null,
      r["Second Leg"] || null,
      r["Second Leg Flight No"] || null,
      r["Second Leg Dep Date"] || null,
      r["Third Leg"] || null,
      r["Third Leg Flight No"] || null,
      r["Third Leg Dep Date"] || null,
      JSON.stringify(r),
    ]);
  }

  const touchedPnrs = Array.from(touchedPnrSet);
  const txRecords = Array.from(txById.values());
  const CHUNK_SIZE = 100;

  await client.query("BEGIN");
  try {
    let rawInserted = 0;
    for (let start = 0; start < txRecords.length; start += CHUNK_SIZE) {
      const chunk = txRecords.slice(start, start + CHUNK_SIZE);
      const params = [];
      const valuesSql = chunk
        .map((row) => {
          const base = params.length;
          params.push(...row);
          const placeholders = row.map((_, idx) =>
            idx === 30 ? `$${base + idx + 1}::jsonb` : `$${base + idx + 1}`
          );
          return `(${placeholders.join(", ")})`;
        })
        .join(", ");

      const res = await client.query(
        `
        INSERT INTO transaction_report_rows (
          id, source_file, transaction_date, payment_dtm, booking_date, pnr,
          payment_method_code, payment_number, payment_amount, payment_status,
          promo_code, product_class, pax_count, passenger_name, email, phone,
          currency, total_fare, base_fare, other_fee_total, other_ssr_total,
          first_leg, first_leg_flight_no, first_leg_dep_date,
          second_leg, second_leg_flight_no, second_leg_dep_date,
          third_leg, third_leg_flight_no, third_leg_dep_date,
          raw_data
        ) VALUES ${valuesSql}
        ON CONFLICT (id) DO UPDATE SET
          source_file = EXCLUDED.source_file,
          raw_data = EXCLUDED.raw_data,
          imported_at = NOW()
        `,
        params
      );
      rawInserted += res.rowCount || 0;
    }

    // Merge all stored historical rows in Neon for every touched PNR so partial or
    // monthly CSV uploads (e.g. Jul + Aug + ... + Dec) never lose earlier Payment 1 rows.
    const mergedByPnr = new Map();
    if (touchedPnrs.length > 0) {
      const histRes = await client.query(
        `
        SELECT pnr, source_file, raw_data
        FROM transaction_report_rows
        WHERE pnr = ANY($1::text[])
        `,
        [touchedPnrs]
      );
      for (const hr of histRes.rows) {
        const pnr = String(hr.pnr || "").trim().toUpperCase();
        if (!pnr || !hr.raw_data) continue;
        const rowObj = { ...hr.raw_data, _sourceFile: hr.source_file || sourceFile };
        if (!mergedByPnr.has(pnr)) mergedByPnr.set(pnr, []);
        mergedByPnr.get(pnr).push(rowObj);
      }
    }

    const watchRecords = buildWatchesForPnrMap(mergedByPnr, sourceFile);

    // Web check-in opens at 48 hours before departure; drop any watches inside that window.
    await client.query("DELETE FROM price_watches WHERE depart_at <= NOW() + INTERVAL '48 hours'");

    const watchUpserts = await upsertWatchRecords(client, watchRecords);

    await client.query("COMMIT");

    const countsRes = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM transaction_report_rows) AS total_tx_rows,
        (SELECT COUNT(*)::int FROM price_watches) AS total_watches
    `);
    const breakdownRes = await client.query(`
      SELECT status, COUNT(*)::int AS count
      FROM price_watches
      GROUP BY status
      ORDER BY count DESC
    `);

    return {
      sourceFile,
      rawUpserted: rawInserted,
      uniquePnrsInFile: touchedPnrs.length,
      watchJourneysUpserted: watchUpserts,
      dbTotals: countsRes.rows[0],
      watchStatusBreakdown: breakdownRes.rows,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}
