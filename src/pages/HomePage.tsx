import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Activity, KeyRound, Plane, RefreshCw, Search, ShieldCheck } from "lucide-react";
import {
  AlertItem,
  checkSinglePnr,
  ConnectorPublic,
  listAlerts,
  listConnectors,
  listNdcConnections,
  listPnrWatches,
  NdcConnectionPublic,
  PnrWatchItem,
  runDuePnrChecks,
  syncMainAccountPnrs,
  syncNdcPnrs,
} from "../lib/api";

function getGreeting(): string {
  const hour = new Date().getHours();
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

export function HomePage() {
  const navigate = useNavigate();
  const [watches, setWatches] = useState<PnrWatchItem[]>([]);
  const [alerts, setAlerts] = useState<AlertItem[]>([]);
  const [connectors, setConnectors] = useState<ConnectorPublic[]>([]);
  const [ndcConnections, setNdcConnections] = useState<NdcConnectionPublic[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  async function loadAll() {
    try {
      const [w, a, c, ndc] = await Promise.all([
        listPnrWatches(),
        listAlerts(),
        listConnectors(),
        listNdcConnections(),
      ]);
      setWatches(w);
      setAlerts(a);
      setConnectors(c);
      setNdcConnections(ndc);
    } catch {
      // Keep dashboard graceful if backend isn't reachable yet
    }
  }

  useEffect(() => {
    void loadAll();
  }, []);

  async function handleQuickCheck() {
    setBusy(true);
    setNotice(null);
    try {
      const res = await runDuePnrChecks();
      setNotice(`Checked ${res.checked} active PNR watch(es).`);
      await loadAll();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Could not run PNR checks");
    } finally {
      setBusy(false);
    }
  }

  const ndcConnected = ndcConnections.some((n) => n.status === "connected");

  async function handleSyncMain() {
    setBusy(true);
    setNotice(null);
    try {
      const res = ndcConnected ? await syncNdcPnrs() : await syncMainAccountPnrs();
      setNotice(`Synced ${res.fetched} PNR(s) from IndiGo (${res.newly_enrolled} new).`);
      await loadAll();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "PNR sync failed");
    } finally {
      setBusy(false);
    }
  }

  const todayLabel = new Date().toLocaleDateString("en-IN", {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
  const activeCount = watches.filter((w) => w.status === "active").length;
  const connectedCount =
    (ndcConnected ? 1 : 0) + connectors.filter((c) => c.status === "connected").length;

  return (
    <div className="space-y-6">
      {/* Greeting + Quick Action Pills (Screenshot 1 Layout) */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-slate-900">
            {getGreeting()}
          </h2>
          <p className="mt-0.5 text-sm text-slate-500">
            {todayLabel} · {alerts.length} price-drop alert{alerts.length === 1 ? "" : "s"} ·{" "}
            {activeCount} active PNR watch{activeCount === 1 ? "" : "es"}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-slate-400">Quick actions</span>
          <button
            type="button"
            onClick={() => navigate("/search")}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <Plane className="h-3.5 w-3.5 text-emerald-600" />
            Search Flights
          </button>
          <button
            type="button"
            onClick={() => navigate("/bookings/price-watch")}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <Activity className="h-3.5 w-3.5 text-[#5B4CE4]" />
            Price Watch
          </button>
        </div>
      </div>

      {notice && (
        <div className="rounded-xl border border-indigo-200 bg-indigo-50/70 px-4 py-2.5 text-xs font-medium text-indigo-900">
          {notice}
        </div>
      )}

      {/* Main 2-Column Split Matching Screenshot 1 */}
      <div className="grid gap-5 lg:grid-cols-3">
        {/* Left 2 Columns: Price Watch Opportunities / Monitored PNRs */}
        <div className="rounded-2xl border border-slate-200/90 bg-slate-50/60 p-5 lg:col-span-2">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-slate-900">
              Price watch &amp; PNR monitor
            </h3>
            <span className="text-xs text-slate-400">sorted by latest savings</span>
          </div>

          {alerts.length === 0 && watches.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-200 bg-white p-8 text-center">
              <p className="text-sm font-semibold text-slate-800">No synced PNRs yet</p>
              <p className="mt-1 text-xs text-slate-500">
                Active bookings are automatically synced from your authorized IndiGo NDC API
                (or Portal fallback) and checked 3× daily at 06:00, 14:00, and 22:00 IST.
              </p>
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleSyncMain}
                  className="rounded-xl bg-[#5B4CE4] px-4 py-2 text-xs font-semibold text-white hover:bg-[#4a3cd0] disabled:opacity-60"
                >
                  Sync PNRs from IndiGo
                </button>
                <button
                  type="button"
                  onClick={() => navigate("/connectors")}
                  className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  Connect IndiGo Accounts
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-2.5">
              {alerts.map((alert) => (
                <div
                  key={alert.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200/80 bg-white px-4 py-3"
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="rounded-md bg-emerald-600 px-2 py-0.5 text-[11px] font-bold text-white">
                        Drop ₹{(alert.price_difference ?? alert.net_savings).toLocaleString("en-IN")}
                      </span>
                      <span className="text-sm font-semibold text-slate-900">
                        IndiGo {alert.flight_number} · {alert.route.replace("-", " → ")}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-slate-500">
                      PNR {alert.pnr}
                      {alert.passenger_last_name ? ` (${alert.passenger_last_name})` : ""}
                      {alert.travel_date ? ` · ${alert.travel_date}` : ""} · Original ₹
                      {alert.old_fare.toLocaleString("en-IN")} → Current ₹
                      {alert.new_fare.toLocaleString("en-IN")}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() => navigate("/bookings/price-watch")}
                    className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    View Alert
                  </button>
                </div>
              ))}

              {watches.slice(0, 5).map((watch) => (
                <div
                  key={watch.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200/80 bg-white px-4 py-3"
                >
                  <div>
                    <p className="text-sm font-semibold text-slate-900">
                      PNR {watch.pnr}
                      {watch.passenger_last_name ? ` · ${watch.passenger_last_name}` : ""} ·{" "}
                      {watch.flight_number} ({watch.origin} → {watch.destination})
                    </p>
                    <p className="mt-0.5 text-xs text-slate-500">
                      Travel {watch.travel_date} · Paid ₹{watch.paid_fare.toLocaleString("en-IN")}
                      {watch.last_observed_fare != null
                        ? ` · Latest ₹${watch.last_observed_fare.toLocaleString("en-IN")}`
                        : ""}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <span
                      className={`text-xs font-medium ${
                        watch.status === "active" ? "text-emerald-700" : "text-slate-400"
                      }`}
                    >
                      {watch.status === "active" ? "Active" : "Paused"}
                    </span>
                    <button
                      type="button"
                      disabled={watch.status !== "active" || busy}
                      onClick={async () => {
                        setBusy(true);
                        setNotice(null);
                        try {
                          const res = await checkSinglePnr(watch.id);
                          if (res.status === "error" && typeof res.error === "string") {
                            setNotice(res.error);
                          }
                          await loadAll();
                        } catch (err) {
                          setNotice(err instanceof Error ? err.message : "Could not check PNR");
                        } finally {
                          setBusy(false);
                        }
                      }}
                      className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      Check
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Right Column: Quick Access Grid (Adapted from Screenshot 1) */}
        <div className="rounded-2xl border border-slate-200/90 bg-slate-50/60 p-5">
          <h3 className="mb-4 text-sm font-bold text-slate-900">Quick access</h3>
          <div className="grid grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => navigate("/search")}
              className="flex flex-col items-center justify-center gap-2 rounded-xl border border-slate-200/80 bg-white p-4 text-center transition hover:border-indigo-200 hover:bg-indigo-50/40"
            >
              <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-blue-50 text-blue-600">
                <Search className="h-5 w-5" />
              </span>
              <span className="text-xs font-semibold text-slate-700">Flight Search</span>
            </button>

            <button
              type="button"
              onClick={() => navigate("/bookings/price-watch")}
              className="flex flex-col items-center justify-center gap-2 rounded-xl border border-slate-200/80 bg-white p-4 text-center transition hover:border-emerald-200 hover:bg-emerald-50/40"
            >
              <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-50 text-emerald-600">
                <Activity className="h-5 w-5" />
              </span>
              <span className="text-xs font-semibold text-slate-700">Price watch</span>
            </button>

            <button
              type="button"
              onClick={() => navigate("/connectors")}
              className="flex flex-col items-center justify-center gap-2 rounded-xl border border-slate-200/80 bg-white p-4 text-center transition hover:border-orange-200 hover:bg-orange-50/40"
            >
              <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-orange-50 text-orange-600">
                <KeyRound className="h-5 w-5" />
              </span>
              <span className="text-xs font-semibold text-slate-700">Suppliers</span>
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={handleQuickCheck}
              className="flex flex-col items-center justify-center gap-2 rounded-xl border border-slate-200/80 bg-white p-4 text-center transition hover:border-purple-200 hover:bg-purple-50/40 disabled:opacity-60"
            >
              <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-purple-50 text-[#5B4CE4]">
                <RefreshCw className={`h-5 w-5 ${busy ? "animate-spin" : ""}`} />
              </span>
              <span className="text-xs font-semibold text-slate-700">Run Checks</span>
            </button>
          </div>

          <div className="mt-4 rounded-xl border border-slate-200/80 bg-white p-3.5">
            <div className="flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800">
                <ShieldCheck className="h-4 w-4 text-emerald-600" />
                Supplier Connections
              </span>
              <span className="text-slate-500">
                {ndcConnected ? "NDC Connected" : `${connectedCount} connected`}
              </span>
            </div>
            <p className="mt-1 text-[11px] text-slate-500">
              Primary IndiGo NDC API handles PNR sync and 3× daily monitoring; Agent Portal remains
              available as isolated fallback.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
