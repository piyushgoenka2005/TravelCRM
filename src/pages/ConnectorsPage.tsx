import { FormEvent, useEffect, useState } from "react";
import { connectIndigo, ConnectorPublic, listConnectors } from "../lib/api";

export function ConnectorsPage() {
  const [connectors, setConnectors] = useState<ConnectorPublic[]>([]);
  const [editingRole, setEditingRole] = useState<"main_pnr" | "search_pricing" | null>(null);
  const [loginId, setLoginId] = useState("");
  const [password, setPassword] = useState("");
  const [otpEmail, setOtpEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function refresh() {
    try {
      setConnectors(await listConnectors());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load connectors");
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  function openForm(role: "main_pnr" | "search_pricing") {
    const existing = connectors.find((c) => c.account_role === role);
    setLoginId(existing?.login_id ?? "");
    setPassword("");
    setOtpEmail(existing?.otp_email_id ?? `otp+${role}@yourdomain.com`);
    setEditingRole(role);
    setError(null);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!editingRole) return;
    setSaving(true);
    setError(null);
    try {
      await connectIndigo({
        account_role: editingRole,
        login_id: loginId.trim(),
        password,
        otp_email_id: otpEmail.trim(),
      });
      setEditingRole(null);
      setPassword("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Connection failed");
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
      title: "Main IndiGo Account (PNR Import Only)",
      purpose: "Used strictly for low-frequency PNR retrieval. Never used for search/price polling.",
    },
    {
      role: "search_pricing",
      title: "Secondary IndiGo Account (Search & Pricing)",
      purpose: "Handles all Meta-Search queries and scheduled Price Watch fare checks.",
    },
  ];

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-slate-900">IndiGo Connectors &amp; OTP Webhook</h2>
        <p className="text-sm text-slate-600">
          Isolate PNR fetching from high-frequency pricing checks. Forward supplier OTP emails to{" "}
          <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs">
            POST /api/v1/webhooks/inbound-email
          </code>
          .
        </p>
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          {error}
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-2">
        {roles.map(({ role, title, purpose }) => {
          const conn = connectors.find((c) => c.account_role === role);
          return (
            <div key={role} className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="text-base font-bold text-slate-900">{title}</h3>
                  <p className="mt-1 text-xs text-slate-600">{purpose}</p>
                </div>
                <span
                  className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                    conn?.status === "connected"
                      ? "bg-emerald-50 text-emerald-700"
                      : conn?.status === "awaiting_otp"
                        ? "bg-amber-50 text-amber-700"
                        : "bg-slate-100 text-slate-600"
                  }`}
                >
                  {conn?.status ?? "not_connected"}
                </span>
              </div>

              {conn && (
                <div className="mt-4 space-y-1 rounded-lg bg-slate-50 p-3 text-xs text-slate-700">
                  <div>
                    Login ID: <strong>{conn.login_id}</strong>
                  </div>
                  <div>
                    OTP Forwarding Email: <strong>{conn.otp_email_id}</strong>
                  </div>
                </div>
              )}

              <button
                type="button"
                onClick={() => openForm(role)}
                className="mt-4 rounded-lg bg-teal-600 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-700"
              >
                {conn ? "Update Credentials" : "Connect IndiGo"}
              </button>
            </div>
          );
        })}
      </div>

      {editingRole && (
        <form
          onSubmit={handleSubmit}
          className="space-y-4 rounded-xl border border-teal-200 bg-white p-5 shadow-xs"
        >
          <h3 className="text-base font-bold text-slate-900">
            Configure IndiGo ({editingRole === "main_pnr" ? "Main PNR Account" : "Search/Pricing Account"})
          </h3>
          <div className="grid gap-4 sm:grid-cols-3">
            <label className="text-xs font-medium text-slate-600">
              IndiGo Login ID
              <input
                required
                value={loginId}
                onChange={(e) => setLoginId(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </label>
            <label className="text-xs font-medium text-slate-600">
              Password (stored encrypted)
              <input
                required
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </label>
            <label className="text-xs font-medium text-slate-600">
              OTP Forwarding Email ID
              <input
                required
                type="email"
                value={otpEmail}
                onChange={(e) => setOtpEmail(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </label>
          </div>
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-teal-600 px-4 py-2 text-sm font-semibold text-white hover:bg-teal-700 disabled:opacity-60"
            >
              {saving ? "Saving..." : "Save & Await OTP"}
            </button>
            <button
              type="button"
              onClick={() => setEditingRole(null)}
              className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
