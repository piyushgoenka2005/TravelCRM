import tls from "node:tls";

function decodeQuotedPrintable(input) {
  return String(input || "")
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function extractMimeTextParts(headersRaw, bodyRaw, depth = 0) {
  if (depth > 5) return [bodyRaw];
  const boundaryMatch = headersRaw.match(/boundary="?([^"\s;]+)"?/i);
  if (boundaryMatch) {
    const boundary = boundaryMatch[1];
    const sections = bodyRaw.split(`--${boundary}`);
    const out = [];
    for (const sec of sections) {
      const trimmed = sec.trim();
      if (!trimmed || trimmed === "--") continue;
      const splitMatch = sec.match(/^\r?\n([\s\S]*?)\r?\n\r?\n([\s\S]*)$/);
      const secHdr = splitMatch ? splitMatch[1] : sec.split(/\r?\n\r?\n/)[0] || "";
      const secBody = splitMatch
        ? splitMatch[2]
        : sec.split(/\r?\n\r?\n/).slice(1).join("\n\n");
      if (/content-type:\s*multipart\//i.test(secHdr) || /boundary=/i.test(secHdr)) {
        out.push(...extractMimeTextParts(secHdr, secBody, depth + 1));
      } else {
        out.push(...extractMimeTextParts(secHdr, secBody, depth + 1));
      }
    }
    if (out.length > 0) return out;
  }

  let decoded = String(bodyRaw || "");
  if (/content-transfer-encoding:\s*base64/i.test(headersRaw)) {
    try {
      decoded = Buffer.from(decoded.replace(/\s+/g, ""), "base64").toString("utf8");
    } catch {}
  } else if (/content-transfer-encoding:\s*quoted-printable/i.test(headersRaw)) {
    decoded = decodeQuotedPrintable(decoded);
  }
  return [decoded];
}

function stripHtmlToText(input) {
  return String(input || "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export function decodeEmailBody(rawMessageLatin1) {
  const rawMessage = Buffer.from(String(rawMessageLatin1 || ""), "latin1").toString("utf8");
  const parts = rawMessage.split(/\r?\n\r?\n/);
  const headersRaw = parts[0] || "";
  const bodyRaw = parts.slice(1).join("\n\n");

  const getHeader = (name) => {
    const unfolded = headersRaw.replace(/\r?\n[ \t]+/g, " ");
    const m = unfolded.match(new RegExp(`^${name}:\\s*(.*)$`, "im"));
    return m ? m[1].trim() : "";
  };

  const subject = getHeader("Subject");
  const from = getHeader("From");
  const dateHeader = getHeader("Date");
  const textChunks = extractMimeTextParts(headersRaw, bodyRaw);
  const combinedText = stripHtmlToText(textChunks.join("\n"));

  return { subject, from, dateHeader, text: combinedText };
}

/**
 * Extracts a 4-to-8 digit OTP specifically from an IndiGo OTP email, avoiding
 * years (2024-2030), PNR/flight codes, and CSS/hex color numbers.
 */
export function extractIndigoOtpFromEmail({ subject = "", from = "", text = "", html = "" }) {
  const plainBody = stripHtmlToText(`${text}\n${html}`);
  const hayAll = `${from} ${subject} ${plainBody}`;
  const isIndigo = /goindigo|indigo|\b6e\b/i.test(hayAll);
  const hasOtpCue = /\b(?:otp|one[\s-]?time[\s-]?password|verification\s*code|passcode|login\s*code)\b/i.test(
    `${subject} ${plainBody}`
  );
  if (!isIndigo || !hasOtpCue) return null;

  const patterns = [
    /(?:otp|one[\s-]?time[\s-]?password|verification\s*code|passcode|code)\s*(?:is|:|-|for\s+login\s+is)?\s*[:\-]?\s*\b(\d{4,8})\b/i,
    /\b(\d{6})\b\s*(?:is\s+your\s+(?:otp|verification|one[\s-]?time))/i,
    /(?:use|enter)\s*(?:otp|code)?\s*[:\-]?\s*\b(\d{4,8})\b/i,
  ];
  for (const re of patterns) {
    const m = `${subject} ${plainBody}`.match(re);
    if (m?.[1]) return m[1];
  }

  // Fallback: standalone 6-digit token in email body containing both IndiGo & OTP cues
  const sixDigit = `${subject} ${plainBody}`.match(/\b(\d{6})\b/);
  if (sixDigit?.[1]) return sixDigit[1];
  return null;
}

function escapeImapString(val) {
  return `"${String(val || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

class SimpleTlsImapClient {
  constructor({ host = "imap.gmail.com", port = 993 } = {}) {
    this.host = host;
    this.port = port;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.tagSeq = 0;
    this.waiter = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const sock = tls.connect(
        { host: this.host, port: this.port, servername: this.host },
        () => {}
      );
      this.socket = sock;
      const timer = setTimeout(() => {
        sock.destroy(new Error("IMAP connection timed out."));
      }, 15000);

      const onData = (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        const str = this.buffer.toString("latin1");
        if (str.includes("\r\n")) {
          const idx = str.indexOf("\r\n");
          const greeting = str.slice(0, idx);
          this.buffer = this.buffer.subarray(idx + 2);
          clearTimeout(timer);
          sock.off("data", onData);
          sock.off("error", onErr);
          if (/^\*\s+OK/i.test(greeting)) {
            sock.on("data", (d) => this._onChunk(d));
            resolve();
          } else {
            reject(new Error(`Unexpected IMAP greeting: ${greeting}`));
          }
        }
      };
      const onErr = (err) => {
        clearTimeout(timer);
        reject(err);
      };
      sock.on("data", onData);
      sock.once("error", onErr);
    });
  }

  _onChunk(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    this._tryResolveWaiter();
  }

  _tryResolveWaiter() {
    if (!this.waiter) return;
    const { tag, resolve, reject, timer } = this.waiter;
    const text = this.buffer.toString("latin1");
    // Match completion line `<tag> (OK|NO|BAD) ... \r\n` making sure any IMAP literals `{len}\r\n` finished first
    const tagRe = new RegExp(`(?:^|\\r\\n)(${tag} (OK|NO|BAD)[^\\r\\n]*)\\r\\n`);
    const m = text.match(tagRe);
    if (!m) return;

    // Double check we aren't matching inside a `{bytes}` literal
    const matchEndPos = m.index + m[0].length;
    clearTimeout(timer);
    this.waiter = null;
    const responsePayload = text.slice(0, matchEndPos);
    this.buffer = this.buffer.subarray(Buffer.byteLength(responsePayload, "latin1"));

    if (m[2] === "OK") {
      resolve(responsePayload);
    } else {
      reject(new Error(`IMAP command failed: ${m[1]}`));
    }
  }

  command(cmdText, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        return reject(new Error("IMAP socket not connected."));
      }
      this.tagSeq += 1;
      const tag = `A${String(this.tagSeq).padStart(4, "0")}`;
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(new Error(`IMAP timeout waiting for ${tag}`));
      }, timeoutMs);
      this.waiter = { tag, resolve, reject, timer };
      this.socket.write(`${tag} ${cmdText}\r\n`, "utf8");
    });
  }

  async close() {
    if (!this.socket || this.socket.destroyed) return;
    try {
      await this.command("LOGOUT", 3000);
    } catch {}
    this.socket.destroy();
    this.socket = null;
  }
}

const consumedOtpKeys = new Set();

export function markOtpConsumed({ uid = null, otp = "" } = {}) {
  const cleanOtp = String(otp || "").trim();
  if (uid && cleanOtp) consumedOtpKeys.add(`uid:${uid}:${cleanOtp}`);
  if (cleanOtp) consumedOtpKeys.add(`otp:${cleanOtp}`);
  if (consumedOtpKeys.size > 200) {
    const first = consumedOtpKeys.values().next().value;
    if (first) consumedOtpKeys.delete(first);
  }
}

export function isOtpConsumed({ uid = null, otp = "" } = {}) {
  const cleanOtp = String(otp || "").trim();
  if (!cleanOtp) return false;
  if (uid && consumedOtpKeys.has(`uid:${uid}:${cleanOtp}`)) return true;
  return consumedOtpKeys.has(`otp:${cleanOtp}`);
}

export function parseFetchMessages(rawFetchResponse) {
  const text = String(rawFetchResponse || "");
  const items = [];
  const headerRe = /\*\s+\d+\s+FETCH\s+\(([\s\S]*?)BODY\[\]\s+\{(\d+)\}\r\n/gi;
  let match;
  while ((match = headerRe.exec(text)) !== null) {
    const metaBefore = match[1] || "";
    const byteLen = Number(match[2] || 0);
    const bodyStart = match.index + match[0].length;
    const rawEmail = text.slice(bodyStart, bodyStart + byteLen);
    const metaAfter = text.slice(bodyStart + byteLen, bodyStart + byteLen + 260).split("\r\n")[0] || "";
    const metaPart = `${metaBefore} ${metaAfter}`;
    const dateMatch = metaPart.match(/INTERNALDATE\s+"([^"]+)"/i);
    const internalMs = dateMatch?.[1] ? Date.parse(dateMatch[1]) : 0;
    const uidMatch = metaPart.match(/UID\s+(\d+)/i);
    items.push({
      uid: uidMatch?.[1] || null,
      internalMs: Number.isFinite(internalMs) ? internalMs : 0,
      rawEmail,
    });
    headerRe.lastIndex = bodyStart + byteLen;
  }
  return items;
}

/**
 * Connects to Gmail via IMAP (port 993) and checks the newest INBOX messages
 * for an IndiGo OTP arriving on or after `sinceMs`. Returns `{ uid, otp, subject, from, receivedAt }` or `null`.
 */
export async function fetchLatestIndigoOtpOnce({
  email,
  appPassword,
  sinceMs,
  skewToleranceMs = 15_000,
  ignoreConsumed = true,
}) {
  const cleanedEmail = String(email || "").trim();
  const cleanedPass = String(appPassword || "").replace(/\s+/g, "").trim();
  if (!cleanedEmail || !cleanedPass) {
    throw new Error("Missing Gmail address or 16-char App Password.");
  }

  const client = new SimpleTlsImapClient({ host: "imap.gmail.com", port: 993 });
  try {
    await client.connect();
    await client.command(`LOGIN ${escapeImapString(cleanedEmail)} ${escapeImapString(cleanedPass)}`);
    const examineResp = await client.command("EXAMINE INBOX");
    const existsMatch = examineResp.match(/\*\s+(\d+)\s+EXISTS/i);
    const totalCount = existsMatch ? Number(existsMatch[1]) : 0;
    if (totalCount <= 0) return null;

    const startSeq = Math.max(1, totalCount - 9);
    const fetchResp = await client.command(
      `FETCH ${startSeq}:${totalCount} (UID INTERNALDATE BODY.PEEK[])`,
      20000
    );
    const messages = parseFetchMessages(fetchResp).sort((a, b) => b.internalMs - a.internalMs);

    for (const msg of messages) {
      const decoded = decodeEmailBody(msg.rawEmail);
      const headerDateMs = decoded.dateHeader ? Date.parse(decoded.dateHeader) : 0;
      const msgTimeMs = msg.internalMs || headerDateMs || 0;
      // Only consider emails received around or after the Login button was clicked
      if (sinceMs && msgTimeMs > 0 && msgTimeMs < sinceMs - skewToleranceMs) {
        continue;
      }
      const otp = extractIndigoOtpFromEmail(decoded);
      if (!otp) continue;
      if (ignoreConsumed && isOtpConsumed({ uid: msg.uid, otp })) {
        continue;
      }
      markOtpConsumed({ uid: msg.uid, otp });
      return {
        uid: msg.uid,
        otp,
        subject: decoded.subject,
        from: decoded.from,
        receivedAt: msgTimeMs ? new Date(msgTimeMs).toISOString() : null,
      };
    }
    return null;
  } finally {
    await client.close();
  }
}

/**
 * Verifies Gmail IMAP connectivity and credentials cleanly.
 */
export async function testImapConnection({ email, appPassword }) {
  const cleanedEmail = String(email || "").trim();
  const cleanedPass = String(appPassword || "").replace(/\s+/g, "").trim();
  if (!cleanedEmail || !cleanedPass) {
    throw new Error("Missing Gmail address or 16-char App Password.");
  }
  const client = new SimpleTlsImapClient({ host: "imap.gmail.com", port: 993 });
  try {
    await client.connect();
    await client.command(`LOGIN ${escapeImapString(cleanedEmail)} ${escapeImapString(cleanedPass)}`);
    await client.command("EXAMINE INBOX");
    return { ok: true, email: cleanedEmail };
  } catch (err) {
    const msg = String(err?.message || err || "");
    if (/AUTHENTICATIONFAILED|Invalid credentials|Command failed.*LOGIN/i.test(msg)) {
      throw new Error(
        `Gmail IMAP login failed for ${cleanedEmail}. Check that the 16-char App Password belongs to ${cleanedEmail} and IMAP access is enabled.`
      );
    }
    throw err;
  } finally {
    await client.close();
  }
}

/**
 * Polls Gmail IMAP until an IndiGo OTP arrives or `timeoutMs` elapses.
 */
export async function pollForIndigoOtp({
  email,
  appPassword,
  sinceMs,
  timeoutMs = 60_000,
  pollIntervalMs = 3000,
}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  let anySuccessfulPoll = false;
  // Brief initial wait so IndiGo's email + Gmail forwarding filter finish delivering
  await new Promise((r) => setTimeout(r, 2500));

  while (Date.now() < deadline) {
    try {
      const hit = await fetchLatestIndigoOtpOnce({ email, appPassword, sinceMs });
      anySuccessfulPoll = true;
      if (hit?.otp) return hit;
    } catch (err) {
      lastError = err;
      const msg = String(err?.message || err || "");
      // Fail fast on bad Gmail App Password / Auth rejection instead of polling 60s
      if (/AUTHENTICATIONFAILED|Invalid credentials|Command failed.*LOGIN/i.test(msg)) {
        throw new Error(
          `Gmail IMAP login failed for ${email}. Check that the 16-char App Password belongs to ${email} and IMAP access is enabled.`
        );
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, remaining)));
  }

  if (!anySuccessfulPoll && lastError) {
    throw new Error(
      `Could not reach Gmail IMAP for ${email}: ${lastError?.message || lastError}`
    );
  }
  return null;
}
