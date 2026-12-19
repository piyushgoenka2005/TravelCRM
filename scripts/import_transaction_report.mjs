import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPool } from "../server/db.mjs";
import { importTransactionReportCsv } from "../server/importer.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

async function main() {
  const csvArg = process.argv[2];
  if (!csvArg) {
    throw new Error("Usage: node scripts/import_transaction_report.mjs <path-to-csv>");
  }
  const csvPath = path.resolve(ROOT_DIR, csvArg);
  const csvText = fs.readFileSync(csvPath, "utf8");
  const pool = getPool();
  const client = await pool.connect();
  try {
    const summary = await importTransactionReportCsv(client, csvText, path.basename(csvPath));
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
