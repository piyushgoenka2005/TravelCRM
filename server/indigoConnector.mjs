import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { getEnv } from "./db.mjs";
import { normalizeFlightNumber, parseDetailedFlightsFromPayload } from "./fareMatcher.mjs";
import {
  CircuitOpenError,
  PortalSessionExpiredError,
  detectBlockMarker,
  indigoGuard,
  isSearchApiUrl,
  loadSearchTemplate,
  refreshRuntimeHeaders,
  saveSearchTemplate,
} from "./indigoGuard.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROFILE_DIR = path.resolve(__dirname, "..", ".playwright_profiles", "search_pricing");

const PORTAL_LOGIN_URL = "https://access.goindigo.in/?linkNav=partner-login_header";
const PORTAL_HOME_URL = "https://access.goindigo.in/";
const PORTAL_HOST = "access.goindigo.in";

const LOGIN_USER_SELECTORS = [
  "input[placeholder*='User Id' i]",
  "input[placeholder*='User ID' i]",
  "input[name*='user' i]",
  "input[id*='user' i]",
  "input[type='email']",
  "input[autocomplete='username']",
];

const LOGIN_PASS_SELECTORS = [
  "input[placeholder*='Password' i]",
  "input[type='password']",
  "input[name*='pass' i]",
];

const OTP_INPUT_SELECTORS = [
  "input[placeholder*='OTP' i]",
  "input[name*='otp' i]",
  "input[id*='otp' i]",
  "input[aria-label*='otp' i]",
  "input[autocomplete='one-time-code']",
];

const FORBIDDEN_FETCH_HEADERS = new Set([
  "cookie",
  "host",
  "content-length",
  "origin",
  "referer",
  "user-agent",
  "sec-ch-ua",
  "sec-ch-ua-mobile",
  "sec-ch-ua-platform",
  "sec-fetch-dest",
  "sec-fetch-mode",
  "sec-fetch-site",
  "accept-encoding",
  "connection",
]);

function randRange(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function parseProxyConfig(rawProxyUrl) {
  const cleaned = String(rawProxyUrl || "").trim();
  if (!cleaned) return undefined;
  const parsed = new URL(cleaned);
  const cfg = { server: `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}` };
  if (parsed.username) cfg.username = decodeURIComponent(parsed.username);
  if (parsed.password) cfg.password = decodeURIComponent(parsed.password);
  return cfg;
}

async function humanType(locator, text) {
  await locator.click({ timeout: 5000 }).catch(() => {});
  await locator.fill("", { timeout: 3000 }).catch(() => {});
  await locator.pressSequentially(String(text), { delay: randRange(65, 130) });
}

async function firstVisible(page, selectors, timeoutMs = 1500) {
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    try {
      await loc.waitFor({ state: "visible", timeout: timeoutMs });
      return loc;
    } catch {
      // Try next selector
    }
  }
  return null;
}

async function clearAkamaiCookies(page) {
  try {
    const ctx = page.context();
    const cookies = await ctx.cookies();
    const keep = cookies.filter(
      (c) => !["_abck", "bm_sz", "ak_bmsc", "bm_sv", "bm_mi"].includes(c.name)
    );
    if (keep.length !== cookies.length) {
      await ctx.clearCookies();
      if (keep.length > 0) await ctx.addCookies(keep);
    }
  } catch {
    // Ignore cookie clear errors
  }
}

async function gotoResilient(page, url, timeout = 30000) {
  try {
    return await page.goto(url, { waitUntil: "domcontentloaded", timeout });
  } catch (err) {
    const msg = String(err?.message || err || "").toLowerCase();
    if (msg.includes("interrupted by another navigation")) {
      await page.waitForLoadState("domcontentloaded", { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(600);
      return null;
    }
    if (msg.includes("err_http2_protocol_error")) {
      await clearAkamaiCookies(page);
      return await page.goto(url, { waitUntil: "domcontentloaded", timeout });
    }
    throw err;
  }
}

async function assertPageNotBlocked(page) {
  try {
    const text = await page.evaluate(() => (document.body?.innerText || "").slice(0, 1800));
    const marker = detectBlockMarker(text);
    if (marker) {
      const mins = indigoGuard.circuitBreaker.trip(
        `IndiGo WAF returned "${marker}"`
      );
      throw new CircuitOpenError(
        `IndiGo access restricted ("${marker}"). Cooldown active for ${mins} min.`,
        mins * 60
      );
    }
  } catch (err) {
    if (err instanceof CircuitOpenError) throw err;
  }
}

async function extractStorageMap(page) {
  try {
    return await page.evaluate(() => {
      const out = {};
      for (const store of [window.localStorage, window.sessionStorage]) {
        try {
          for (let i = 0; i < store.length; i++) {
            const k = store.key(i);
            if (k) out[k] = store.getItem(k) || "";
          }
        } catch {}
      }
      return out;
    });
  } catch {
    return {};
  }
}

function findTokenInBlob(blob) {
  if (!blob) return null;
  const direct = String(blob).match(/eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,}/);
  if (direct) return direct[0];
  try {
    const obj = JSON.parse(blob);
    if (obj && typeof obj === "object") {
      for (const val of Object.values(obj)) {
        const hit = findTokenInBlob(typeof val === "string" ? val : JSON.stringify(val));
        if (hit) return hit;
      }
    }
  } catch {}
  return null;
}

function isNonAnonymousJwt(jwt) {
  try {
    const parts = String(jwt || "").replace(/^Bearer\s+/i, "").split(".");
    if (parts.length < 2) return false;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const jsonStr = JSON.stringify(payload).toLowerCase();
    return !jsonStr.includes("anonymous") && Boolean(payload.sub || payload.user || payload.email || payload.agentCode);
  } catch {
    return false;
  }
}

async function isPortalAuthenticated(page) {
  try {
    // If login or OTP inputs are visible, the user is definitely NOT signed in yet.
    const authInputVisible = await firstVisible(
      page,
      [...LOGIN_USER_SELECTORS, ...LOGIN_PASS_SELECTORS, ...OTP_INPUT_SELECTORS],
      300
    );
    if (authInputVisible) {
      return false;
    }

    const bodyText = await page.evaluate(() => (document.body?.innerText || "").slice(0, 2500));
    if (
      /Fund Upload/i.test(bodyText) ||
      /View GST Invoice/i.test(bodyText) ||
      /My profile/i.test(bodyText) ||
      /Log\s*out|Sign\s*out/i.test(bodyText)
    ) {
      return true;
    }
    const storageMap = await extractStorageMap(page);
    for (const [k, v] of Object.entries(storageMap)) {
      if (/token|bw_cntxt|auth|user/i.test(k)) {
        const tok = findTokenInBlob(v);
        if (tok && isNonAnonymousJwt(tok)) return true;
      }
    }
  } catch {
    // Ignore transient DOM evaluation error during navigation
  }
  return false;
}

async function exportSessionData(context, page) {
  const storageState = await context.storageState();
  const storageMap = await extractStorageMap(page);
  return JSON.stringify({
    saved_at: new Date().toISOString(),
    portal_url: page.url(),
    storageState,
    storageMap,
  });
}

async function restoreSessionData(context, page, sessionJson) {
  if (!sessionJson) return false;
  try {
    const parsed = JSON.parse(sessionJson);
    if (Array.isArray(parsed?.storageState?.cookies) && parsed.storageState.cookies.length > 0) {
      await context.addCookies(parsed.storageState.cookies);
    }
    if (parsed?.storageMap && typeof parsed.storageMap === "object") {
      await page.evaluate((entries) => {
        for (const [k, v] of Object.entries(entries)) {
          try {
            window.localStorage.setItem(k, String(v));
          } catch {}
        }
      }, parsed.storageMap);
    }
    return true;
  } catch {
    return false;
  }
}

function mutateSearchPayloadNode(node, { origin, destination, travelDate, corporateCode, passengerCount }) {
  if (Array.isArray(node)) {
    for (const item of node) {
      mutateSearchPayloadNode(item, { origin, destination, travelDate, corporateCode, passengerCount });
    }
    return;
  }
  if (!node || typeof node !== "object") return;

  if ("origin" in node && typeof node.origin === "string") node.origin = origin;
  if ("destination" in node && typeof node.destination === "string") node.destination = destination;
  if (Array.isArray(node.originStationCodes)) node.originStationCodes = [origin];
  if (Array.isArray(node.destinationStationCodes)) node.destinationStationCodes = [destination];
  if ("originStationCode" in node && typeof node.originStationCode === "string") node.originStationCode = origin;
  if ("destinationStationCode" in node && typeof node.destinationStationCode === "string") node.destinationStationCode = destination;
  if ("departureDate" in node && typeof node.departureDate === "string") node.departureDate = travelDate;
  if ("beginDate" in node && typeof node.beginDate === "string") node.beginDate = travelDate;
  if ("endDate" in node && typeof node.endDate === "string") node.endDate = travelDate;

  if (Array.isArray(node.types)) {
    for (const t of node.types) {
      if (t && typeof t === "object" && String(t.type || "").toUpperCase() === "ADT") {
        t.count = passengerCount;
      }
    }
  }
  if ("promoCode" in node) {
    node.promoCode = corporateCode || "";
  }
  if ("promotionCode" in node) {
    node.promotionCode = corporateCode || "";
  }

  for (const val of Object.values(node)) {
    if (val && typeof val === "object") {
      mutateSearchPayloadNode(val, { origin, destination, travelDate, corporateCode, passengerCount });
    }
  }
}

export function buildFetchInPageRequest(pageStorageMap, template, params) {
  if (!template?.url || !template?.body || typeof template.body !== "object") return null;
  const runtimeHeaders = indigoGuard.liveRuntimeHeaders.get(PORTAL_HOST) || {};
  const headers = { "content-type": "application/json", accept: "application/json" };
  const missingRequired = new Set();

  for (const source of [template.headers || {}, runtimeHeaders]) {
    for (const [k, v] of Object.entries(source)) {
      const low = k.toLowerCase();
      const val = String(v ?? "");
      if (FORBIDDEN_FETCH_HEADERS.has(low)) continue;
      if (val === "<redacted>") {
        missingRequired.add(low);
        continue;
      }
      if (val) {
        headers[k] = val;
        missingRequired.delete(low);
      }
    }
  }

  for (const keyNeeded of ["authorization", "user_key", "x-api-key"]) {
    if (missingRequired.has(keyNeeded) && !Object.keys(headers).some((k) => k.toLowerCase() === keyNeeded)) {
      for (const [k, v] of Object.entries(pageStorageMap)) {
        if (keyNeeded === "authorization" && /bw_cntxt|token|auth|user/i.test(k)) {
          const tok = findTokenInBlob(v);
          if (tok) {
            headers.authorization = tok.toLowerCase().startsWith("bearer ") ? tok : `Bearer ${tok}`;
            missingRequired.delete("authorization");
            break;
          }
        } else if (keyNeeded !== "authorization" && k.toLowerCase().includes("user_key") && v) {
          headers[keyNeeded] = String(v);
          missingRequired.delete(keyNeeded);
          break;
        }
      }
    }
  }

  const presentLow = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
  for (const reqKey of missingRequired) {
    if (!presentLow.has(reqKey)) return null;
  }

  const payload = structuredClone(template.body);
  if (Array.isArray(payload.criteria) && payload.criteria.length > 1) {
    payload.criteria = [payload.criteria[0]];
  }
  mutateSearchPayloadNode(payload, params);
  return {
    url: template.url,
    method: String(template.method || "POST").toUpperCase(),
    headers,
    body: payload,
  };
}

function parseSearchOffers(payload, { origin, destination, corporateCode, cabin, passengerCount }) {
  const flights = parseDetailedFlightsFromPayload(payload, {
    origin: origin.toUpperCase(),
    destination: destination.toUpperCase(),
  });
  const offers = flights.map((fl) => {
    const lowest = fl.fares[0];
    return {
      vendor_code: "indigo",
      vendor_name: "IndiGo Search Portal",
      airline_code: "6E",
      airline_name: "IndiGo",
      flight_number: fl.flightNumber || "6E",
      origin: fl.origin,
      destination: fl.destination,
      departure_time: fl.departureRaw,
      arrival_time: fl.arrivalRaw,
      cabin: cabin || lowest.cabin || "Economy",
      fare_family: lowest.fareFamily,
      fare_basis: lowest.fareBasis,
      corporate_code: corporateCode || null,
      is_corporate: Boolean(corporateCode),
      baggage: "15 kg check-in / 7 kg cabin",
      refundable: null,
      base_fare: null,
      taxes: null,
      total_fare: lowest.totalFareInr,
      currency: "INR",
      offer_ref: `${fl.flightNumber}-${fl.origin}-${fl.destination}-${lowest.productClass || "STD"}`,
      comparison_status: passengerCount === 1 ? "comparable" : "incomplete",
    };
  });
  offers.sort((a, b) => a.total_fare - b.total_fare);
  return offers;
}

export function extractBookingUpdateFromPayload(payload, targetPnr = "") {
  if (!payload || typeof payload !== "object") return null;
  const booking = payload?.data?.booking || payload?.booking || payload?.data || payload;
  if (!booking || typeof booking !== "object") return null;

  const pnr = String(
    booking.recordLocator || booking.pnr || payload?.recordLocator || ""
  )
    .trim()
    .toUpperCase();
  if (targetPnr && pnr && pnr !== String(targetPnr).trim().toUpperCase()) {
    return null;
  }

  const rawStatus = String(
    booking.bookingStatus ?? booking.status ?? booking.info?.status ?? ""
  )
    .trim()
    .toUpperCase();
  const isCancelled = rawStatus.includes("CANCEL");

  const rawJourneys = Array.isArray(booking.journeys)
    ? booking.journeys
    : Array.isArray(booking.itinerary?.journeys)
      ? booking.itinerary.journeys
      : [];

  const journeys = rawJourneys
    .map((j) => {
      const segs = Array.isArray(j.segments) ? j.segments : [];
      const firstSeg = segs[0] || j;
      const lastSeg = segs[segs.length - 1] || j;
      const origin = String(
        j?.designator?.origin || firstSeg?.designator?.origin || j.origin || ""
      )
        .trim()
        .toUpperCase();
      const destination = String(
        j?.designator?.destination || lastSeg?.designator?.destination || j.destination || ""
      )
        .trim()
        .toUpperCase();
      const flightNumbers = segs
        .map((s) => {
          const c = s?.identifier?.carrierCode || s?.carrierCode || "6E";
          const n = s?.identifier?.identifier || s?.flightNumber || "";
          return n ? `${c}-${n}` : "";
        })
        .filter(Boolean);
      const flightNumber = normalizeFlightNumber(
        flightNumbers.join(" / ") || String(j.flightNumber || "")
      );
      const depRaw = String(
        j?.designator?.departure || firstSeg?.designator?.departure || j.std || ""
      ).trim();
      let departIso = null;
      if (depRaw) {
        const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(depRaw)
          ? `${depRaw}+05:30`
          : depRaw;
        const dt = new Date(normalized);
        if (!Number.isNaN(dt.getTime())) departIso = dt.toISOString();
      }
      return { origin, destination, flightNumber, departAt: departIso };
    })
    .filter((j) => j.origin && j.destination && j.departAt);

  const paxCount = Math.max(
    1,
    Array.isArray(booking.passengers)
      ? booking.passengers.length
      : Number(booking.passengerCount || 1) || 1
  );
  const totalAmountRaw = Number(
    booking.breakdown?.totalAmount ??
      booking.totals?.authorizedBalanceDue ??
      booking.totals?.totalAmount ??
      booking.totalFare ??
      0
  );

  const rawPassengers = Array.isArray(booking.passengers)
    ? booking.passengers
    : booking.passengers && typeof booking.passengers === "object"
      ? Object.values(booking.passengers)
      : [];
  const passengers = rawPassengers
    .map((p) => {
      const first = p?.name?.first || p?.firstName || "";
      const last = p?.name?.last || p?.lastName || "";
      const fullName = `${first} ${last}`.trim() || String(p?.fullName || "").trim();
      const seat =
        p?.seat ||
        p?.seatDesignator ||
        p?.seats?.[0]?.unitDesignator ||
        null;
      return fullName
        ? {
            name: fullName,
            seat: seat ? String(seat).trim().toUpperCase() : null,
            pax_type: String(p?.passengerTypeCode || p?.paxType || "ADT").toUpperCase(),
          }
        : null;
    })
    .filter(Boolean);

  if (!isCancelled && journeys.length === 0) return null;

  return {
    pnr: pnr || targetPnr,
    isCancelled,
    journeys,
    passengers,
    paxCount,
    totalFareInr: Number.isFinite(totalAmountRaw) && totalAmountRaw > 0 ? Math.round(totalAmountRaw) : null,
  };
}

class IndiGoConnectorManager {
  constructor() {
    this.context = null;
    this.page = null;
    this.proxyKey = "";
    this.pendingOtp = null; // { challengeId, expiresAt, loginId, otpEmail, page }
    this._lastRestoredSessionSig = "";
  }

  async _ensureBrowser(proxyUrl = "") {
    const nextProxyKey = String(proxyUrl || "").trim();
    if (this.context && this.proxyKey !== nextProxyKey) {
      await this.close();
    }
    if (this.context) {
      try {
        const pages = this.context.pages();
        const livePage = pages.find((p) => !p.isClosed());
        if (livePage) {
          this.page = livePage;
          return { context: this.context, page: this.page };
        }
      } catch {
        // Fall through to clean context reset
      }
      await this.close();
    }

    fs.mkdirSync(PROFILE_DIR, { recursive: true });
    const headless = getEnv("INDIGO_HEADLESS", "false").toLowerCase() === "true";
    const proxy = parseProxyConfig(nextProxyKey);

    const launchOpts = {
      headless,
      chromiumSandbox: true,
      viewport: { width: 1280, height: 840 },
      ignoreDefaultArgs: ["--enable-automation", "--no-sandbox"],
      args: ["--disable-blink-features=AutomationControlled"],
      ...(proxy ? { proxy } : {}),
    };

    const browserChannel = getEnv("INDIGO_BROWSER_CHANNEL", "chrome");
    const launchWithChannel = () =>
      chromium.launchPersistentContext(PROFILE_DIR, {
        ...launchOpts,
        ...(browserChannel ? { channel: browserChannel } : {}),
      });

    try {
      this.context = await launchWithChannel();
    } catch (err) {
      const msg = String(err?.message || err || "");
      if (msg.includes("ProcessSingleton") || msg.includes("already running") || msg.includes("Opening in existing browser session")) {
        // Wait briefly in case user just closed Chrome and SingletonLock is still releasing
        await new Promise((r) => setTimeout(r, 900));
        try {
          this.context = await launchWithChannel();
        } catch (retryErr) {
          const retryMsg = String(retryErr?.message || retryErr || "");
          if (retryMsg.includes("ProcessSingleton") || retryMsg.includes("already running") || retryMsg.includes("Opening in existing browser session")) {
            throw new Error(
              "An older IndiGo Chrome window is still open using the session profile. Close that Chrome window (or restart npm run dev) and try again."
            );
          }
          if (!browserChannel) throw retryErr;
          this.context = await chromium.launchPersistentContext(PROFILE_DIR, launchOpts);
        }
      } else {
        if (!browserChannel) throw err;
        this.context = await chromium.launchPersistentContext(PROFILE_DIR, launchOpts);
      }
    }

    this.context.on("close", () => {
      this.context = null;
      this.page = null;
      this.pendingOtp = null;
      this._lastRestoredSessionSig = "";
    });

    const pages = this.context.pages();
    this.page = pages[0] || (await this.context.newPage());
    this.proxyKey = nextProxyKey;

    this.page.on("response", async (resp) => {
      try {
        const req = resp.request();
        if (req.method() === "OPTIONS") return;
        const rUrl = resp.url();
        const lowUrl = rUrl.toLowerCase();
        if (!lowUrl.includes("api-6epartner-prod.goindigo.in") && !isSearchApiUrl(rUrl)) return;
        const status = resp.status();
        if (status === 403 || status === 429) {
          indigoGuard.circuitBreaker.trip(`IndiGo returned HTTP ${status}`);
          return;
        }
        if (status >= 200 && status < 300) {
          const headers = req.headers();
          refreshRuntimeHeaders(PORTAL_HOST, headers);
          if (!isSearchApiUrl(rUrl)) return;
          let postBody = null;
          try {
            postBody = JSON.parse(req.postData() || "null");
          } catch {}
          if (postBody && typeof postBody === "object") {
            saveSearchTemplate(
              PORTAL_HOST,
              {
                host: PORTAL_HOST,
                url: rUrl,
                method: req.method(),
                headers,
                body: postBody,
                response_status: status,
              },
              headers
            );
          }
        }
      } catch {
        // Non-fatal response listener guard
      }
    });

    return { context: this.context, page: this.page };
  }

  async close() {
    this.pendingOtp = null;
    this._lastRestoredSessionSig = "";
    if (this.context) {
      await this.context.close().catch(() => {});
    }
    this.context = null;
    this.page = null;
  }

  async _resetProfileDir() {
    await this.close();
    try {
      fs.rmSync(PROFILE_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
    } catch (err) {
      const msg = String(err?.message || err || "");
      if (/ebusy|eperm|eacces/i.test(msg)) {
        throw new Error(
          "An older IndiGo Chrome window is still holding the session profile. Close that Chrome window and try again."
        );
      }
    }
  }

  async _coldSettleIfNeeded(context, page) {
    const cookies = await context.cookies("https://access.goindigo.in");
    const hasAkamai = cookies.some((c) => c.name === "_abck" || c.name === "bm_sz");
    if (!hasAkamai) {
      await page.waitForTimeout(8000);
    } else {
      await page.waitForTimeout(1500);
    }
  }

  async startLogin({ loginId, password, otpEmail, proxyUrl, savedSessionJson }) {
    return indigoGuard.authLock.acquire(async () => {
      indigoGuard.circuitBreaker.assertClosed();
      let activeSavedSession = savedSessionJson || null;
      const nextProxyKey = String(proxyUrl || "").trim();

      for (let attempt = 0; attempt < 2; attempt++) {
        // Only wipe the profile directory when Chrome is NOT already open (cold start
        // without saved session) or when attempt 0 hit a poisoned session/v1/create block.
        // Keeping an already-open Chrome window avoids the open->close->reopen churn.
        const hasOpenSameProxy = Boolean(
          this.context &&
            this.page &&
            !this.page.isClosed() &&
            this.proxyKey === nextProxyKey
        );
        if (attempt > 0 || (!activeSavedSession && !hasOpenSameProxy)) {
          await this._resetProfileDir();
        }

        const { context, page } = await this._ensureBrowser(proxyUrl);

        const profileCookies = await context.cookies("https://access.goindigo.in").catch(() => []);
        if (activeSavedSession && profileCookies.length === 0) {
          await restoreSessionData(context, page, activeSavedSession);
        }

        if (hasOpenSameProxy && !activeSavedSession && attempt === 0) {
          // Clear stale B2B session cookies/storage in-place while preserving Akamai _abck/bm_sz
          try {
            const keepCookies = profileCookies.filter((c) =>
              ["_abck", "bm_sz", "ak_bmsc", "bm_sv", "bm_mi"].includes(c.name)
            );
            if (keepCookies.length !== profileCookies.length) {
              await context.clearCookies();
              if (keepCookies.length > 0) await context.addCookies(keepCookies);
            }
          } catch {}
        }

        const alreadyOnPortal = page.url().includes("access.goindigo.in");
        if (!alreadyOnPortal || attempt > 0 || !hasOpenSameProxy) {
          await gotoResilient(page, PORTAL_LOGIN_URL);
        } else {
          // Check if login form or authenticated view is already present before refreshing
          const hasFormOrAuth =
            (await firstVisible(page, LOGIN_USER_SELECTORS, 800)) ||
            (await isPortalAuthenticated(page));
          if (!hasFormOrAuth) {
            await gotoResilient(page, PORTAL_LOGIN_URL);
          }
        }
        await this._coldSettleIfNeeded(context, page);
        await assertPageNotBlocked(page);

        if (await isPortalAuthenticated(page)) {
          indigoGuard.circuitBreaker.recordSuccess();
          this.pendingOtp = null;
          return {
            status: "connected",
            sessionData: await exportSessionData(context, page),
          };
        }

        let userInput = await firstVisible(page, LOGIN_USER_SELECTORS, 4000);
        if (!userInput) {
          const loginTrigger = await firstVisible(
            page,
            ["button:has-text('Login')", "a:has-text('Login')", "text=/Partner Login/i"],
            2500
          );
          if (loginTrigger) {
            await loginTrigger.click({ timeout: 3000 }).catch(() => {});
            await page.waitForTimeout(1200);
            userInput = await firstVisible(page, LOGIN_USER_SELECTORS, 4000);
          }
        }

        if (!userInput) {
          if (await isPortalAuthenticated(page)) {
            indigoGuard.circuitBreaker.recordSuccess();
            return {
              status: "connected",
              sessionData: await exportSessionData(context, page),
            };
          }
          const preview = await page
            .evaluate(() => (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 220))
            .catch(() => "");
          throw new Error(
            `Could not locate IndiGo partner login form at ${page.url()}: ${preview}`
          );
        }

        const passInput = await firstVisible(page, LOGIN_PASS_SELECTORS, 4000);
        if (!passInput) {
          throw new Error("Could not locate IndiGo password field on login form.");
        }

        // Remove only expired app auth tokens while keeping Akamai _abck / bm_sz cookies intact
        await page
          .evaluate(() => {
            for (const key of ["bw_cntxt_val", "sessionStart", "aj12_lock"]) {
              try { window.localStorage.removeItem(key); } catch {}
            }
          })
          .catch(() => {});

        await humanType(userInput, loginId);
        await page.keyboard.press("Tab").catch(() => {});
        await page.waitForTimeout(randRange(200, 400));
        await humanType(passInput, password);
        await page.keyboard.press("Tab").catch(() => {});
        await page.waitForTimeout(randRange(350, 600));

        const submitBtn = await firstVisible(
          page,
          [
            ".popup-modal-with-content button[aria-label='Login'][aria-disabled='false']:not(.skyplus-button--disabled)",
            ".login-password_button button[aria-label='Login']:not(.skyplus-button--disabled)",
            ".popup-modal-with-content button[aria-label='Login']",
            "button[aria-label='Login']:not(.skyplus-button--disabled)",
            "button:has-text('Login'):not(.skyplus-button--disabled)",
          ],
          5000
        );
        if (!submitBtn) {
          throw new Error("Could not find enabled Login button on IndiGo portal.");
        }

        let authNetworkFired = false;
        let sessionCreateBlocked = false;
        let credentialFailureMessage = null;

        const trackAuthReq = (req) => {
          const u = req.url().toLowerCase();
          if (u.includes("goindigo.in") && (u.includes("login") || u.includes("otp") || u.includes("auth") || u.includes("token") || u.includes("session"))) {
            authNetworkFired = true;
          }
        };
        const trackAuthFail = (req) => {
          const u = req.url().toLowerCase();
          if (u.includes("session/v1/create") || u.includes("login")) {
            sessionCreateBlocked = true;
          }
        };
        const trackAuthRes = async (res) => {
          const u = res.url().toLowerCase();
          if (u.includes("session/v1/create") || u.includes("login")) {
            if (res.status() >= 400) {
              try {
                const txt = await res.text();
                const parsed = JSON.parse(txt);
                const code = String(parsed?.errors?.code || "");
                const msg = String(parsed?.errors?.message || "");
                if (code.includes("Credentials:Failed") || /invalid user|invalid password|incorrect/i.test(msg)) {
                  credentialFailureMessage = `IndiGo rejected credentials (${code || msg}). Verify Login ID and Password on Suppliers.`;
                }
              } catch {}
            }
          }
        };

        page.on("request", trackAuthReq);
        page.on("requestfailed", trackAuthFail);
        page.on("response", trackAuthRes);

        let shouldRetryClean = false;
        const otpRequestedAt = Date.now();
        try {
          await submitBtn.scrollIntoViewIfNeeded().catch(() => {});
          await submitBtn.click({ timeout: 5000 });
          await page.waitForTimeout(1800);

          if (!authNetworkFired && (await submitBtn.isVisible().catch(() => false))) {
            const box = await submitBtn.boundingBox().catch(() => null);
            if (box) {
              await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
            } else {
              await passInput.press("Enter").catch(() => {});
            }
          }

          const deadline = Date.now() + 20000;
          while (Date.now() < deadline) {
            await page.waitForTimeout(600);
            await assertPageNotBlocked(page);

            if (credentialFailureMessage) {
              throw new Error(credentialFailureMessage);
            }

            if (await isPortalAuthenticated(page)) {
              indigoGuard.circuitBreaker.recordSuccess();
              this.pendingOtp = null;
              return {
                status: "connected",
                sessionData: await exportSessionData(context, page),
              };
            }

            const otpBox = await firstVisible(page, OTP_INPUT_SELECTORS, 400);
            const splitOtpBoxes = await page.locator("input[maxlength='1']").count().catch(() => 0);
            const hasOtpHeading = await page
              .locator("text=/Enter OTP|Verify OTP|One Time Password|Verification Code/i")
              .first()
              .isVisible()
              .catch(() => false);

            if (otpBox || splitOtpBoxes >= 4 || hasOtpHeading) {
              const challengeId = crypto.randomUUID().slice(0, 12);
              const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
              this.pendingOtp = {
                challengeId,
                expiresAt,
                otpRequestedAt,
                loginId,
                otpEmail,
                page,
              };
              return {
                status: "awaiting_otp",
                challengeId,
                expiresAt,
                otpRequestedAt,
              };
            }

            const errMsg = await this._readVisibleLoginError(page);
            if (sessionCreateBlocked || (errMsg && /something went wrong|please try again/i.test(errMsg))) {
              if (attempt === 0) {
                shouldRetryClean = true;
                activeSavedSession = null;
                break;
              }
              throw new Error(
                "IndiGo Partner Login returned 'Something went wrong, please try again.' (session/v1/create blocked). Wait 2-3 minutes or check your network/proxy."
              );
            }
            if (errMsg) {
              throw new Error(errMsg);
            }
          }
        } finally {
          page.off("request", trackAuthReq);
          page.off("requestfailed", trackAuthFail);
          page.off("response", trackAuthRes);
        }

        if (shouldRetryClean) {
          continue;
        }

        throw new Error(
          `Timed out waiting for IndiGo login or OTP screen (current URL: ${page.url()}).`
        );
      }
    });
  }

  async _readVisibleLoginError(page) {
    try {
      const loc = page
        .locator(
          "text=/invalid user|invalid password|incorrect otp|invalid otp|account locked|wrong otp|expired otp|failed to verify|something went wrong|please try again|unable to process/i"
        )
        .first();
      if (await loc.isVisible()) {
        return (await loc.innerText()).trim();
      }
    } catch {}
    return null;
  }

  async verifyOtp({ otpCode }) {
    return indigoGuard.authLock.acquire(async () => {
      indigoGuard.circuitBreaker.assertClosed();
      const pending = this.pendingOtp;
      if (!pending || !pending.page || pending.page.isClosed()) {
        this.pendingOtp = null;
        throw new Error(
          "Active IndiGo OTP browser window expired or closed. Click Update Credentials to request a fresh OTP."
        );
      }
      if (Date.now() > new Date(pending.expiresAt).getTime()) {
        this.pendingOtp = null;
        throw new Error("OTP session timed out. Click Update Credentials to request a fresh OTP.");
      }

      const page = pending.page;
      const context = page.context();
      const cleanedOtp = String(otpCode || "").trim();

      const singleBox = await firstVisible(page, OTP_INPUT_SELECTORS, 1500);
      if (singleBox) {
        await humanType(singleBox, cleanedOtp);
      } else {
        const splitBoxes = page.locator(
          ".popup-modal-with-content input[maxlength='1']:visible, input[maxlength='1']:visible, input[type='tel'][maxlength='1']:visible, input[inputmode='numeric'][maxlength='1']:visible"
        );
        const count = await splitBoxes.count();
        if (count >= 4) {
          const digits = cleanedOtp.split("");
          for (let i = 0; i < Math.min(count, digits.length); i++) {
            const box = splitBoxes.nth(i);
            await box.click({ timeout: 3000 }).catch(() => {});
            const existingVal = await box.inputValue().catch(() => "");
            if (existingVal) {
              await box.fill("", { timeout: 2000 }).catch(() => {});
            }
            await box.pressSequentially(digits[i], { delay: randRange(70, 120) }).catch(() => {});
            const afterVal = await box.inputValue().catch(() => "");
            if (afterVal !== digits[i]) {
              await box.fill(digits[i], { timeout: 2000 }).catch(() => {});
            }
            await page.waitForTimeout(randRange(70, 140));
          }
          await page.keyboard.press("Tab").catch(() => {});
        } else {
          throw new Error("Could not locate OTP input box on the waiting IndiGo page.");
        }
      }

      await page.waitForTimeout(randRange(450, 750));
      const verifyBtn = await firstVisible(
        page,
        [
          ".popup-modal-with-content button:has-text('Submit OTP'):not([disabled]):not(.skyplus-button--disabled)",
          "button:has-text('Submit OTP'):not([disabled]):not(.skyplus-button--disabled)",
          "button[aria-label*='Verify' i]:not([disabled]):not(.skyplus-button--disabled)",
          "button:has-text('Verify'):not([disabled]):not(.skyplus-button--disabled)",
          ".popup-modal-with-content button:has-text('Submit'):not([disabled]):not(.skyplus-button--disabled)",
          "button:has-text('Submit'):not([disabled]):not(.skyplus-button--disabled)",
          "button:has-text('Continue'):not([disabled]):not(.skyplus-button--disabled)",
          "button[type='submit']:not([disabled]):not(.skyplus-button--disabled)",
        ],
        4000
      );

      let otpNetworkFired = false;
      let otpNetFailure = null;
      let otpApiError = null;

      const trackOtpReq = (req) => {
        const u = req.url().toLowerCase();
        if (u.includes("goindigo.in") && (u.includes("otp") || u.includes("verify") || u.includes("login") || u.includes("session") || u.includes("token"))) {
          otpNetworkFired = true;
        }
      };
      const trackOtpFail = (req) => {
        const u = req.url().toLowerCase();
        if (u.includes("goindigo.in") && (u.includes("otp") || u.includes("verify") || u.includes("login") || u.includes("session"))) {
          const reason = req.failure()?.errorText || "network request failed";
          otpNetFailure = `${u.split("?")[0]} (${reason})`;
          console.warn(`[IndiGo OTP] Request failed: ${otpNetFailure}`);
        }
      };
      const trackOtpRes = async (res) => {
        const u = res.url().toLowerCase();
        if (u.includes("goindigo.in") && (u.includes("otp") || u.includes("verify") || u.includes("login") || u.includes("session"))) {
          const st = res.status();
          if (st >= 400) {
            let apiMsg = "";
            try {
              const txt = await res.text();
              const parsed = JSON.parse(txt);
              apiMsg =
                parsed?.errors?.message ||
                (Array.isArray(parsed?.errors) ? parsed.errors[0]?.message : "") ||
                parsed?.message ||
                txt.slice(0, 160);
            } catch {}
            otpApiError = `HTTP ${st}${apiMsg ? `: ${apiMsg}` : ""}`;
            console.warn(`[IndiGo OTP] API error on ${u.split("?")[0]} -> ${otpApiError}`);
          }
        }
      };

      page.on("request", trackOtpReq);
      page.on("requestfailed", trackOtpFail);
      page.on("response", trackOtpRes);

      try {
        if (verifyBtn) {
          await verifyBtn.scrollIntoViewIfNeeded().catch(() => {});
          await verifyBtn.click({ timeout: 5000 }).catch(() => {});
          await page.waitForTimeout(1200);
          if (!otpNetworkFired && (await verifyBtn.isVisible().catch(() => false))) {
            const box = await verifyBtn.boundingBox().catch(() => null);
            if (box) {
              await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
            }
          }
        } else {
          await page.keyboard.press("Enter");
        }

        const deadline = Date.now() + 25000;
        while (Date.now() < deadline) {
          await page.waitForTimeout(700);
          await assertPageNotBlocked(page);

          if (await isPortalAuthenticated(page)) {
            indigoGuard.circuitBreaker.recordSuccess();
            this.pendingOtp = null;
            return {
              status: "connected",
              sessionData: await exportSessionData(context, page),
            };
          }

          const otpErr = await this._readVisibleLoginError(page);
          if (otpErr) {
            const detail = otpApiError || otpNetFailure;
            throw new Error(
              detail ? `IndiGo OTP error: ${otpErr} (${detail})` : `IndiGo OTP error: ${otpErr}`
            );
          }
        }

        const detail = otpApiError || otpNetFailure;
        throw new Error(
          detail
            ? `IndiGo login did not complete after OTP submission (${detail}).`
            : `IndiGo login did not complete after OTP submission (current URL: ${page.url()}).`
        );
      } finally {
        page.off("request", trackOtpReq);
        page.off("requestfailed", trackOtpFail);
        page.off("response", trackOtpRes);
      }
    });
  }

  async retriggerOtp() {
    return indigoGuard.authLock.acquire(async () => {
      indigoGuard.circuitBreaker.assertClosed();
      const pending = this.pendingOtp;
      if (!pending || !pending.page || pending.page.isClosed()) {
        throw new Error(
          "No active IndiGo OTP screen open. Click Update Credentials to start a new login."
        );
      }
      const page = pending.page;
      const resendBtn = await firstVisible(
        page,
        ["button:has-text('Resend')", "a:has-text('Resend')", "text=/Resend OTP/i"],
        3000
      );
      if (!resendBtn) {
        throw new Error("Resend OTP button is not currently available on the IndiGo page.");
      }
      await resendBtn.click({ timeout: 5000 });
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
      pending.expiresAt = expiresAt;
      return {
        status: "awaiting_otp",
        challengeId: pending.challengeId,
        expiresAt,
      };
    });
  }

  async searchFlights({
    origin,
    destination,
    travelDate,
    cabin = "Economy",
    corporateCode = null,
    passengerCount = 1,
    proxyUrl = "",
    savedSessionJson = null,
    priority = 0,
    useUiClickSearch = false,
  }) {
    const payload = await this._fetchRawSearchPayload({
      origin,
      destination,
      travelDate,
      corporateCode,
      passengerCount,
      proxyUrl,
      savedSessionJson,
      priority,
      useUiClickSearch,
    });
    return parseSearchOffers(payload, {
      origin,
      destination,
      corporateCode,
      cabin,
      passengerCount,
    });
  }

  async searchFlightsDetailed({
    origin,
    destination,
    travelDate,
    corporateCode = null,
    passengerCount = 1,
    proxyUrl = "",
    savedSessionJson = null,
    priority = 0,
    useUiClickSearch = true,
  }) {
    const payload = await this._fetchRawSearchPayload({
      origin,
      destination,
      travelDate,
      corporateCode,
      passengerCount,
      proxyUrl,
      savedSessionJson,
      priority,
      useUiClickSearch,
    });
    return parseDetailedFlightsFromPayload(payload, {
      origin: origin.toUpperCase(),
      destination: destination.toUpperCase(),
    });
  }

  async _ensureAuthenticatedPage(proxyUrl = "", savedSessionJson = null) {
    return indigoGuard.authLock.acquire(async () => {
      const { context, page } = await this._ensureBrowser(proxyUrl);
      const curUrl = page.url();

      if (curUrl.includes("access.goindigo.in") && !curUrl.includes("/booking/")) {
        if (await isPortalAuthenticated(page)) {
          await assertPageNotBlocked(page);
          return { context, page };
        }
      } else {
        await gotoResilient(page, PORTAL_HOME_URL);
        await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
        await page.waitForTimeout(500);
        if (await isPortalAuthenticated(page)) {
          await assertPageNotBlocked(page);
          return { context, page };
        }
      }

      const sessionSig = savedSessionJson
        ? crypto.createHash("sha256").update(String(savedSessionJson)).digest("hex").slice(0, 16)
        : "";
      if (savedSessionJson && sessionSig !== this._lastRestoredSessionSig) {
        this._lastRestoredSessionSig = sessionSig;
        await restoreSessionData(context, page, savedSessionJson);
        await gotoResilient(page, PORTAL_HOME_URL);
        await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
        await page.waitForTimeout(600);
      }
      await assertPageNotBlocked(page);

      if (!(await isPortalAuthenticated(page))) {
        throw new PortalSessionExpiredError(
          "IndiGo search session is signed out. Verify OTP on Suppliers."
        );
      }
      return { context, page };
    });
  }

  async _executeFetchInPageOnce(page, { origin, destination, travelDate, corporateCode, passengerCount }) {
    const tpl = loadSearchTemplate(PORTAL_HOST);
    const storageMap = await extractStorageMap(page);
    const reqSpec = tpl
      ? buildFetchInPageRequest(storageMap, tpl, {
          origin: origin.toUpperCase(),
          destination: destination.toUpperCase(),
          travelDate,
          corporateCode,
          passengerCount,
        })
      : null;
    if (!reqSpec) return { missingTemplate: true };

    const result = await page.evaluate(async (spec) => {
      try {
        const resp = await fetch(spec.url, {
          method: spec.method,
          headers: spec.headers,
          body: JSON.stringify(spec.body),
          credentials: "include",
        });
        const text = await resp.text();
        return { status: resp.status, text, fetchError: null };
      } catch (err) {
        return {
          status: 0,
          text: "",
          fetchError: err && err.message ? err.message : String(err),
        };
      }
    }, reqSpec);

    if (result?.status === 401) {
      throw new PortalSessionExpiredError(
        "IndiGo session token expired (401). Verify OTP in Suppliers."
      );
    }
    if (result?.status === 403 || result?.status === 429) {
      const mins = indigoGuard.circuitBreaker.trip(
        `IndiGo returned HTTP ${result.status}`
      );
      throw new CircuitOpenError(
        `IndiGo cooldown active (${mins} min remaining): HTTP ${result.status}`,
        mins * 60
      );
    }
    if (result?.status >= 200 && result?.status < 300) {
      try {
        const parsed = JSON.parse(result.text);
        const trips = parsed?.data?.trips ?? parsed?.trips;
        if (Array.isArray(trips) && parsed?.status !== false) {
          indigoGuard.circuitBreaker.recordSuccess();
          return { payload: parsed };
        }
      } catch {
        // Invalid JSON -> allow retry / fallback
      }
    }
    return {
      retryableError: result?.fetchError || `HTTP ${result?.status ?? "unknown"}`,
    };
  }

  async _fetchRawSearchPayload({
    origin,
    destination,
    travelDate,
    corporateCode = null,
    passengerCount = 1,
    proxyUrl = "",
    savedSessionJson = null,
    priority = 0,
    useUiClickSearch = false,
  }) {
    indigoGuard.circuitBreaker.assertClosed();
    return indigoGuard.rateLimiter.run(
      async () => {
        indigoGuard.circuitBreaker.assertClosed();
        const { page } = await this._ensureAuthenticatedPage(proxyUrl, savedSessionJson);

        // Fast path: stateless in-page fetch() (safe for 3-4 parallel workers!)
        if (!useUiClickSearch) {
          const fast = await this._executeFetchInPageOnce(page, {
            origin,
            destination,
            travelDate,
            corporateCode,
            passengerCount,
          });
          if (fast?.payload) return fast.payload;
        }

        // Serialized DOM / warmup path: only one worker may click UI at a time.
        // Re-check fetchInPage once inside the lock in case a sibling worker just refreshed user_key.
        return indigoGuard.uiClickLock.acquire(async () => {
          indigoGuard.circuitBreaker.assertClosed();
          if (!useUiClickSearch) {
            const afterWarmup = await this._executeFetchInPageOnce(page, {
              origin,
              destination,
              travelDate,
              corporateCode,
              passengerCount,
            });
            if (afterWarmup?.payload) return afterWarmup.payload;

            if (!afterWarmup?.missingTemplate && afterWarmup?.retryableError) {
              console.warn(`[IndiGo fetchInPage] ${origin}->${destination} hit (${afterWarmup.retryableError}); refreshing homepage and retrying.`);
              await gotoResilient(page, PORTAL_HOME_URL, 15000).catch(() => {});
              await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {});
              await page.waitForTimeout(1500);
              const retried = await this._executeFetchInPageOnce(page, {
                origin,
                destination,
                travelDate,
                corporateCode,
                passengerCount,
              });
              if (retried?.payload) return retried.payload;
            }
          }

          const payload = await this._runUiSearchAndCapture(page, {
            origin: origin.toUpperCase(),
            destination: destination.toUpperCase(),
            travelDate,
            corporateCode,
          });
          indigoGuard.circuitBreaker.recordSuccess();
          return payload;
        });
      },
      { priority, applyPacing: true }
    );
  }

  async _selectAirportField(page, { containerSel, ariaName, code }) {
    const popover = page.locator(`${containerSel} .bw-popover__content`).first();
    if (!(await popover.isVisible().catch(() => false))) {
      const trigger = page.locator(`[aria-label='${ariaName}']`).first();
      await trigger.waitFor({ state: "visible", timeout: 6000 });
      await trigger.click();
      await page.waitForTimeout(450);
    }

    // On desktop (1280px), `[aria-label='sourceCity'] input` is visible while the
    // `.bw-popover__content input[role='searchbox']` is CSS-sized 0x0 (mobile-only).
    const input = await firstVisible(
      page,
      [
        `[aria-label='${ariaName}'] input`,
        `${containerSel} .bw-popover__content input[role='searchbox']`,
        `${containerSel} input`,
      ],
      5000
    );
    if (!input) {
      throw new Error(`Could not locate visible input for ${ariaName}.`);
    }

    await input.click({ force: true }).catch(() => {});
    await input.fill("", { force: true }).catch(() => {});
    await input.pressSequentially(String(code), { delay: randRange(65, 120) });
    await page.waitForTimeout(900);

    const listContainer = page.locator(`${containerSel} .city-selection__list`).first();
    await listContainer.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});

    // Wait briefly if airport options are still hydrating; never click `.no-airport-found`!
    for (let waitTry = 0; waitTry < 2; waitTry++) {
      const candidates = [
        listContainer.locator(`div[role='button']:not(.no-airport-found):has-text("${code}"), li:not(.no-airport-found):has-text("${code}")`).first(),
        listContainer.locator(`:not(.no-airport-found) >> text=/\\b${code}\\b/`).first(),
      ];
      for (const opt of candidates) {
        if (await opt.isVisible().catch(() => false)) {
          const txt = await opt.innerText().catch(() => "");
          if (/no airports? found/i.test(txt)) continue;
          await opt.click();
          await page.waitForTimeout(450);
          const selectedTxt = await page
            .locator(`[aria-label='${ariaName}']`)
            .first()
            .innerText()
            .catch(() => "");
          if (!/flying from\?|going to\?/i.test(selectedTxt)) {
            return;
          }
        }
      }
      await page.waitForTimeout(800);
    }
    throw new Error(`Could not select airport ${code} in ${ariaName} dropdown.`);
  }

  async _selectDepartureDate(page, travelDate) {
    const dt = new Date(`${travelDate}T00:00:00+05:30`);
    if (Number.isNaN(dt.getTime())) {
      throw new Error(`Invalid travel date: ${travelDate}`);
    }
    const targetMonthName = dt.toLocaleDateString("en-US", {
      month: "long",
      year: "numeric",
      timeZone: "Asia/Kolkata",
    });
    const targetDay = String(
      Number(
        new Intl.DateTimeFormat("en-GB", {
          day: "2-digit",
          timeZone: "Asia/Kolkata",
        }).format(dt)
      )
    );

    const calWrapper = page.locator(".search-widget-form-body__departure .rdrCalendarWrapper").first();
    if (!(await calWrapper.isVisible().catch(() => false))) {
      const depTrigger = page.locator("[aria-label='departureDate']").first();
      await depTrigger.waitFor({ state: "visible", timeout: 5000 });
      await depTrigger.click();
      await calWrapper.waitFor({ state: "visible", timeout: 5000 });
    }

    for (let step = 0; step < 14; step++) {
      const monthBlock = page
        .locator(".rdrMonth")
        .filter({ has: page.locator(".rdrMonthName", { hasText: targetMonthName }) })
        .first();
      if (await monthBlock.isVisible().catch(() => false)) {
        const dayBtn = monthBlock
          .locator("button.rdrDay:not(.rdrDayPassive):not(.rdrDayDisabled)")
          .filter({ has: page.locator("span.date", { hasText: new RegExp(`^${targetDay}$`) }) })
          .first();
        await dayBtn.waitFor({ state: "visible", timeout: 4000 });
        await dayBtn.click();
        await page.waitForTimeout(500);
        return;
      }
      // IndiGo's `button.rdrNextButton` uses 0x0 CSS box with an inner `<i>` arrow, so
      // Playwright `.click()` times out waiting for non-zero visibility; DOM `.click()` advances cleanly.
      const advanced = await page.evaluate(() => {
        const btn =
          document.querySelector(".search-widget-form-body__departure button.rdrNextButton") ||
          document.querySelector("button.rdrNextButton");
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      });
      if (!advanced) {
        throw new Error(`Could not advance IndiGo calendar to ${targetMonthName}.`);
      }
      await page.waitForTimeout(300);
    }

    throw new Error(`Could not navigate IndiGo calendar to ${targetMonthName}.`);
  }

  async _runUiSearchAndCapture(page, { origin, destination, travelDate, corporateCode }) {
    // Only navigate back to homepage when search widget isn't already visible on access.goindigo.in
    const widgetAlreadyVisible =
      page.url().includes("access.goindigo.in") &&
      (await page
        .locator(".search-widget-form-body__from")
        .first()
        .isVisible()
        .catch(() => false));
    if (!widgetAlreadyVisible) {
      await gotoResilient(page, PORTAL_HOME_URL);
      await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
      await page.waitForTimeout(600);
    }
    await assertPageNotBlocked(page);

    if (!(await isPortalAuthenticated(page))) {
      throw new PortalSessionExpiredError(
        "IndiGo search session is signed out. Verify OTP on Suppliers."
      );
    }

    await this._selectAirportField(page, {
      containerSel: ".search-widget-form-body__from",
      ariaName: "sourceCity",
      code: origin,
    });
    await this._selectAirportField(page, {
      containerSel: ".search-widget-form-body__to",
      ariaName: "destinationCity",
      code: destination,
    });
    await this._selectDepartureDate(page, travelDate);

    // Close calendar/popover if still open so Search button state & clickability settle cleanly.
    const doneBtn = page
      .locator(".search-widget-form-body__departure button:has-text('Done')")
      .first();
    if (await doneBtn.isVisible().catch(() => false)) {
      await doneBtn.click().catch(() => {});
    } else if (
      await page
        .locator(".search-widget-form-body__departure .bw-popover__content")
        .first()
        .isVisible()
        .catch(() => false)
    ) {
      await page.keyboard.press("Escape").catch(() => {});
      await page.locator(".search-widget-form-top").first().click({ force: true }).catch(() => {});
    }
    await page.waitForTimeout(350);

    if (corporateCode) {
      const promoToggle = page.locator("button:has-text('ADD PROMOCODE')").first();
      if (await promoToggle.isVisible().catch(() => false)) {
        await promoToggle.click().catch(() => {});
        await page.waitForTimeout(300);
      }
      const promoInput = page
        .locator("input[placeholder*='Promo' i], input[placeholder*='Code' i]")
        .first();
      if (await promoInput.isVisible().catch(() => false)) {
        await humanType(promoInput, corporateCode);
      }
    }

    const searchBtn = await firstVisible(
      page,
      [
        ".search-widget-form-bottom button:has-text('Search'):not(.skyplus-button--disabled)",
        "button:has-text('Search Flight'):not(.skyplus-button--disabled)",
        ".search-widget-form-bottom button:has-text('Search')",
        "button:has-text('Search')",
      ],
      5000
    );
    if (!searchBtn) {
      throw new Error(`Could not locate active Search button on ${PORTAL_HOME_URL}.`);
    }
    await searchBtn.scrollIntoViewIfNeeded().catch(() => {});

    // Attach listener AND start the 25s API response timer ONLY when clicking Search
    let capturedJson = null;
    let resolveOutcome = null;
    let timerId = null;
    const responsePromise = new Promise((resolve) => {
      resolveOutcome = resolve;
    });
    const handler = async (resp) => {
      if (resp.request().method() === "OPTIONS") return;
      if (!isSearchApiUrl(resp.url())) return;
      const status = resp.status();
      if (status === 401) {
        cleanup({ authExpiredStatus: status });
        return;
      }
      if (status === 403 || status === 429) {
        cleanup({ blockedStatus: status });
        return;
      }
      if (status >= 400) {
        cleanup({ errorStatus: status });
        return;
      }
      if (status >= 200 && status < 300) {
        try {
          capturedJson = await resp.json();
          cleanup({ payload: capturedJson });
        } catch {}
      }
    };
    const cleanup = (outcome) => {
      if (timerId) {
        clearTimeout(timerId);
        timerId = null;
      }
      page.off("response", handler);
      resolveOutcome?.(outcome);
    };

    page.on("response", handler);
    timerId = setTimeout(() => cleanup(null), 25000);
    try {
      await searchBtn.click({ force: true, timeout: 10000 });
    } catch (clickErr) {
      cleanup({ clickError: clickErr });
    }

    const outcome = await responsePromise;
    if (outcome?.clickError) throw outcome.clickError;
    if (outcome?.authExpiredStatus) {
      throw new PortalSessionExpiredError(
        "IndiGo search session expired (401). Re-verify OTP on Suppliers."
      );
    }
    if (outcome?.blockedStatus) {
      const mins = indigoGuard.circuitBreaker.trip(
        `IndiGo returned HTTP ${outcome.blockedStatus}`
      );
      throw new CircuitOpenError(
        `IndiGo cooldown active (${mins} min remaining): HTTP ${outcome.blockedStatus}`,
        mins * 60
      );
    }
    if (outcome?.errorStatus) {
      throw new Error(`IndiGo flight search API returned HTTP ${outcome.errorStatus}.`);
    }
    if (!capturedJson) {
      throw new Error("Timed out waiting for IndiGo flight search API response.");
    }
    return capturedJson;
  }

  async syncBookingFromPortal({
    pnr,
    lastName = "",
    email = "",
    proxyUrl = "",
    savedSessionJson = null,
    priority = 0,
  }) {
    indigoGuard.circuitBreaker.assertClosed();
    return indigoGuard.rateLimiter.run(
      async () =>
        indigoGuard.uiClickLock.acquire(async () => {
          indigoGuard.circuitBreaker.assertClosed();
          const { page } = await this._ensureAuthenticatedPage(proxyUrl, savedSessionJson);

        let capturedBooking = null;
        const cleanPnr = String(pnr || "").trim().toUpperCase();
        const handler = async (resp) => {
          try {
            const url = resp.url();
            if (!url.includes("goindigo.in")) return;
            if (!/booking|retrieve|pnr|itinerary/i.test(url)) return;
            const st = resp.status();
            if (st === 403 || st === 429) {
              indigoGuard.circuitBreaker.trip(`IndiGo returned HTTP ${st}`);
              return;
            }
            if (st < 200 || st >= 300) return;
            const json = await resp.json().catch(() => null);
            const parsed = extractBookingUpdateFromPayload(json, cleanPnr);
            if (parsed) capturedBooking = parsed;
          } catch {}
        };
        page.on("response", handler);

        try {
          // Open View / Manage Booking tab or navigate to Access retrieve route
          const manageTab = await firstVisible(
            page,
            [
              "a:has-text('My Booking')",
              "a:has-text('Manage Booking')",
              "button:has-text('View Booking')",
              "button:has-text('Manage')",
              "[href*='retrieve']",
              "[href*='booking']",
            ],
            2500
          );
          if (manageTab) {
            await manageTab.click().catch(() => {});
            await page.waitForTimeout(1200);
          }

          let pnrInput = await firstVisible(
            page,
            [
              "input[placeholder*='PNR' i]",
              "input[name*='pnr' i]",
              "input[name*='recordLocator' i]",
              "input[placeholder*='Booking Reference' i]",
            ],
            2500
          );
          if (!pnrInput) {
            await gotoResilient(page, `${PORTAL_HOME_URL}booking/retrieve`, 15000).catch(() => {});
            await page.waitForTimeout(1500);
            pnrInput = await firstVisible(
              page,
              [
                "input[placeholder*='PNR' i]",
                "input[name*='pnr' i]",
                "input[name*='recordLocator' i]",
              ],
              3000
            );
          }

          if (pnrInput) {
            await humanType(pnrInput, cleanPnr);
            const secondInput = await firstVisible(
              page,
              [
                "input[placeholder*='Email' i]",
                "input[placeholder*='Last Name' i]",
                "input[name*='email' i]",
                "input[name*='lastName' i]",
              ],
              2000
            );
            const contactVal = String(email || lastName || "").trim();
            if (secondInput && contactVal) {
              await humanType(secondInput, contactVal);
            }
            const submitBtn = await firstVisible(
              page,
              [
                "button:has-text('Get Itinerary')",
                "button:has-text('Search')",
                "button:has-text('Retrieve')",
                "button:has-text('View Booking')",
              ],
              2500
            );
            if (submitBtn) {
              await submitBtn.click({ force: true }).catch(() => {});
              for (let i = 0; i < 15 && !capturedBooking; i++) {
                await page.waitForTimeout(1000);
              }
            }
          }

          if (!capturedBooking) {
            throw new Error(
              `Could not retrieve live itinerary details for PNR ${cleanPnr} from IndiGo Access portal.`
            );
          }
          return capturedBooking;
        } finally {
          page.off("response", handler);
          await gotoResilient(page, PORTAL_HOME_URL, 15000).catch(() => {});
          await page.waitForTimeout(600);
        }
        }),
      { priority, applyPacing: true }
    );
  }
}

export const indigoConnector = new IndiGoConnectorManager();
