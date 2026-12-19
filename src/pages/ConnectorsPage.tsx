import { FormEvent, useEffect, useState } from "react";
import { KeyRound, ShieldCheck } from "lucide-react";
import { OtpPromptModal } from "../components/OtpPromptModal";
import {
  connectIndigo,
  ConnectorPublic,
  listConnectors,
  OtpChallenge,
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
  const [connectors, setConnectors] = useState<ConnectorPublic[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [otpChallenge, setOtpChallenge] = useState<OtpChallenge | null>(null);
  const [loginId, setLoginId] = useState("");
  const [password, setPassword] = useState("");
  const [otpEmail, setOtpEmail] = useState("");
  const [imapAppPassword, setImapAppPassword] = useState("");
  const [proxyUrl, setProxyUrl] = useState("");

  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function refresh() {
    try {
      const portal = await listConnectors();
      setConnectors(portal.filter((c) => c.account_role === "search_pricing"));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load suppliers");
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  const searchConnector = connectors.find((c) => c.account_role === "search_pricing");

  function openForm() {
    setLoginId(searchConnector?.login_id ?? "");
    setPassword("");
    setOtpEmail(searchConnector?.otp_email_id ?? "");
    setImapAppPassword("");
    setProxyUrl("");
    setShowForm(true);
    setOtpChallenge(null);
    setError(null);
    setNotice(null);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await connectIndigo({
        account_role: "search_pricing",
        login_id: loginId.trim(),
        password,
        otp_email_id: otpEmail.trim(),
        imap_app_password: imapAppPassword.trim() || undefined,
        proxy_url: proxyUrl.trim() || undefined,
      });
      setShowForm(false);
      setPassword("");
      setImapAppPassword("");
      setProxyUrl("");
      if (updated.status === "connected") {
        setNotice(
          updated.imap_auto_otp
            ? "Connected to IndiGo with Gmail IMAP auto-OTP enabled for hands-free future re-login."
            : "Connected to IndiGo portal."
        );
      } else if (updated.status === "awaiting_otp") {
        setOtpChallenge({
          account_role: "search_pricing",
          otp_email_id: updated.otp_email_id,
          login_id: updated.login_id,
          challenge_id: updated.otp_challenge_id ?? null,
          expires_at: updated.otp_challenge_expires_at ?? null,
          message: `OTP sent to ${updated.otp_email_id}`,
        });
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
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
          {notice}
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
                {searchConnector.last_keepalive_at && (
                  <div className="text-[11px] text-slate-500">
                    Keepalive: <strong>{formatIstTime(searchConnector.last_keepalive_at)}</strong>
                  </div>
                )}
                {searchConnector.last_error && (
                  <div className="pt-1 text-red-600">{searchConnector.last_error}</div>
                )}
              </div>
            )}
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={openForm}
              className="w-full rounded-xl bg-[#5B4CE4] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#4a3cd0]"
            >
              {searchConnector ? "Update Credentials" : "Connect IndiGo"}
            </button>
            {searchConnector && searchConnector.status !== "connected" && (
              <button
                type="button"
                onClick={() => {
                  setOtpChallenge({
                    account_role: "search_pricing",
                    otp_email_id: searchConnector.otp_email_id,
                    login_id: searchConnector.login_id,
                    message: `Enter OTP sent to ${searchConnector.otp_email_id}`,
                  });
                  setShowForm(false);
                  setError(null);
                }}
                className="w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Enter OTP
              </button>
            )}
          </div>
        </div>
      </div>

      {showForm && (
        <form
          onSubmit={handleSubmit}
          className="space-y-4 rounded-2xl border border-indigo-200 bg-indigo-50/30 p-5"
        >
          <h3 className="text-sm font-bold text-slate-900">Configure IndiGo Search Account</h3>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="text-xs font-semibold text-slate-600">
              IndiGo Login ID
              <input
                required
                value={loginId}
                onChange={(e) => setLoginId(e.target.value)}
                placeholder="Secondary agency portal ID"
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
                Optional: leaves manual web OTP dialog active unless configured.
              </span>
            </label>
            <label className="text-xs font-semibold text-slate-600 sm:col-span-2">
              Sticky Residential / ISP Proxy URL (optional)
              <input
                value={proxyUrl}
                onChange={(e) => setProxyUrl(e.target.value)}
                placeholder="http://user:password@proxy-host:port (leave blank for direct connection)"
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
              {saving ? "Saving..." : "Save & Verify via OTP"}
            </button>
            <button
              type="button"
              onClick={() => setShowForm(false)}
              className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      <OtpPromptModal
        challenge={otpChallenge}
        timeoutSeconds={180}
        onClose={() => setOtpChallenge(null)}
        onVerified={async () => {
          setOtpChallenge(null);
          setNotice("OTP verified and IndiGo search session connected.");
          await refresh();
        }}
      />
    </div>
  );
}
