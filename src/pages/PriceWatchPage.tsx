import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Activity, Check, Copy, KeyRound, Plane, RefreshCw, Search, ShieldCheck } from "lucide-react";
import {
  AlertItem,
  checkSinglePnr,
  ConnectorPublic,
  deletePnrWatch,
  listAlerts,
  listConnectors,
  listPnrWatches,
  PnrWatchItem,
  runDuePnrChecks,
  syncMainAccountPnrs,
  updatePnrWatchStatus,
} from "../lib/api";

type WatchFilter = "all" | "drops" | "active" | "paused";

const PAGE_SIZE = 50;

export function PriceWatchPage() {
  const navigate = useNavigate();
  const [watches, setWatches] = useState<PnrWatchItem[]>([]);
  const [alerts, setAlerts] = useState<AlertItem[]>([]);
  const [connectors, setConnectors] = useState<ConnectorPublic[]>([]);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<WatchFilter>("all");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [copiedPnr, setCopiedPnr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    try {
      const [w, a, c] = await Promise.all([
        listPnrWatches(),
        listAlerts(),
        listConnectors(),
      ]);
      setWatches(w);
      setAlerts(a);
      setConnectors(c);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load Price Watch data");
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function handleSyncMain() {
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await syncMainAccountPnrs();
      setStatusMessage(
        `Auto-synced ${res.fetched} PNR(s) from IndiGo Booking Account (${res.newly_enrolled} new).`
      );
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "PNR sync failed");
    } finally {
      setBusy(false);
    }
  }

  async function handleRunDue() {
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await runDuePnrChecks();
      const parts = [`Checked ${res.checked} active PNR(s)`];
      if (res.synced_fetched > 0 || res.synced_new > 0) {
        parts.unshift(`Synced ${res.synced_fetched} PNR(s) (${res.synced_new} new)`);
      }
      setStatusMessage(`${parts.join(" · ")}.`);
      if (res.sync_error) {
        setError(`Booking sync note: ${res.sync_error}`);
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Price check failed");
    } finally {
      setBusy(false);
    }
  }

  async function handleCopyPnr(pnr: string) {
    try {
      await navigator.clipboard.writeText(pnr);
      setCopiedPnr(pnr);
      setTimeout(() => setCopiedPnr((prev) => (prev === pnr ? null : prev)), 1500);
    } catch {
      // Clipboard API unavailable in non-HTTPS context
    }
  }

  const mainConn = connectors.find((c) => c.account_role === "main_pnr");
  const pricingConn = connectors.find((c) => c.account_role === "search_pricing");

  const filteredWatches = useMemo(() => {
    const q = query.trim().toUpperCase();
    return watches.filter((w) => {
      if (filter === "active" && w.status !== "active") return false;
      if (filter === "paused" && w.status !== "paused") return false;
      if (
        filter === "drops" &&
        !(
          w.last_observed_fare != null &&
          w.paid_fare - w.last_observed_fare - w.estimated_reissue_fee >= w.min_savings_alert
        )
      ) {
        return false;
      }
      if (!q) return true;
      return (
        w.pnr.toUpperCase().includes(q) ||
        w.passenger_last_name.toUpperCase().includes(q) ||
        w.flight_number.toUpperCase().includes(q) ||
        w.origin.toUpperCase().includes(q) ||
        w.destination.toUpperCase().includes(q)
      );
    });
  }, [watches, query, filter]);

  const visibleWatches = filteredWatches.slice(0, visibleCount);

  return (
    <div className="space-y-6">
      {/* Sub-navigation Pill Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => navigate("/search")}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <Plane className="h-3.5 w-3.5 text-emerald-600" />
            Flights
          </button>
          <div className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-200/80 bg-emerald-50 px-3.5 py-2 text-xs font-bold text-emerald-700">
            <Activity className="h-3.5 w-3.5" />
            Price watch
            {alerts.length > 0 && (
              <span className="ml-0.5 rounded-full bg-amber-400 px-1.5 py-0.2 text-[10px] font-bold text-slate-900">
                {alerts.length}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => navigate("/connectors")}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <KeyRound className="h-3.5 w-3.5 text-orange-500" />
            Suppliers
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={handleSyncMain}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} />
            Sync PNRs from IndiGo
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={handleRunDue}
            className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} />
            Run Price Check
          </button>
        </div>
      </div>

      {/* Auto-Fetch & Reissue Workflow Overview Bar */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-200/90 bg-slate-50/70 px-5 py-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm font-bold text-slate-900">
            <ShieldCheck className="h-4 w-4 text-emerald-600" />
            Automated IndiGo PNR Sync &amp; Price Drop Monitoring
          </div>
          <p className="text-xs text-slate-500">
            Upcoming bookings are auto-fetched from your main IndiGo portal account and monitored 4×
            daily (every 6 hours). When a fare drops below paid price, review the PNR below and
            reissue manually on IndiGo.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <button
            type="button"
            onClick={() => navigate("/connectors")}
            className={`rounded-full px-3 py-1 font-semibold ${
              mainConn?.status === "connected"
                ? "bg-emerald-50 text-emerald-700"
                : "bg-amber-50 text-amber-700 hover:bg-amber-100"
            }`}
          >
            Booking Account:{" "}
            {mainConn?.status === "connected" ? "Connected" : "Connect in Suppliers"}
          </button>
          <button
            type="button"
            onClick={() => navigate("/connectors")}
            className={`rounded-full px-3 py-1 font-semibold ${
              pricingConn?.status === "connected"
                ? "bg-emerald-50 text-emerald-700"
                : "bg-amber-50 text-amber-700 hover:bg-amber-100"
            }`}
          >
            Fare Search Account:{" "}
            {pricingConn?.status === "connected" ? "Connected" : "Connect in Suppliers"}
          </button>
        </div>
      </div>

      {statusMessage && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-medium text-emerald-800">
          {statusMessage}
        </div>
      )}
      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-2.5 text-xs font-medium text-red-700">
          {error}
        </div>
      )}

      {/* Price Drop Alert Cards — Primary Action Items for Manual Reissue */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-base font-bold text-slate-900">
            Price Drop Alerts — Ready to Reissue ({alerts.length})
          </h3>
          <span className="text-xs text-slate-400">
            Verify live fare on IndiGo and reissue manually
          </span>
        </div>

        {alerts.length === 0 ? (
          <div className="rounded-2xl border border-slate-200/90 bg-slate-50/60 p-5 text-sm text-slate-500">
            No price drops detected yet. Alerts with PNR and passenger details will appear here
            whenever a tracked flight drops below the booked fare.
          </div>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {alerts.map((a) => (
              <div
                key={a.id}
                className="rounded-2xl border border-emerald-200/90 bg-white p-4 shadow-2xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="rounded-md bg-emerald-600 px-2 py-0.5 text-xs font-bold text-white">
                      Save ₹{a.net_savings.toLocaleString("en-IN")}
                    </span>
                    <span className="text-sm font-bold text-slate-900">
                      IndiGo {a.flight_number} · {a.route.replace("-", " → ")}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyPnr(a.pnr)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs font-bold text-slate-800 hover:bg-slate-100"
                  >
                    {copiedPnr === a.pnr ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-600" /> Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3 text-slate-500" /> PNR {a.pnr}
                      </>
                    )}
                  </button>
                </div>

                <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-slate-600">
                  {a.passenger_last_name && (
                    <span>
                      Passenger: <strong>{a.passenger_last_name}</strong>
                    </span>
                  )}
                  {a.travel_date && (
                    <span>
                      Travel Date: <strong>{a.travel_date}</strong>
                    </span>
                  )}
                </div>

                <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs">
                  <span className="rounded-md bg-indigo-50 px-2 py-0.5 font-medium text-[#5B4CE4] line-through">
                    Booked ₹{a.old_fare.toLocaleString("en-IN")}
                  </span>
                  <span className="text-slate-400">→</span>
                  <span className="rounded-md bg-emerald-50 px-2 py-0.5 font-bold text-emerald-700">
                    Current ₹{a.new_fare.toLocaleString("en-IN")}
                  </span>
                </div>

                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                  <span className="inline-flex items-center gap-1 font-medium text-emerald-700">
                    <Check className="h-3 w-3" /> Check &amp; reissue manually on IndiGo
                  </span>
                  <span>
                    Alert:{" "}
                    {a.channel === "in_app"
                      ? "In-App"
                      : a.channel === "email"
                        ? "Email"
                        : "Telegram"}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Auto-Fetched Monitored PNRs Directory (Scalable for 500+ Bookings) */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-base font-bold text-slate-900">
            Monitored PNRs ({watches.length})
          </h3>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setVisibleCount(PAGE_SIZE);
                }}
                placeholder="Search PNR, surname, flight, route..."
                className="w-64 rounded-xl border border-slate-200 bg-white py-1.5 pr-3 pl-8 text-xs focus:border-[#5B4CE4] focus:outline-none"
              />
            </div>

            {(
              [
                ["all", "All"],
                ["drops", "Price Drops"],
                ["active", "Active"],
                ["paused", "Paused"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => {
                  setFilter(key);
                  setVisibleCount(PAGE_SIZE);
                }}
                className={`rounded-lg px-2.5 py-1.5 text-xs font-semibold ${
                  filter === key
                    ? "bg-[#5B4CE4] text-white"
                    : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto rounded-2xl border border-slate-200/90">
          <table className="min-w-full divide-y divide-slate-200 text-sm">
            <thead className="bg-slate-50 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">PNR &amp; Passenger</th>
                <th className="px-4 py-3">Flight &amp; Route</th>
                <th className="px-4 py-3">Booked Fare</th>
                <th className="px-4 py-3">Latest Fare</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {visibleWatches.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                    {watches.length === 0
                      ? 'No synced PNRs yet. Connect your IndiGo Booking account in Suppliers and click "Sync PNRs from IndiGo".'
                      : "No PNRs match your current filter."}
                  </td>
                </tr>
              ) : (
                visibleWatches.map((w) => {
                  const hasDrop =
                    w.last_observed_fare != null &&
                    w.paid_fare - w.last_observed_fare - w.estimated_reissue_fee >=
                      w.min_savings_alert;
                  return (
                    <tr key={w.id} className="hover:bg-slate-50/60">
                      <td className="px-4 py-3">
                        <div className="font-bold text-slate-900">{w.pnr}</div>
                        {w.passenger_last_name && (
                          <div className="text-xs text-slate-500">{w.passenger_last_name}</div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-slate-600">
                        <div className="font-medium text-slate-800">
                          {w.flight_number} · {w.origin} → {w.destination}
                        </div>
                        <div className="text-xs text-slate-400">{w.travel_date}</div>
                      </td>
                      <td className="px-4 py-3">₹{w.paid_fare.toLocaleString("en-IN")}</td>
                      <td className="px-4 py-3">
                        {w.last_observed_fare != null ? (
                          <span
                            className={`font-semibold ${
                              hasDrop ? "text-emerald-700" : "text-slate-700"
                            }`}
                          >
                            ₹{w.last_observed_fare.toLocaleString("en-IN")}
                          </span>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                            w.status === "active"
                              ? "bg-emerald-50 text-emerald-700"
                              : "bg-slate-100 text-slate-500"
                          }`}
                        >
                          {w.status === "active" ? "Active" : "Paused"}
                        </span>
                      </td>
                      <td className="space-x-2 px-4 py-3 text-right whitespace-nowrap">
                        <button
                          type="button"
                          disabled={w.status !== "active"}
                          onClick={async () => {
                            setError(null);
                            setStatusMessage(null);
                            try {
                              const res = await checkSinglePnr(w.id);
                              if (res.status === "error" && typeof res.error === "string") {
                                setError(res.error);
                              }
                              await refresh();
                            } catch (err) {
                              setError(err instanceof Error ? err.message : "Check failed");
                            }
                          }}
                          className="rounded-lg bg-[#5B4CE4] px-3 py-1 text-xs font-semibold text-white hover:bg-[#4a3cd0] disabled:opacity-50"
                        >
                          Check Now
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            setError(null);
                            try {
                              await updatePnrWatchStatus(
                                w.id,
                                w.status === "active" ? "paused" : "active"
                              );
                              await refresh();
                            } catch (err) {
                              setError(
                                err instanceof Error ? err.message : "Status update failed"
                              );
                            }
                          }}
                          className="rounded-lg border border-slate-200 bg-white px-3 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                        >
                          {w.status === "active" ? "Pause" : "Resume"}
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            setError(null);
                            setStatusMessage(null);
                            try {
                              await deletePnrWatch(w.id);
                              await refresh();
                            } catch (err) {
                              setError(err instanceof Error ? err.message : "Delete failed");
                            }
                          }}
                          className="rounded-lg border border-red-200 bg-white px-3 py-1 text-xs font-semibold text-red-600 hover:bg-red-50"
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {filteredWatches.length > visibleCount && (
          <div className="flex justify-center">
            <button
              type="button"
              onClick={() => setVisibleCount((c) => c + PAGE_SIZE)}
              className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              Show more ({visibleWatches.length} of {filteredWatches.length} shown)
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
