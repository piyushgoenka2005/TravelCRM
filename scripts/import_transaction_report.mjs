import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPool } from "../server/db.mjs";
import { ensureSchema, importTransactionReportCsv } from "../server/importer.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

const REPORT_MONTHS = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

function parseReportStartMs(filename) {
  const m = path.basename(filename).match(/_(\d{2})([A-Za-z]{3})(\d{4})_/);
  if (!m) return 0;
  const month = REPORT_MONTHS[m[2].toLowerCase()];
  if (month === undefined) return 0;
  return Date.UTC(Number(m[3]), month, Number(m[1]));
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    throw new Error(
      "Usage: node scripts/import_transaction_report.mjs --all | <csv1> [<csv2> ...]"
    );
  }

  let csvPaths = [];
  if (args.includes("--all")) {
    csvPaths = fs
      .readdirSync(ROOT_DIR)
      .filter((f) => /^TransactionReport_All_.*\.csv$/i.test(f))
      .map((f) => path.join(ROOT_DIR, f))
      .sort((a, b) => parseReportStartMs(a) - parseReportStartMs(b));
  } else {
    csvPaths = args.map((arg) => path.resolve(ROOT_DIR, arg));
  }

  if (csvPaths.length === 0) {
    throw new Error("No Transaction Report CSV files found.");
  }

  const pool = getPool();
  const client = await pool.connect();
  try {
    await ensureSchema(client);
    const results = [];
    for (const csvPath of csvPaths) {
      const csvText = fs.readFileSync(csvPath, "utf8");
      const summary = await importTransactionReportCsv(
        client,
        csvText,
        path.basename(csvPath)
      );
      results.push(summary);
    }
    console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
