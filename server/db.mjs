import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

export function loadDatabaseUrl() {
  if (process.env.DATABASE_URL?.trim()) return process.env.DATABASE_URL.trim();
  const envPath = path.join(ROOT_DIR, ".env");
  if (!fs.existsSync(envPath)) {
    throw new Error("Missing .env file and DATABASE_URL environment variable.");
  }
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key === "DATABASE_URL" && val) return val;
  }
  throw new Error("DATABASE_URL not found in .env");
}

let sharedPool = null;

export function getPool() {
  if (!sharedPool) {
    const rawUrl = loadDatabaseUrl();
    // Use explicit verify-full when sslmode=require to match libpq/pg-connection-string semantics cleanly.
    const connectionString = rawUrl.includes("sslmode=require")
      ? rawUrl.replace("sslmode=require", "sslmode=verify-full")
      : rawUrl;
    sharedPool = new Pool({
      connectionString,
      max: 5,
      idleTimeoutMillis: 30000,
    });
  }
  return sharedPool;
}
