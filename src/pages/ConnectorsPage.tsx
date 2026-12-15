import { FormEvent, useEffect, useState } from "react";
import { KeyRound, ShieldCheck } from "lucide-react";
import { connectIndigo, ConnectorPublic, listConnectors, verifyIndigoOtp } from "../lib/api";

function formatStatusLabel(status?: string): string {
  if (status === "connected") return "Connected";
  if (status === "awaiting_otp") return "Awaiting OTP";
  if (status === "error") return "Attention Needed";
  return "Not Connected";
}

export function ConnectorsPage() {
  const [connectors, setConnectors] = useState<ConnectorPublic[]>([]);
  const [editingRole, setEditingRole] = useState<"main_pnr" | "search_pricing" | null>(null);
  const [otpRole, setOtpRole] = useState<"main_pnr" | "search_pricing" | null>(null);
  const [otpCode, setOtpCode] = useState("");
  const [loginId, setLoginId] = useState("");
  const [password, setPassword] = useState("");
  const [otpEmail, setOtpEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function refresh() {
    try {
      setConnectors(await listConnectors());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load suppliers");
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  function openForm(role: "main_pnr" | "search_pricing") {
    const existing = connectors.find((c) => c.account_role === role);
    setLoginId(existing?.login_id ?? "");
    setPassword("");
    setOtpEmail(existing?.otp_email_id ?? "");
    setEditingRole(role);
    setOtpRole(null);
    setError(null);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!editingRole) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await connectIndigo({
        account_role: editingRole,
        login_id: loginId.trim(),
        password,
        otp_email_id: otpEmail.trim(),
      });
      setEditingRole(null);
      setPassword("");
      if (updated.status === "awaiting_otp") {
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
      title: "IndiGo Booking & PNR Account",
      purpose: "Used exclusively to import your agency's booked PNRs into Price Watch.",
    },
    {
      role: "search_pricing",
      title: "IndiGo Fare Search Account",
      purpose: "Used for live Flight Meta-Search and scheduled fare monitoring.",
    },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold text-slate-900">Suppliers &amp; Airline Connections</h2>
          <p className="mt-0.5 text-sm text-slate-500">
            Connect your IndiGo portal accounts and configure your OTP forwarding email for automatic login verification.
          </p>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-semibold text-slate-600">
          <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
          IndiGo Portal Integration
        </span>
      </div>

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          {error}
        </div>
      )}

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
                    <h3 className="text-sm font-bold text-slate-900">{title}</h3>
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
                    OTP Forwarding Email: <strong>{conn.otp_email_id}</strong>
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
                  className="rounded-xl bg-[#5B4CE4] px-4 py-2 text-xs font-semibold text-white hover:bg-[#4a3cd0]"
                >
                  {conn ? "Update Credentials" : "Connect IndiGo"}
                </button>
                {conn && conn.status !== "connected" && (
                  <button
                    type="button"
                    onClick={() => {
                      setOtpRole(role);
                      setOtpCode("");
                      setEditingRole(null);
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

      {otpRole && (
        <form
          onSubmit={handleOtpSubmit}
          className="space-y-4 rounded-2xl border border-emerald-200 bg-emerald-50/40 p-5"
        >
          <div>
            <h3 className="text-sm font-bold text-slate-900">
              Enter OTP for{" "}
              {otpRole === "main_pnr"
                ? "IndiGo Booking & PNR Account"
                : "IndiGo Fare Search Account"}
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              Enter the OTP received at your registered email, or forward OTP emails automatically to
              complete verification hands-free.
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
              ? "Configure IndiGo Booking & PNR Account"
              : "Configure IndiGo Fare Search Account"}
          </h3>
          <div className="grid gap-4 sm:grid-cols-3">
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
              OTP Forwarding Email
              <input
                required
                type="email"
                value={otpEmail}
                onChange={(e) => setOtpEmail(e.target.value)}
                placeholder="otp@youragency.com"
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
