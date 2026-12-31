import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

let envCache = null;

function readDotEnv() {
  if (envCache) return envCache;
  const map = {};
  const envPath = path.join(ROOT_DIR, ".env");
  if (fs.existsSync(envPath)) {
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
      map[key] = val;
    }
  }
  envCache = map;
  return map;
}

export function getEnv(key, fallback = "") {
  const live = process.env[key];
  if (live !== undefined && live.trim() !== "") return live.trim();
  const fromFile = readDotEnv()[key];
  if (fromFile !== undefined && fromFile.trim() !== "") return fromFile.trim();
  return fallback;
}

export function loadDatabaseUrl() {
  const url = getEnv("DATABASE_URL");
  if (!url) {
    throw new Error("Missing .env file or DATABASE_URL environment variable.");
  }
  return url;
}

function deriveEncryptionKey() {
  const raw = getEnv("APP_ENCRYPTION_KEY", "travel-watch-dev-encryption-key");
  return crypto.createHash("sha256").update(raw, "utf8").digest();
}

export function encryptSecret(plaintext) {
  const key = deriveEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(String(plaintext), "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString("base64")}.${tag.toString("base64")}.${encrypted.toString("base64")}`;
}

export function decryptSecret(token) {
  if (!token || !String(token).startsWith("v1.")) return "";
  const parts = String(token).split(".");
  if (parts.length !== 4) {
    throw new Error("Malformed encrypted secret.");
  }
  const key = deriveEncryptionKey();
  const iv = Buffer.from(parts[1], "base64");
  const tag = Buffer.from(parts[2], "base64");
  const payload = Buffer.from(parts[3], "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(payload), decipher.final()]).toString("utf8");
}

export function maskProxyUrl(rawProxy) {
  const text = String(rawProxy || "").trim();
  if (!text) return null;
  try {
    const u = new URL(text);
    const hostPort = u.port ? `${u.hostname}:${u.port}` : u.hostname;
    return `${u.protocol}//${hostPort}`;
  } catch {
    return "Configured";
  }
}

let sharedPool = null;

export function getPool() {
  if (!sharedPool) {
    const rawUrl = loadDatabaseUrl();
    const connectionString = rawUrl.includes("sslmode=require")
      ? rawUrl.replace("sslmode=require", "sslmode=verify-full")
      : rawUrl;
    sharedPool = new Pool({
      connectionString,
      max: 10,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 30000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
    });
    sharedPool.on("error", (err) => {
      console.warn("[Neon Pool Idle Error]", err?.message || err);
    });
  }
  return sharedPool;
}
