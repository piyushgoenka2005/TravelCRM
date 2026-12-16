import { FormEvent, useEffect, useState } from "react";
import { KeyRound, RefreshCw, ShieldCheck, Zap } from "lucide-react";
import {
  connectIndigo,
  connectIndigoNdc,
  ConnectorPublic,
  listConnectors,
  listNdcConnections,
  NdcConnectionPublic,
  syncNdcPnrs,
  verifyIndigoOtp,
} from "../lib/api";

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

export function ConnectorsPage() {
  const [ndcList, setNdcList] = useState<NdcConnectionPublic[]>([]);
  const [showNdcForm, setShowNdcForm] = useState(false);
  const [ndcEnv, setNdcEnv] = useState<"sandbox" | "production">("sandbox");
  const [agencyCode, setAgencyCode] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("https://developer.goindigo.in");

  const [connectors, setConnectors] = useState<ConnectorPublic[]>([]);
  const [editingRole, setEditingRole] = useState<"main_pnr" | "search_pricing" | null>(null);
  const [otpRole, setOtpRole] = useState<"main_pnr" | "search_pricing" | null>(null);
  const [otpCode, setOtpCode] = useState("");
  const [loginId, setLoginId] = useState("");
  const [password, setPassword] = useState("");
  const [otpEmail, setOtpEmail] = useState("");
  const [imapAppPassword, setImapAppPassword] = useState("");

  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function refresh() {
    try {
      const [ndc, portal] = await Promise.all([listNdcConnections(), listConnectors()]);
      setNdcList(ndc);
      setConnectors(portal);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load suppliers");
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  const activeNdc = ndcList[0];

  function openNdcForm() {
    if (activeNdc) {
      setNdcEnv(activeNdc.environment);
      setAgencyCode(activeNdc.agency_code);
      setClientId(activeNdc.client_id);
      setBaseUrl(activeNdc.base_url);
    }
    setClientSecret("");
    setApiKey("");
    setShowNdcForm(true);
    setEditingRole(null);
    setOtpRole(null);
    setError(null);
    setNotice(null);
  }

  async function handleNdcSubmit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await connectIndigoNdc({
        environment: ndcEnv,
        agency_code: agencyCode.trim(),
        client_id: clientId.trim(),
        client_secret: clientSecret,
        api_key: apiKey.trim() || undefined,
        base_url: baseUrl.trim() || undefined,
      });
      setShowNdcForm(false);
      setClientSecret("");
      setApiKey("");
      if (saved.status === "connected") {
        setNotice("IndiGo NDC API authorized. Token renewal is automatic (zero OTP required).");
      } else if (saved.last_error) {
        setError(saved.last_error);
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "NDC connection failed");
    } finally {
      setSaving(false);
    }
  }

  async function handleNdcSync() {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await syncNdcPnrs();
      setNotice(`Synced ${res.fetched} PNR(s) via IndiGo NDC (${res.newly_enrolled} new).`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "NDC PNR sync failed");
    } finally {
      setSaving(false);
    }
  }

  function openForm(role: "main_pnr" | "search_pricing") {
    const existing = connectors.find((c) => c.account_role === role);
    setLoginId(existing?.login_id ?? "");
    setPassword("");
    setOtpEmail(existing?.otp_email_id ?? "");
    setImapAppPassword("");
    setEditingRole(role);
    setShowNdcForm(false);
    setOtpRole(null);
    setError(null);
    setNotice(null);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!editingRole) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await connectIndigo({
        account_role: editingRole,
        login_id: loginId.trim(),
        password,
        otp_email_id: otpEmail.trim(),
        imap_app_password: imapAppPassword.trim() || undefined,
      });
      setEditingRole(null);
      setPassword("");
      setImapAppPassword("");
      if (updated.status === "connected") {
        setNotice(
          updated.imap_auto_otp
            ? "Connected to IndiGo with Gmail IMAP auto-OTP enabled for hands-free future re-login."
            : "Connected to IndiGo portal."
        );
      } else if (updated.status === "awaiting_otp") {
        setOtpRole(editingRole);
        setOtpCode("");
      } else if (updated.status === "error" && updated.last_error) {
        setError(updated.last_error);
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Connection failed");
    } finally {
      setSaving(false);
    }
  }

  async function handleOtpSubmit(e: FormEvent) {
    e.preventDefault();
    if (!otpRole) return;
    setSaving(true);
    setError(null);
    try {
      await verifyIndigoOtp({
        account_role: otpRole,
        otp_code: otpCode.trim(),
      });
      setOtpRole(null);
      setOtpCode("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "OTP verification failed");
      await refresh();
    } finally {
      setSaving(false);
    }
  }

  const roles: Array<{
    role: "main_pnr" | "search_pricing";
    title: string;
    purpose: string;
  }> = [
    {
      role: "main_pnr",
      title: "Agent Portal Booking Account (Fallback)",
      purpose: "Fallback PNR import when legacy portal bookings are not visible in NDC.",
    },
    {
      role: "search_pricing",
      title: "Agent Portal Search Account (Fallback)",
      purpose: "Optional browser fallback for live fare comparison if NDC is unavailable.",
    },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold text-slate-900">Suppliers &amp; Airline Connections</h2>
          <p className="mt-0.5 text-sm text-slate-500">
            Connect your authorized IndiGo NDC API credentials for automated 3× daily price
            monitoring, with isolated Agent Portal browser fallback.
          </p>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-semibold text-slate-600">
          <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
          API-First NDC Architecture
        </span>
      </div>

      {notice && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
          {notice}
        </div>
      )}
      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          {error}
        </div>
      )}

      {/* Primary: IndiGo NDC Developer Portal API */}
      <div className="rounded-2xl border border-indigo-200/90 bg-indigo-50/30 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#5B4CE4] text-white">
              <Zap className="h-5 w-5" />
            </span>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-base font-bold text-slate-900">IndiGo NDC API (Primary)</h3>
                <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-[11px] font-semibold text-[#5B4CE4]">
                  Auto Token Renewal · No OTP
                </span>
              </div>
              <p className="mt-1 text-xs text-slate-600">
                Authorized developer.goindigo.in credentials for PNR import and 3× daily comparable
                fare checks (06:00, 14:00, 22:00 IST).
              </p>
            </div>
          </div>

          <span
            className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
              activeNdc?.status === "connected"
                ? "bg-emerald-50 text-emerald-700"
                : activeNdc?.status === "error"
                  ? "bg-red-50 text-red-700"
                  : "bg-slate-200/70 text-slate-600"
            }`}
          >
            {formatStatusLabel(activeNdc?.status)}
          </span>
        </div>

        {activeNdc && (
          <div className="mt-4 grid gap-2 rounded-xl border border-slate-200/80 bg-white p-3.5 text-xs text-slate-700 sm:grid-cols-4">
            <div>
              Agency: <strong>{activeNdc.agency_code || "—"}</strong> ({activeNdc.environment})
            </div>
            <div>
              Client ID: <strong>{activeNdc.client_id}</strong>
            </div>
            <div>
              Token Expires: <strong>{formatIstTime(activeNdc.token_expires_at)}</strong>
            </div>
            <div>
              Last Sync: <strong>{formatIstTime(activeNdc.last_synced_at)}</strong>
            </div>
            {activeNdc.last_error && (
              <div className="text-red-600 sm:col-span-4">{activeNdc.last_error}</div>
            )}
          </div>
        )}

        <div className="mt-4 flex flex-wrap gap-2">
          <button
            type="button"
            disabled={saving}
            onClick={openNdcForm}
            className="rounded-xl bg-[#5B4CE4] px-4 py-2 text-xs font-semibold text-white hover:bg-[#4a3cd0] disabled:opacity-60"
          >
            {activeNdc ? "Update NDC Credentials" : "Connect IndiGo NDC"}
          </button>
          {activeNdc?.status === "connected" && (
            <button
              type="button"
              disabled={saving}
              onClick={handleNdcSync}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${saving ? "animate-spin" : ""}`} />
              Sync Active PNRs
            </button>
          )}
        </div>
      </div>

      {showNdcForm && (
        <form
          onSubmit={handleNdcSubmit}
          className="space-y-4 rounded-2xl border border-indigo-200 bg-white p-5 shadow-xs"
        >
          <h3 className="text-sm font-bold text-slate-900">Configure IndiGo NDC API Credentials</h3>
          <div className="grid gap-4 sm:grid-cols-3">
            <label className="text-xs font-semibold text-slate-600">
              Environment
              <select
                value={ndcEnv}
                onChange={(e) => setNdcEnv(e.target.value as "sandbox" | "production")}
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#5B4CE4] focus:outline-none"
              >
                <option value="sandbox">Sandbox</option>
                <option value="production">Production</option>
              </select>
            </label>
            <label className="text-xs font-semibold text-slate-600">
              Agency / Organization Code
              <input
                value={agencyCode}
                onChange={(e) => setAgencyCode(e.target.value)}
                placeholder="e.g. KTCCU336"
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#5B4CE4] focus:outline-none"
              />
            </label>
            <label className="text-xs font-semibold text-slate-600">
              NDC Gateway Base URL
              <input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://developer.goindigo.in"
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#5B4CE4] focus:outline-none"
              />
            </label>
            <label className="text-xs font-semibold text-slate-600">
              Client ID
              <input
                required
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                placeholder="NDC OAuth Client ID"
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#5B4CE4] focus:outline-none"
              />
            </label>
            <label className="text-xs font-semibold text-slate-600">
              Client Secret
              <input
                required
                type="password"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                placeholder="NDC OAuth Client Secret"
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#5B4CE4] focus:outline-none"
              />
            </label>
            <label className="text-xs font-semibold text-slate-600">
              API Key (optional)
              <input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="X-Api-Key if required"
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#5B4CE4] focus:outline-none"
              />
            </label>
          </div>
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={saving}
              className="rounded-xl bg-[#5B4CE4] px-4 py-2 text-xs font-semibold text-white hover:bg-[#4a3cd0] disabled:opacity-60"
            >
              {saving ? "Authorizing..." : "Save & Authorize NDC Token"}
            </button>
            <button
              type="button"
              onClick={() => setShowNdcForm(false)}
              className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* Isolated Fallback: Agent Portal Browser + OTP */}
      <div className="space-y-3 border-t border-slate-100 pt-4">
        <div>
          <h3 className="text-sm font-bold text-slate-800">
            Agent Portal Browser Fallback (Isolated)
          </h3>
          <p className="text-xs text-slate-500">
            Separate from NDC API credentials. Retained strictly as an authorized fallback for
            portal-only operations.
          </p>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          {roles.map(({ role, title, purpose }) => {
            const conn = connectors.find((c) => c.account_role === role);
            return (
              <div
                key={role}
                className="rounded-2xl border border-slate-200/90 bg-slate-50/60 p-5"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-3">
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-orange-50 text-orange-600">
                      <KeyRound className="h-5 w-5" />
                    </span>
                    <div>
                      <h4 className="text-sm font-bold text-slate-900">{title}</h4>
                      <p className="mt-1 text-xs text-slate-500">{purpose}</p>
                    </div>
                  </div>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                      conn?.status === "connected"
                        ? "bg-emerald-50 text-emerald-700"
                        : conn?.status === "awaiting_otp"
                          ? "bg-amber-50 text-amber-700"
                          : conn?.status === "error"
                            ? "bg-red-50 text-red-700"
                            : "bg-slate-200/70 text-slate-600"
                    }`}
                  >
                    {formatStatusLabel(conn?.status)}
                  </span>
                </div>

                {conn && (
                  <div className="mt-4 space-y-1 rounded-xl border border-slate-200/80 bg-white p-3.5 text-xs text-slate-700">
                    <div>
                      Login ID: <strong>{conn.login_id}</strong>
                    </div>
                    <div>
                      OTP Gmail: <strong>{conn.otp_email_id}</strong>{" "}
                      <span
                        className={`ml-1.5 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                          conn.imap_auto_otp
                            ? "bg-emerald-50 text-emerald-700"
                            : "bg-slate-100 text-slate-500"
                        }`}
                      >
                        {conn.imap_auto_otp ? "Auto-OTP Active" : "Manual OTP only"}
                      </span>
                    </div>
                    {conn.last_error && (
                      <div className="pt-1 text-red-600">{conn.last_error}</div>
                    )}
                  </div>
                )}

                <div className="mt-4 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => openForm(role)}
                    className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                  >
                    {conn ? "Update Fallback Credentials" : "Configure Fallback"}
                  </button>
                  {conn && conn.status !== "connected" && (
                    <button
                      type="button"
                      onClick={() => {
                        setOtpRole(role);
                        setOtpCode("");
                        setEditingRole(null);
                        setShowNdcForm(false);
                        setError(null);
                      }}
                      className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      Enter OTP
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {otpRole && (
        <form
          onSubmit={handleOtpSubmit}
          className="space-y-4 rounded-2xl border border-emerald-200 bg-emerald-50/40 p-5"
        >
          <div>
            <h3 className="text-sm font-bold text-slate-900">
              Enter OTP for{" "}
              {otpRole === "main_pnr"
                ? "Agent Portal Booking Fallback"
                : "Agent Portal Search Fallback"}
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              Enter the OTP received at your registered email, or forward OTP emails automatically to
              complete fallback verification.
            </p>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <label className="text-xs font-semibold text-slate-600">
              OTP Code
              <input
                required
                value={otpCode}
                onChange={(e) => setOtpCode(e.target.value)}
                placeholder="6-digit OTP"
                className="mt-1 block w-48 rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#5B4CE4] focus:outline-none"
              />
            </label>
            <button
              type="submit"
              disabled={saving}
              className="rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
            >
              {saving ? "Verifying..." : "Verify & Connect"}
            </button>
            <button
              type="button"
              onClick={() => setOtpRole(null)}
              className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {editingRole && (
        <form
          onSubmit={handleSubmit}
          className="space-y-4 rounded-2xl border border-indigo-200 bg-indigo-50/30 p-5"
        >
          <h3 className="text-sm font-bold text-slate-900">
            {editingRole === "main_pnr"
              ? "Configure Agent Portal Booking Fallback"
              : "Configure Agent Portal Search Fallback"}
          </h3>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="text-xs font-semibold text-slate-600">
              IndiGo Login ID
              <input
                required
                value={loginId}
                onChange={(e) => setLoginId(e.target.value)}
                placeholder="Agency portal ID"
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#5B4CE4] focus:outline-none"
              />
            </label>
            <label className="text-xs font-semibold text-slate-600">
              Password
              <input
                required
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Portal password"
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#5B4CE4] focus:outline-none"
              />
            </label>
            <label className="text-xs font-semibold text-slate-600">
              Gmail Address (OTP Recipient)
              <input
                required
                type="email"
                value={otpEmail}
                onChange={(e) => setOtpEmail(e.target.value)}
                placeholder="agency@gmail.com"
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#5B4CE4] focus:outline-none"
              />
            </label>
            <label className="text-xs font-semibold text-slate-600">
              Gmail App Password (for Auto-OTP)
              <input
                type="password"
                value={imapAppPassword}
                onChange={(e) => setImapAppPassword(e.target.value)}
                placeholder="16-char Google App Password (leave blank to keep existing)"
                className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#5B4CE4] focus:outline-none"
              />
              <span className="mt-1 block text-[11px] font-normal text-slate-400">
                Enables automatic Gmail OTP capture whenever IndiGo session expires (~15–30 min).
              </span>
            </label>
          </div>
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={saving}
              className="rounded-xl bg-[#5B4CE4] px-4 py-2 text-xs font-semibold text-white hover:bg-[#4a3cd0] disabled:opacity-60"
            >
              {saving ? "Saving..." : "Save & Verify via OTP"}
            </button>
            <button
              type="button"
              onClick={() => setEditingRole(null)}
              className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
