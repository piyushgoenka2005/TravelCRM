import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decryptSecret, encryptSecret } from "./db.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TEMPLATE_DIR = path.resolve(__dirname, "..", ".playwright_profiles", "search_templates");

export const INDIGO_WHITELISTED_ORIGINS = [
  "https://access.goindigo.in",
  "https://www.goindigo.in",
  "https://api-6epartner-prod.goindigo.in",
  "https://api-prod-skyplus.goindigo.in",
  "https://api-prod-itinerary-skyplus6e.goindigo.in",
];

const BLOCK_TEXT_MARKERS = [
  "access denied",
  "your access has been restricted",
  "permission denied",
  "you don't have permission to access",
  "reference #18.",
];

const SECRET_HEADER_KEYS = new Set([
  "authorization",
  "cookie",
  "user_key",
  "x-api-key",
  "ocp-apim-subscription-key",
]);

export function isWhitelistedIndigoUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const origin = `${parsed.protocol}//${parsed.host}`.toLowerCase();
    return INDIGO_WHITELISTED_ORIGINS.includes(origin);
  } catch {
    return false;
  }
}

export function isSearchApiUrl(rawUrl) {
  const low = String(rawUrl || "").toLowerCase();
  if (!isWhitelistedIndigoUrl(low)) return false;
  return (
    low.includes("/flightsearch/") ||
    low.includes("/search/availability") ||
    low.includes("lowfare")
  );
}

export function detectBlockMarker(text) {
  const low = String(text || "").toLowerCase();
  return BLOCK_TEXT_MARKERS.find((marker) => low.includes(marker)) || null;
}

export class CircuitOpenError extends Error {
  constructor(message, remainingSeconds = 300) {
    super(message);
    this.name = "CircuitOpenError";
    this.remainingSeconds = remainingSeconds;
  }
}

export class PortalSessionExpiredError extends Error {
  constructor(message = "IndiGo search session expired. Verify OTP in Suppliers.") {
    super(message);
    this.name = "PortalSessionExpiredError";
  }
}

const BACKOFF_MS = [5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000];

class IndiGoCircuitBreaker {
  constructor() {
    this.consecutiveTrips = 0;
    this.cooldownUntilMs = 0;
    this.lastReason = null;
  }

  get state() {
    if (Date.now() < this.cooldownUntilMs) return "open";
    return "closed";
  }

  remainingMs() {
    return Math.max(0, this.cooldownUntilMs - Date.now());
  }

  assertClosed() {
    const rem = this.remainingMs();
    if (rem > 0) {
      const mins = Math.max(1, Math.ceil(rem / 60000));
      throw new CircuitOpenError(
        `IndiGo cooldown active (${mins} min remaining): ${this.lastReason || "rate limit protection"}`,
        Math.ceil(rem / 1000)
      );
    }
  }

  trip(reason) {
    const idx = Math.min(this.consecutiveTrips, BACKOFF_MS.length - 1);
    const waitMs = BACKOFF_MS[idx];
    this.consecutiveTrips += 1;
    this.cooldownUntilMs = Date.now() + waitMs;
    this.lastReason = reason;
    const mins = Math.round(waitMs / 60000);
    return mins;
  }

  recordSuccess() {
    this.consecutiveTrips = 0;
    this.cooldownUntilMs = 0;
    this.lastReason = null;
  }

  resetManual() {
    this.recordSuccess();
  }

  snapshot() {
    return {
      state: this.state,
      status_label: this.state === "open" ? "rate_limited" : "closed",
      consecutive_trips: this.consecutiveTrips,
      cooldown_until: this.cooldownUntilMs ? new Date(this.cooldownUntilMs).toISOString() : null,
      remaining_cooldown_ms: this.remainingMs(),
      last_reason: this.lastReason,
    };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

class SerializedRateLimiter {
  constructor({ maxPerMinute = 3, maxPerHour = 60, minGapMs = 9000, maxGapMs = 13000 } = {}) {
    this.maxPerMinute = maxPerMinute;
    this.maxPerHour = maxPerHour;
    this.minGapMs = minGapMs;
    this.maxGapMs = maxGapMs;
    this.queue = [];
    this.active = false;
    this.lastCompletedMs = 0;
    this.timestamps = [];
  }

  _prune() {
    const cutoff = Date.now() - 3600 * 1000;
    while (this.timestamps.length > 0 && this.timestamps[0] < cutoff) {
      this.timestamps.shift();
    }
  }

  async _waitWindow() {
    this._prune();
    const now = Date.now();

    if (this.lastCompletedMs > 0) {
      const gap = randomInt(this.minGapMs, this.maxGapMs) + randomInt(500, 1500);
      const waitGap = this.lastCompletedMs + gap - now;
      if (waitGap > 0) await sleep(waitGap);
    }

    this._prune();
    const minCutoff = Date.now() - 60 * 1000;
    const lastMinute = this.timestamps.filter((t) => t >= minCutoff);
    if (lastMinute.length >= this.maxPerMinute) {
      const waitMin = lastMinute[0] + 60 * 1000 - Date.now() + 250;
      if (waitMin > 0) await sleep(waitMin);
    }
  }

  run(fn, { priority = 0, applyPacing = true } = {}) {
    return new Promise((resolve, reject) => {
      const entry = { fn, priority, applyPacing, resolve, reject };
      if (priority === 0) {
        const bgIdx = this.queue.findIndex((item) => item.priority > 0);
        if (bgIdx === -1) this.queue.push(entry);
        else this.queue.splice(bgIdx, 0, entry);
      } else {
        this.queue.push(entry);
      }
      void this._drain();
    });
  }

  async _drain() {
    if (this.active) return;
    this.active = true;
    try {
      while (this.queue.length > 0) {
        const item = this.queue.shift();
        try {
          if (item.applyPacing) {
            await this._waitWindow();
          }
          this.timestamps.push(Date.now());
          const result = await item.fn();
          this.lastCompletedMs = Date.now();
          item.resolve(result);
        } catch (err) {
          this.lastCompletedMs = Date.now();
          item.reject(err);
        }
      }
    } finally {
      this.active = false;
    }
  }

  snapshot() {
    this._prune();
    const minCutoff = Date.now() - 60 * 1000;
    return {
      concurrency: 1,
      active: this.active,
      queued_live: this.queue.filter((i) => i.priority === 0).length,
      queued_background: this.queue.filter((i) => i.priority > 0).length,
      requests_last_minute: this.timestamps.filter((t) => t >= minCutoff).length,
      max_per_minute: this.maxPerMinute,
      requests_last_hour: this.timestamps.length,
      max_per_hour: this.maxPerHour,
    };
  }
}

class SingleFlightLock {
  constructor() {
    this._tail = Promise.resolve();
  }

  async acquire(fn) {
    const prev = this._tail;
    let release;
    this._tail = new Promise((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export const indigoGuard = {
  circuitBreaker: new IndiGoCircuitBreaker(),
  rateLimiter: new SerializedRateLimiter(),
  authLock: new SingleFlightLock(),
  liveRuntimeHeaders: new Map(), // host -> { [header]: value }
};

export function sanitizeHeadersForDisk(headers = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(headers)) {
    const low = k.toLowerCase();
    clean[k] = SECRET_HEADER_KEYS.has(low) ? "<redacted>" : String(v ?? "");
  }
  return clean;
}

export function saveSearchTemplate(host, template, rawHeaders = {}) {
  try {
    fs.mkdirSync(TEMPLATE_DIR, { recursive: true });
    const sanitized = {
      ...template,
      headers: sanitizeHeadersForDisk(template.headers || rawHeaders),
      captured_at: new Date().toISOString(),
    };
    fs.writeFileSync(
      path.join(TEMPLATE_DIR, `${host}.json`),
      JSON.stringify(sanitized, null, 2),
      "utf8"
    );
    const liveMap = {};
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (v) liveMap[k] = String(v);
    }
    indigoGuard.liveRuntimeHeaders.set(host, liveMap);
    if (Object.keys(liveMap).length > 0) {
      fs.writeFileSync(
        path.join(TEMPLATE_DIR, `${host}.runtime.enc`),
        encryptSecret(JSON.stringify(liveMap)),
        "utf8"
      );
    }
  } catch {
    // Non-fatal cache write failure
  }
}

export function loadSearchTemplate(host) {
  try {
    const file = path.join(TEMPLATE_DIR, `${host}.json`);
    if (!fs.existsSync(file)) return null;
    if (!indigoGuard.liveRuntimeHeaders.has(host)) {
      const encPath = path.join(TEMPLATE_DIR, `${host}.runtime.enc`);
      if (fs.existsSync(encPath)) {
        try {
          const decrypted = decryptSecret(fs.readFileSync(encPath, "utf8"));
          const parsedHeaders = JSON.parse(decrypted);
          if (parsedHeaders && typeof parsedHeaders === "object") {
            indigoGuard.liveRuntimeHeaders.set(host, parsedHeaders);
          }
        } catch {
          // Ignore corrupted/stale encrypted header cache
        }
      }
    }
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}
