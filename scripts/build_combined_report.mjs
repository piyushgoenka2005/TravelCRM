import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sortPnrLedgerRows, toNumericAmount } from "../server/fareCalculator.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

function parseCsvMatrix(text) {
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
    if (ch === '"') inQuotes = true;
    else if (ch === ",") {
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

function escapeCsvCell(val) {
  const s = String(val ?? "");
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

const REPORT_MONTHS = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

function parseReportStartMs(filename) {
  const m = path.basename(filename).match(/_(\d{2})([A-Za-z]{3})(\d{4})_/);
  if (!m) return 0;
  const month = REPORT_MONTHS[m[2].toLowerCase()];
  if (month === undefined) return 0;
  return Date.UTC(Number(m[3]), month, Number(m[1]));
}

export function buildCombinedCsv(outFileName = "TransactionReport_Combined_Jul2026_Dec2026.csv") {
  const files = fs
    .readdirSync(ROOT_DIR)
    .filter((f) => /^TransactionReport_All_.*\.csv$/i.test(f))
    .sort((a, b) => parseReportStartMs(a) - parseReportStartMs(b));

  if (files.length === 0) {
    throw new Error("No monthly TransactionReport_All_*.csv files found.");
  }

  // Prefer column ordering from the widest/latest monthly report (Dec has 97 columns),
  // appending any extra columns seen in older files.
  const headerSet = [];
  const headerSeen = new Set();
  const parsedPerFile = files.map((f) => {
    const matrix = parseCsvMatrix(fs.readFileSync(path.join(ROOT_DIR, f), "utf8"));
    return { file: f, headers: matrix[0].map((h) => h.trim()), rows: matrix.slice(1) };
  });

  const sortedByWidth = [...parsedPerFile].sort((a, b) => b.headers.length - a.headers.length);
  for (const p of sortedByWidth) {
    for (const h of p.headers) {
      if (h && !headerSeen.has(h)) {
        headerSeen.add(h);
        headerSet.push(h);
      }
    }
  }

  const allObjects = [];
  const seenRowSigs = new Set();
  for (const p of parsedPerFile) {
    const occCounts = new Map();
    for (const vals of p.rows) {
      const obj = {};
      for (let i = 0; i < p.headers.length; i++) {
        if (p.headers[i]) obj[p.headers[i]] = (vals[i] ?? "").trim();
      }
      const pnr = String(obj.RecordLocator ?? "").trim().toUpperCase();
      if (!pnr) continue;
      const baseSig = JSON.stringify([
        pnr,
        obj["Transaction Date"],
        obj.PaymentDtm,
        obj.BookingDate,
        obj.PaymentNumber,
        obj.PaymentAmount,
        obj.Total,
        obj.BaseFare,
        obj["First Leg"],
        obj["First Leg Dep Date"],
      ]);
      const occ = occCounts.get(baseSig) || 0;
      occCounts.set(baseSig, occ + 1);
      const uniqueSig = `${baseSig}|${occ}`;
      if (seenRowSigs.has(uniqueSig)) continue;
      seenRowSigs.add(uniqueSig);
      allObjects.push(obj);
    }
  }

  const sortedAll = sortPnrLedgerRows(allObjects);
  const lines = [headerSet.map(escapeCsvCell).join(",")];
  for (const obj of sortedAll) {
    lines.push(headerSet.map((h) => escapeCsvCell(obj[h] ?? "")).join(","));
  }

  const outPath = path.join(ROOT_DIR, outFileName);
  fs.writeFileSync(outPath, lines.join("\n"), "utf8");

  // Also summarize any Split-PNR settlement rows (Total=0, BaseFare=0, PaymentAmount < 0)
  const splitRows = sortedAll.filter(
    (r) =>
      Math.trunc(toNumericAmount(r.PaymentNumber)) >= 2 &&
      toNumericAmount(r.Total) === 0 &&
      toNumericAmount(r.BaseFare) === 0 &&
      toNumericAmount(r.PaymentAmount) < 0
  );

  return {
    sourceFiles: files,
    outFile: outFileName,
    totalColumns: headerSet.length,
    totalRows: sortedAll.length,
    splitSettlementCount: splitRows.length,
    splitPnrs: splitRows.map((r) => ({
      pnr: r.RecordLocator,
      payNum: r.PaymentNumber,
      payAmt: r.PaymentAmount,
      pax: r.PaxCount,
      dep: r["First Leg Dep Date"],
    })),
  };
}

if (process.argv[1] === __filename) {
  const summary = buildCombinedCsv(process.argv[2] || "TransactionReport_Combined_Jul2026_Dec2026.csv");
  console.log(JSON.stringify(summary, null, 2));
}
