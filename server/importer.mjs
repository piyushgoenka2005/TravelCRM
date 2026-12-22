import crypto from "node:crypto";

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
  `);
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

  await client.query("BEGIN");
  try {
    await ensureSchema(client);

    let rawInserted = 0;
    for (let idx = 0; idx < rows.length; idx++) {
      const r = rows[idx];
      const pnr = String(r.RecordLocator ?? "").trim().toUpperCase();
      if (!pnr) continue;

      const rowId = crypto
        .createHash("sha256")
        .update(
          JSON.stringify([
            pnr,
            r["Transaction Date"],
            r.PaymentDtm,
            r.PaymentNumber,
            r.PaymentAmount,
            r.Total,
            idx,
          ])
        )
        .digest("hex")
        .slice(0, 24);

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
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10,
          $11, $12, $13, $14, $15, $16,
          $17, $18, $19, $20, $21,
          $22, $23, $24,
          $25, $26, $27,
          $28, $29, $30,
          $31::jsonb
        )
        ON CONFLICT (id) DO UPDATE SET
          source_file = EXCLUDED.source_file,
          raw_data = EXCLUDED.raw_data,
          imported_at = NOW()
        `,
        [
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
        ]
      );
      if (res.rowCount > 0) rawInserted++;
    }

    const byPnr = new Map();
    for (const r of rows) {
      const pnr = String(r.RecordLocator ?? "").trim().toUpperCase();
      if (!pnr) continue;
      if (!byPnr.has(pnr)) byPnr.set(pnr, []);
      byPnr.get(pnr).push(r);
    }

    const MIN_WATCH_LEAD_MS = 48 * 3600 * 1000;
    const now = new Date();
    const watchCutoffMs = now.getTime() + MIN_WATCH_LEAD_MS;
    let watchUpserts = 0;

    // Web check-in opens at 48 hours before departure; drop any watches inside that window.
    await client.query("DELETE FROM price_watches WHERE depart_at <= NOW() + INTERVAL '48 hours'");

    for (const [pnr, group] of byPnr.entries()) {
      const latest = group[group.length - 1];
      const paxCount = Math.max(1, Math.trunc(toNum(latest.PaxCount) || 1));
      const paySum = group.reduce((acc, r) => acc + toNum(r.PaymentAmount), 0);
      const hasNonZeroPayment = group.some((r) => toNum(r.PaymentAmount) !== 0);
      const totalSum = group.reduce((acc, r) => acc + toNum(r.Total), 0);
      const baseSum = group.reduce((acc, r) => acc + toNum(r.BaseFare), 0);
      const netPaidInr = hasNonZeroPayment ? paySum : totalSum;

      const productClasses = String(latest.ProductClass ?? "")
        .split("/")
        .map((s) => s.trim())
        .filter(Boolean);
      const promoRaw = String(latest.BookingPromoCode ?? "").trim();
      const promoUpper = promoRaw ? promoRaw.toUpperCase() : null;

      const hasInitialBookingRow = group.some(
        (r) => Math.trunc(toNum(r.PaymentNumber)) <= 1 && toNum(r.BaseFare) > 0
      );

      const journeys = buildJourneys(latest, productClasses);
      const journeyShareCount = Math.max(1, journeys.length);
      const isEstimated = journeyShareCount > 1 || !hasInitialBookingRow || baseSum <= 0;

      for (let jIdx = 0; jIdx < journeys.length; jIdx++) {
        const j = journeys[jIdx];
        if (j.departAt.getTime() <= watchCutoffMs) {
          continue;
        }
        const watchId = `${pnr}_${jIdx}`;
        let status = "active";
        if (netPaidInr <= 0) {
          status = "cancelled";
        } else if (baseSum <= 0) {
          status = "ancillary_only";
        } else if (j.departAt.getTime() <= now.getTime()) {
          status = "flown";
        }

        const perPaxInr =
          netPaidInr > 0 ? netPaidInr / (paxCount * journeyShareCount) : 0;
        const bookedAmountMinor = Math.max(0, Math.round(perPaxInr * 100));

        await client.query(
          `
          INSERT INTO price_watches (
            id, tenant_id, booking_id, booking_ref, service_type, supplier_code,
            pnr, passenger_name, passenger_last_name, flight_number,
            origin, destination, depart_at, cabin_class, corporate_code,
            is_corporate, pax_count, product_class, booked_fare_estimated,
            booked_amount, net_paid_inr, base_fare_inr, currency, status, source_file
          ) VALUES (
            $1, 'default_agency', $2, $3, 'flight', 'indigo_6e',
            $4, $5, $6, $7,
            $8, $9, $10, 'Economy', $11,
            $12, $13, $14, $15,
            $16, $17, $18, $19, $20, $21
          )
          ON CONFLICT (id) DO UPDATE SET
            passenger_name = EXCLUDED.passenger_name,
            passenger_last_name = EXCLUDED.passenger_last_name,
            flight_number = EXCLUDED.flight_number,
            origin = EXCLUDED.origin,
            destination = EXCLUDED.destination,
            depart_at = EXCLUDED.depart_at,
            corporate_code = EXCLUDED.corporate_code,
            is_corporate = EXCLUDED.is_corporate,
            pax_count = EXCLUDED.pax_count,
            product_class = EXCLUDED.product_class,
            booked_fare_estimated = EXCLUDED.booked_fare_estimated,
            booked_amount = EXCLUDED.booked_amount,
            net_paid_inr = EXCLUDED.net_paid_inr,
            base_fare_inr = EXCLUDED.base_fare_inr,
            status = EXCLUDED.status,
            source_file = EXCLUDED.source_file,
            updated_at = NOW()
          `,
          [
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
            promoUpper,
            Boolean(promoUpper),
            paxCount,
            j.productClass,
            isEstimated,
            bookedAmountMinor,
            netPaidInr,
            baseSum,
            latest.CurrencyCode || "INR",
            status,
            sourceFile,
          ]
        );
        watchUpserts++;
      }
    }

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
      uniquePnrsInFile: byPnr.size,
      watchJourneysUpserted: watchUpserts,
      dbTotals: countsRes.rows[0],
      watchStatusBreakdown: breakdownRes.rows,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}
