import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { getEnv } from "./db.mjs";
import { parseDetailedFlightsFromPayload } from "./fareMatcher.mjs";
import {
  CircuitOpenError,
  PortalSessionExpiredError,
  detectBlockMarker,
  indigoGuard,
  isSearchApiUrl,
  loadSearchTemplate,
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

  if (missingRequired.has("authorization") && !Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) {
    for (const [k, v] of Object.entries(pageStorageMap)) {
      if (/bw_cntxt|token|auth|user/i.test(k)) {
        const tok = findTokenInBlob(v);
        if (tok) {
          headers.authorization = tok.toLowerCase().startsWith("bearer ") ? tok : `Bearer ${tok}`;
          missingRequired.delete("authorization");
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

class IndiGoConnectorManager {
  constructor() {
    this.context = null;
    this.page = null;
    this.proxyKey = "";
    this.pendingOtp = null; // { challengeId, expiresAt, loginId, otpEmail, page }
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
    });

    const pages = this.context.pages();
    this.page = pages[0] || (await this.context.newPage());
    this.proxyKey = nextProxyKey;

    this.page.on("response", async (resp) => {
      try {
        const rUrl = resp.url();
        if (!isSearchApiUrl(rUrl)) return;
        const status = resp.status();
        if (status === 403 || status === 429) {
          indigoGuard.circuitBreaker.trip(`IndiGo returned HTTP ${status}`);
          return;
        }
        if (status >= 200 && status < 300) {
          const req = resp.request();
          const headers = req.headers();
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

      for (let attempt = 0; attempt < 2; attempt++) {
        // Fresh logins / expired sessions must start with a clean profile so stale
        // Akamai/B2B cookies do not trigger net::ERR_FAILED on POST /session/v1/create.
        if (!activeSavedSession || attempt > 0) {
          await this._resetProfileDir();
        }

        const { context, page } = await this._ensureBrowser(proxyUrl);

        const profileCookies = await context.cookies("https://access.goindigo.in").catch(() => []);
        if (activeSavedSession && profileCookies.length === 0) {
          await restoreSessionData(context, page, activeSavedSession);
        }

        await gotoResilient(page, PORTAL_LOGIN_URL);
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
                loginId,
                otpEmail,
                page,
              };
              return {
                status: "awaiting_otp",
                challengeId,
                expiresAt,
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
        const splitBoxes = page.locator("input[maxlength='1'], input[type='tel'][maxlength='1']");
        const count = await splitBoxes.count();
        if (count >= 4) {
          const digits = cleanedOtp.split("");
          for (let i = 0; i < Math.min(count, digits.length); i++) {
            await splitBoxes.nth(i).fill(digits[i]);
            await page.waitForTimeout(randRange(60, 120));
          }
        } else {
          throw new Error("Could not locate OTP input box on the waiting IndiGo page.");
        }
      }

      await page.waitForTimeout(400);
      const verifyBtn = await firstVisible(
        page,
        [
          "button[aria-label*='Verify' i]",
          "button:has-text('Verify')",
          "button:has-text('Submit')",
          "button:has-text('Continue')",
          "button:has-text('Login'):not(.skyplus-button--disabled)",
          "button[type='submit']",
        ],
        2000
      );
      if (verifyBtn) {
        await verifyBtn.click({ force: true, timeout: 5000 });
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
          throw new Error(`IndiGo OTP error: ${otpErr}`);
        }
      }

      throw new Error(
        `IndiGo login did not complete after OTP submission (current URL: ${page.url()}).`
      );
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
        const { context, page } = await this._ensureBrowser(proxyUrl);

        // Return to PORTAL_HOME_URL before inspecting auth or running fetchInPage so Chrome
        // is never left stranded on about:blank or /booking/flight-select results page.
        const curUrl = page.url();
        if (!curUrl.includes("access.goindigo.in") || curUrl.includes("/booking/")) {
          await gotoResilient(page, PORTAL_HOME_URL);
          await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
          await page.waitForTimeout(1000);
        }

        if (savedSessionJson && !(await isPortalAuthenticated(page))) {
          await restoreSessionData(context, page, savedSessionJson);
          await gotoResilient(page, PORTAL_HOME_URL);
          await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
          await page.waitForTimeout(1200);
        }
        await assertPageNotBlocked(page);

        if (!(await isPortalAuthenticated(page))) {
          throw new PortalSessionExpiredError(
            "IndiGo search session is signed out. Verify OTP on Suppliers."
          );
        }

        if (!useUiClickSearch) {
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

          if (reqSpec) {
            const runFetchInPage = () =>
              page.evaluate(async (spec) => {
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

            let result = await runFetchInPage();
            if (result?.fetchError) {
              console.warn(`[IndiGo fetchInPage] ${origin}->${destination} hit fetchError (${result.fetchError}); refreshing homepage and retrying after cooldown.`);
              await gotoResilient(page, PORTAL_HOME_URL, 15000).catch(() => {});
              await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
              await page.waitForTimeout(8000);
              result = await runFetchInPage();
            }

            if (result?.fetchError) {
              console.warn(`[IndiGo fetchInPage] retry failed (${result.fetchError}); falling back to UI search.`);
            } else if (result?.status === 401) {
              throw new PortalSessionExpiredError(
                "IndiGo session token expired (401). Verify OTP in Suppliers."
              );
            } else if (result?.status === 403 || result?.status === 429) {
              const mins = indigoGuard.circuitBreaker.trip(
                `IndiGo returned HTTP ${result.status}`
              );
              throw new CircuitOpenError(
                `IndiGo cooldown active (${mins} min remaining): HTTP ${result.status}`,
                mins * 60
              );
            } else if (result?.status >= 200 && result?.status < 300) {
              try {
                const parsed = JSON.parse(result.text);
                const trips = parsed?.data?.trips ?? parsed?.trips;
                if (Array.isArray(trips) && parsed?.status !== false) {
                  indigoGuard.circuitBreaker.recordSuccess();
                  return parsed;
                }
              } catch {
                // Fall back cleanly to UI search when response isn't valid search JSON
              }
            } else {
              console.warn(`[IndiGo fetchInPage] HTTP ${result?.status ?? "unknown"} for ${origin}->${destination}; falling back to UI search.`);
            }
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
    let capturedJson = null;
    const responsePromise = new Promise((resolve) => {
      const handler = async (resp) => {
        if (!isSearchApiUrl(resp.url())) return;
        const status = resp.status();
        if (status === 401) {
          page.off("response", handler);
          resolve({ authExpiredStatus: status });
          return;
        }
        if (status === 403 || status === 429) {
          page.off("response", handler);
          resolve({ blockedStatus: status });
          return;
        }
        if (status >= 400) {
          page.off("response", handler);
          resolve({ errorStatus: status });
          return;
        }
        if (status >= 200 && status < 300) {
          try {
            capturedJson = await resp.json();
            page.off("response", handler);
            resolve({ payload: capturedJson });
          } catch {}
        }
      };
      page.on("response", handler);
      setTimeout(() => {
        page.off("response", handler);
        resolve(null);
      }, 35000);
    });

    // Ensure clean home widget view before filling From/To/Date
    await gotoResilient(page, PORTAL_HOME_URL);
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(1500);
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
    await page.waitForTimeout(450);

    if (corporateCode) {
      const promoToggle = page.locator("button:has-text('ADD PROMOCODE')").first();
      if (await promoToggle.isVisible().catch(() => false)) {
        await promoToggle.click().catch(() => {});
        await page.waitForTimeout(400);
      }
      const promoInput = page
        .locator("input[placeholder*='Promo' i], input[placeholder*='Code' i]")
        .first();
      if (await promoInput.isVisible().catch(() => false)) {
        await humanType(promoInput, corporateCode);
      }
    }

    // IndiGo removes `skyplus-button--disabled` when ready while often keeping `aria-disabled="true"`
    // on the React button element, which causes Playwright's strict click() to wait 30s.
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
    await searchBtn.click({ force: true, timeout: 10000 });

    const outcome = await responsePromise;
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
    // Reset Chrome cleanly back to home widget and wait for session telemetry to settle.
    await page.waitForTimeout(400);
    await gotoResilient(page, PORTAL_HOME_URL, 15000).catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(800);
    return capturedJson;
  }
}

export const indigoConnector = new IndiGoConnectorManager();
