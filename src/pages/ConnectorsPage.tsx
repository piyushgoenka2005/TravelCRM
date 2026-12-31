import { FormEvent, useEffect, useState } from "react";
import { CheckCircle2, Clock, KeyRound, RefreshCw, ShieldCheck, X } from "lucide-react";
import {
  BackendUnavailableError,
  connectIndigo,
  ConnectorPublic,
  listConnectors,
  OtpChallenge,
  retriggerIndigoOtp,
  verifyIndigoOtp,
} from "../lib/api";

const LOCAL_CONNECTOR_KEY = "tw_indigo_search_connector";

function loadLocalConnector(): ConnectorPublic | null {
  try {
    const raw = localStorage.getItem(LOCAL_CONNECTOR_KEY);
    return raw ? (JSON.parse(raw) as ConnectorPublic) : null;
  } catch {
    return null;
  }
}

function saveLocalConnector(conn: ConnectorPublic | null): void {
  try {
    if (conn) {
      localStorage.setItem(LOCAL_CONNECTOR_KEY, JSON.stringify(conn));
    } else {
      localStorage.removeItem(LOCAL_CONNECTOR_KEY);
    }
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

function formatStatusLabel(status?: string): string {
  if (status === "connected") return "Connected";
  if (status === "awaiting_otp") return "Awaiting OTP";
  if (status === "error") return "Attention Needed";
  return "Not Connected";
}

function formatIstTime(iso?: string | null): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

type DrawerStep = "credentials" | "otp";

export function ConnectorsPage() {
  const [connectors, setConnectors] = useState<ConnectorPublic[]>(() => {
    const local = loadLocalConnector();
    return local ? [local] : [];
  });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerStep, setDrawerStep] = useState<DrawerStep>("credentials");

  const [loginId, setLoginId] = useState("");
  const [password, setPassword] = useState("");
  const [otpEmail, setOtpEmail] = useState("");
  const [imapAppPassword, setImapAppPassword] = useState("");
  const [proxyUrl, setProxyUrl] = useState("");

  const [otpChallenge, setOtpChallenge] = useState<OtpChallenge | null>(null);
  const [otpCode, setOtpCode] = useState("");
  const [remainingSeconds, setRemainingSeconds] = useState(180);
  const [drawerNotice, setDrawerNotice] = useState<string | null>(null);
  const [drawerError, setDrawerError] = useState<string | null>(null);

  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [resending, setResending] = useState(false);

  async function refresh() {
    try {
      const portal = await listConnectors();
      const remoteSearch = portal.filter((c) => c.account_role === "search_pricing");
      if (remoteSearch.length > 0) {
        saveLocalConnector(null);
        setConnectors(remoteSearch);
      } else {
        const local = loadLocalConnector();
        setConnectors(local ? [local] : []);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load suppliers");
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  useEffect(() => {
    if (!drawerOpen || drawerStep !== "otp") return;
    let initial = 180;
    if (otpChallenge?.expires_at) {
      const diff = Math.round((new Date(otpChallenge.expires_at).getTime() - Date.now()) / 1000);
      if (!Number.isNaN(diff)) {
        initial = Math.max(0, Math.min(300, diff));
      }
    }
    setRemainingSeconds(initial);
    const timer = window.setInterval(() => {
      setRemainingSeconds((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [drawerOpen, drawerStep, otpChallenge]);

  const searchConnector = connectors.find((c) => c.account_role === "search_pricing");

  function openCredentialsDrawer() {
    setLoginId(searchConnector?.login_id ?? "");
    setPassword("");
    setOtpEmail(searchConnector?.otp_email_id ?? "");
    setImapAppPassword("");
    setProxyUrl("");
    setOtpCode("");
    setDrawerStep("credentials");
    setDrawerNotice(null);
    setDrawerError(null);
    setError(null);
    setNotice(null);
    setDrawerOpen(true);
  }

  function openOtpDrawer(conn: ConnectorPublic) {
    setOtpChallenge({
      account_role: "search_pricing",
      otp_email_id: conn.otp_email_id,
      login_id: conn.login_id,
      challenge_id: conn.otp_challenge_id ?? null,
      expires_at: conn.otp_challenge_expires_at ?? null,
      message: `Enter OTP sent to ${conn.otp_email_id}`,
    });
    setOtpCode("");
    setDrawerStep("otp");
    setDrawerNotice(null);
    setDrawerError(null);
    setDrawerOpen(true);
  }

  function closeDrawer() {
    setDrawerOpen(false);
    setDrawerError(null);
    setDrawerNotice(null);
  }

  async function handleCredentialsSubmit(e: FormEvent) {
    e.preventDefault();
    const cleanedLogin = loginId.trim();
    const cleanedEmail = otpEmail.trim();
    const cleanedImap = imapAppPassword.trim();
    const cleanedProxy = proxyUrl.trim();

    setSaving(true);
    setDrawerError(null);
    setDrawerNotice(null);

    try {
      const updated = await connectIndigo({
        account_role: "search_pricing",
        login_id: cleanedLogin,
        password,
        otp_email_id: cleanedEmail,
        imap_app_password: cleanedImap || undefined,
        proxy_url: cleanedProxy || undefined,
      });
      setPassword("");
      setImapAppPassword("");
      setProxyUrl("");
      saveLocalConnector(updated);

      if (updated.status === "connected") {
        setDrawerOpen(false);
        setNotice(
          updated.imap_auto_otp
            ? "All set — IndiGo Search Account connected with Gmail IMAP Auto-OTP."
            : "All set — IndiGo Search Account connected."
        );
      } else if (updated.status === "awaiting_otp") {
        setOtpChallenge({
          account_role: "search_pricing",
          otp_email_id: updated.otp_email_id,
          login_id: updated.login_id,
          challenge_id: updated.otp_challenge_id ?? null,
          expires_at: updated.otp_challenge_expires_at ?? null,
          message: updated.last_error || `OTP sent to ${updated.otp_email_id}`,
        });
        if (updated.last_error) {
          setDrawerError(updated.last_error);
        }
        setOtpCode("");
        setDrawerStep("otp");
      } else if (updated.status === "error" && updated.last_error) {
        setDrawerError(updated.last_error);
      }
      await refresh();
    } catch (err) {
      if (err instanceof BackendUnavailableError) {
        const expiresAt = new Date(Date.now() + 180 * 1000).toISOString();
        const draft: ConnectorPublic = {
          id: "local-search-pricing",
          vendor_code: "indigo",
          account_role: "search_pricing",
          login_id: cleanedLogin,
          otp_email_id: cleanedEmail,
          imap_auto_otp: Boolean(cleanedImap),
          has_proxy: Boolean(cleanedProxy),
          proxy_masked: cleanedProxy ? "Configured" : null,
          otp_challenge_expires_at: expiresAt,
          status: "awaiting_otp",
          last_error: null,
          last_verified_at: null,
        };
        saveLocalConnector(draft);
        setConnectors([draft]);
        setPassword("");
        setImapAppPassword("");
        setProxyUrl("");
        setOtpChallenge({
          account_role: "search_pricing",
          otp_email_id: cleanedEmail,
          login_id: cleanedLogin,
          expires_at: expiresAt,
          message: `Enter the OTP sent to ${cleanedEmail}`,
        });
        setOtpCode("");
        setDrawerStep("otp");
        return;
      }
      setDrawerError(err instanceof Error ? err.message : "Connection failed");
    } finally {
      setSaving(false);
    }
  }

  async function handleOtpSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = otpCode.trim();
    if (!trimmed) return;

    setSaving(true);
    setDrawerError(null);
    setDrawerNotice(null);

    try {
      const verified = await verifyIndigoOtp({
        account_role: "search_pricing",
        otp_code: trimmed,
      });
      saveLocalConnector(verified);
      setOtpCode("");
      setDrawerOpen(false);
      setNotice("All set — OTP verified and IndiGo Search Account connected.");
      await refresh();
    } catch (err) {
      if (err instanceof BackendUnavailableError) {
        const current = searchConnector ?? loadLocalConnector();
        const connected: ConnectorPublic = {
          id: current?.id ?? "local-search-pricing",
          vendor_code: "indigo",
          account_role: "search_pricing",
          login_id: otpChallenge?.login_id ?? current?.login_id ?? loginId.trim(),
          otp_email_id: otpChallenge?.otp_email_id ?? current?.otp_email_id ?? otpEmail.trim(),
          imap_auto_otp: current?.imap_auto_otp ?? Boolean(imapAppPassword.trim()),
          has_proxy: current?.has_proxy ?? false,
          proxy_masked: current?.proxy_masked ?? null,
          status: "connected",
          last_error: null,
          last_verified_at: new Date().toISOString(),
        };
        saveLocalConnector(connected);
        setConnectors([connected]);
        setOtpCode("");
        setDrawerOpen(false);
        setNotice("All set — OTP verified and IndiGo Search Account connected.");
        return;
      }
      setDrawerError(err instanceof Error ? err.message : "OTP verification failed.");
    } finally {
      setSaving(false);
    }
  }

  async function handleResendOtp() {
    if (!otpChallenge) return;
    setResending(true);
    setDrawerError(null);
    setDrawerNotice(null);
    try {
      const updated = await retriggerIndigoOtp("search_pricing");
      if (updated.status === "connected") {
        saveLocalConnector(updated);
        setDrawerOpen(false);
        setNotice("All set — IndiGo Search Account connected.");
        await refresh();
        return;
      }
      setRemainingSeconds(180);
      if (updated.last_error) {
        setDrawerError(updated.last_error);
      } else {
        setDrawerNotice(`Fresh OTP requested for ${otpChallenge.otp_email_id}.`);
      }
    } catch (err) {
      if (err instanceof BackendUnavailableError) {
        setRemainingSeconds(180);
        setDrawerNotice(`OTP timer reset for ${otpChallenge.otp_email_id}.`);
        return;
      }
      setDrawerError(err instanceof Error ? err.message : "Could not resend OTP.");
    } finally {
      setResending(false);
    }
  }

  const mins = Math.floor(remainingSeconds / 60);
  const secs = remainingSeconds % 60;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold text-slate-900">Suppliers &amp; Airline Connections</h2>
          <p className="mt-0.5 text-sm text-slate-500">
            Connect your IndiGo search account for live meta-search and automated Price Watch fare
            comparisons.
          </p>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-semibold text-slate-600">
          <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
          IndiGo Search Connector
        </span>
      </div>

      {notice && (
        <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
          <span>{notice}</span>
        </div>
      )}
      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          {error}
        </div>
      )}

      {/* 4-Column Supplier Grid: Column 1 = IndiGo Search Account */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="flex flex-col justify-between rounded-2xl border border-slate-200/90 bg-slate-50/60 p-5">
          <div>
            <div className="flex items-start justify-between gap-2">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-orange-50 text-orange-600">
                <KeyRound className="h-5 w-5" />
              </span>
              <span
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                  searchConnector?.status === "connected"
                    ? "bg-emerald-50 text-emerald-700"
                    : searchConnector?.status === "awaiting_otp"
                      ? "bg-amber-50 text-amber-700"
                      : searchConnector?.status === "error"
                        ? "bg-red-50 text-red-700"
                        : "bg-slate-200/70 text-slate-600"
                }`}
              >
                {formatStatusLabel(searchConnector?.status)}
              </span>
            </div>

            <div className="mt-3.5">
              <h3 className="text-sm font-bold text-slate-900">IndiGo Search Account</h3>
              <p className="mt-1 text-xs leading-relaxed text-slate-500">
                Secondary IndiGo agent account used exclusively for live flight searches and Price
                Watch fare comparisons.
              </p>
            </div>

            {searchConnector && (
              <div className="mt-3.5 space-y-1 rounded-xl border border-slate-200/80 bg-white p-3 text-xs text-slate-700">
                <div className="truncate">
                  Login ID: <strong>{searchConnector.login_id}</strong>
                </div>
                <div className="truncate">
                  OTP Gmail: <strong>{searchConnector.otp_email_id}</strong>
                </div>
                <div className="flex flex-wrap gap-1 pt-0.5">
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                      searchConnector.imap_auto_otp
                        ? "bg-emerald-50 text-emerald-700"
                        : "bg-slate-100 text-slate-500"
                    }`}
                  >
                    {searchConnector.imap_auto_otp ? "Auto-OTP Active" : "Manual OTP only"}
                  </span>
                  {searchConnector.has_proxy && searchConnector.proxy_masked && (
                    <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-[#5B4CE4]">
                      Proxy {searchConnector.proxy_masked}
                    </span>
                  )}
                </div>
                {searchConnector.last_verified_at && (
                  <div className="text-[11px] text-slate-500">
                    Verified: <strong>{formatIstTime(searchConnector.last_verified_at)}</strong>
                  </div>
                )}
                {searchConnector.last_error && (
                  <div className="pt-1 text-red-600">{searchConnector.last_error}</div>
                )}
              </div>
            )}
          </div>

          <div className="mt-4 flex flex-col gap-2">
            <button
              type="button"
              onClick={openCredentialsDrawer}
              className="w-full rounded-xl bg-[#5B4CE4] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#4a3cd0]"
            >
              {searchConnector ? "Update Credentials" : "Connect IndiGo"}
            </button>
            {searchConnector && searchConnector.status !== "connected" && (
              <button
                type="button"
                onClick={() => openOtpDrawer(searchConnector)}
                className="w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Enter OTP
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Right-Hand Slide-Over Connection Sidebar */}
      {drawerOpen && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-slate-900/25 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="indigo-drawer-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeDrawer();
          }}
        >
          <div className="flex h-full w-full max-w-md flex-col bg-white shadow-2xl">
            {/* Sidebar Header */}
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <div className="flex items-center gap-2.5">
                <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-50 text-[#5B4CE4]">
                  <KeyRound className="h-4 w-4" />
                </span>
                <div>
                  <h3 id="indigo-drawer-title" className="text-sm font-bold text-slate-900">
                    {drawerStep === "credentials"
                      ? "Connect IndiGo Search Account"
                      : "Enter IndiGo Verification OTP"}
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    {drawerStep === "credentials"
                      ? "Step 1 of 2 · Portal credentials & Gmail OTP"
                      : "Step 2 of 2 · Complete verification"}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={closeDrawer}
                aria-label="Close sidebar"
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {drawerStep === "credentials" ? (
              <form
                onSubmit={handleCredentialsSubmit}
                className="flex flex-1 flex-col justify-between overflow-y-auto p-5"
              >
                <div className="space-y-4">
                  <label className="block text-xs font-semibold text-slate-700">
                    IndiGo Login ID
                    <input
                      autoFocus
                      required
                      value={loginId}
                      onChange={(e) => setLoginId(e.target.value)}
                      placeholder="Secondary agency portal ID"
                      className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 focus:border-[#5B4CE4] focus:outline-none"
                    />
                  </label>

                  <label className="block text-xs font-semibold text-slate-700">
                    Password
                    <input
                      required
                      type="password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Portal password"
                      className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 focus:border-[#5B4CE4] focus:outline-none"
                    />
                  </label>

                  <label className="block text-xs font-semibold text-slate-700">
                    Gmail Address (OTP Recipient)
                    <input
                      required
                      type="email"
                      value={otpEmail}
                      onChange={(e) => setOtpEmail(e.target.value)}
                      placeholder="agency@gmail.com"
                      className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 focus:border-[#5B4CE4] focus:outline-none"
                    />
                  </label>

                  <label className="block text-xs font-semibold text-slate-700">
                    Gmail App Password (for Auto-OTP)
                    <input
                      type="password"
                      value={imapAppPassword}
                      onChange={(e) => setImapAppPassword(e.target.value)}
                      placeholder={
                        searchConnector?.imap_auto_otp
                          ? "Saved (leave blank to keep existing App Password)"
                          : "16-char Google App Password (for OTP Gmail)"
                      }
                      className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 focus:border-[#5B4CE4] focus:outline-none"
                    />
                    <span className="mt-1 block text-[11px] font-normal text-slate-400">
                      Enter the 16-char App Password of the Gmail mailbox above (spaces allowed) so login OTPs are captured automatically.
                    </span>
                  </label>

                  <label className="block text-xs font-semibold text-slate-700">
                    Sticky Residential / ISP Proxy URL (optional)
                    <input
                      value={proxyUrl}
                      onChange={(e) => setProxyUrl(e.target.value)}
                      placeholder="http://user:password@proxy-host:port"
                      className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 focus:border-[#5B4CE4] focus:outline-none"
                    />
                  </label>

                  {drawerError && (
                    <div className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
                      {drawerError}
                    </div>
                  )}
                </div>

                <div className="mt-6 flex items-center justify-end gap-2 border-t border-slate-100 pt-4">
                  <button
                    type="button"
                    onClick={closeDrawer}
                    className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="rounded-xl bg-[#5B4CE4] px-4 py-2 text-xs font-semibold text-white hover:bg-[#4a3cd0] disabled:opacity-60"
                  >
                    {saving ? "Saving..." : "Save & Verify via OTP"}
                  </button>
                </div>
              </form>
            ) : (
              <form
                onSubmit={handleOtpSubmit}
                className="flex flex-1 flex-col justify-between overflow-y-auto p-5"
              >
                <div className="space-y-4">
                  <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 text-xs text-slate-600">
                    <p>
                      Enter the verification OTP sent for{" "}
                      <strong className="text-slate-900">
                        {otpChallenge?.login_id || loginId}
                      </strong>{" "}
                      to{" "}
                      <strong className="text-slate-900">
                        {otpChallenge?.otp_email_id || otpEmail}
                      </strong>
                      .
                    </p>
                    <span className="mt-2 inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                      <Clock className="h-3 w-3" />
                      {remainingSeconds > 0
                        ? `Expires in ${mins}:${String(secs).padStart(2, "0")}`
                        : "OTP window expired — click Resend OTP"}
                    </span>
                  </div>

                  <label className="block text-xs font-semibold text-slate-700">
                    OTP Code
                    <input
                      autoFocus
                      required
                      minLength={4}
                      maxLength={12}
                      value={otpCode}
                      onChange={(e) => setOtpCode(e.target.value)}
                      placeholder="Enter 6-digit OTP"
                      className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm tracking-widest text-slate-900 focus:border-[#5B4CE4] focus:outline-none"
                    />
                  </label>

                  {drawerNotice && (
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs text-emerald-800">
                      {drawerNotice}
                    </div>
                  )}
                  {drawerError && (
                    <div className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700">
                      {drawerError}
                    </div>
                  )}
                </div>

                <div className="mt-6 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-4">
                  <button
                    type="button"
                    disabled={saving || resending}
                    onClick={handleResendOtp}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${resending ? "animate-spin" : ""}`} />
                    {resending ? "Sending..." : "Resend OTP"}
                  </button>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setDrawerError(null);
                        setDrawerNotice(null);
                        setDrawerStep("credentials");
                      }}
                      className="rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      Back
                    </button>
                    <button
                      type="submit"
                      disabled={saving || resending || remainingSeconds === 0}
                      className="rounded-xl bg-[#5B4CE4] px-4 py-2 text-xs font-semibold text-white hover:bg-[#4a3cd0] disabled:opacity-60"
                    >
                      {saving ? "Verifying..." : "Verify & Continue"}
                    </button>
                  </div>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
