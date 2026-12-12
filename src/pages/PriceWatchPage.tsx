import { FormEvent, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Activity, Check, KeyRound, Plane, RefreshCw } from "lucide-react";
import { AirportSelect } from "../components/AirportSelect";
import {
  AlertItem,
  checkSinglePnr,
  createPnrWatch,
  deletePnrWatch,
  listAlerts,
  listPnrWatches,
  PnrWatchItem,
  runDuePnrChecks,
  syncMainAccountPnrs,
  updatePnrWatchStatus,
} from "../lib/api";

export function PriceWatchPage() {
  const navigate = useNavigate();
  const [watches, setWatches] = useState<PnrWatchItem[]>([]);
  const [alerts, setAlerts] = useState<AlertItem[]>([]);
  const [pnr, setPnr] = useState("");
  const [lastName, setLastName] = useState("");
  const [origin, setOrigin] = useState("CCU");
  const [destination, setDestination] = useState("DEL");
  const [travelDate, setTravelDate] = useState(() =>
    new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10)
  );
  const [flightNumber, setFlightNumber] = useState("");
  const [paidFare, setPaidFare] = useState(5800);
  const [reissueFee, setReissueFee] = useState(300);
  const [minSavings, setMinSavings] = useState(200);
  const [notifyTarget, setNotifyTarget] = useState("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    try {
      const [w, a] = await Promise.all([listPnrWatches(), listAlerts()]);
      setWatches(w);
      setAlerts(a);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load PNR watches");
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setStatusMessage(null);
    try {
      await createPnrWatch({
        pnr: pnr.trim().toUpperCase(),
        passenger_last_name: lastName.trim().toUpperCase(),
        origin: origin.trim().toUpperCase(),
        destination: destination.trim().toUpperCase(),
        travel_date: travelDate,
        flight_number: flightNumber.trim().toUpperCase(),
        cabin: "Economy",
        paid_fare: paidFare,
        estimated_reissue_fee: reissueFee,
        min_savings_alert: minSavings,
        notify_target: notifyTarget.trim() || undefined,
      });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add PNR");
    }
  }

  async function handleSyncMain() {
    setError(null);
    try {
      const res = await syncMainAccountPnrs();
      setStatusMessage(`Imported ${res.fetched} PNR(s) from IndiGo (${res.newly_enrolled} new).`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "PNR sync failed");
    }
  }

  async function handleRunDue() {
    setError(null);
    try {
      const res = await runDuePnrChecks();
      setStatusMessage(`Checked ${res.checked} active PNR(s).`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Batch check failed");
    }
  }

  return (
    <div className="space-y-6">
      {/* Sub-navigation Pill Strip Matching Screenshot 3 */}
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

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={handleSyncMain}
            className="rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            Import PNRs
          </button>
          <button
            type="button"
            onClick={handleRunDue}
            className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-700"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Run Due Checks
          </button>
        </div>
      </div>

      {/* Enroll PNR Form */}
      <form
        onSubmit={handleCreate}
        className="grid gap-3 rounded-2xl border border-slate-200/90 bg-slate-50/70 p-5 sm:grid-cols-5"
      >
        <label className="text-xs font-semibold text-slate-600">
          PNR
          <input
            required
            value={pnr}
            onChange={(e) => setPnr(e.target.value)}
            placeholder="e.g. AB12CD"
            className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm font-semibold uppercase focus:border-[#5B4CE4] focus:outline-none"
          />
        </label>
        <label className="text-xs font-semibold text-slate-600">
          Last Name
          <input
            value={lastName}
            onChange={(e) => setLastName(e.target.value)}
            placeholder="Passenger surname"
            className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm uppercase focus:border-[#5B4CE4] focus:outline-none"
          />
        </label>
        <AirportSelect label="Origin" value={origin} onChange={setOrigin} />
        <AirportSelect label="Destination" value={destination} onChange={setDestination} />
        <label className="text-xs font-semibold text-slate-600">
          Travel Date
          <input
            type="date"
            value={travelDate}
            onChange={(e) => setTravelDate(e.target.value)}
            className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#5B4CE4] focus:outline-none"
          />
        </label>
        <label className="text-xs font-semibold text-slate-600">
          Flight #
          <input
            required
            value={flightNumber}
            onChange={(e) => setFlightNumber(e.target.value)}
            placeholder="e.g. 6E-204"
            className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm uppercase focus:border-[#5B4CE4] focus:outline-none"
          />
        </label>
        <label className="text-xs font-semibold text-slate-600">
          Paid Fare (₹)
          <input
            type="number"
            value={paidFare}
            onChange={(e) => setPaidFare(Number(e.target.value))}
            className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#5B4CE4] focus:outline-none"
          />
        </label>
        <label className="text-xs font-semibold text-slate-600">
          Est. Reissue Fee (₹)
          <input
            type="number"
            value={reissueFee}
            onChange={(e) => setReissueFee(Number(e.target.value))}
            className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#5B4CE4] focus:outline-none"
          />
        </label>
        <label className="text-xs font-semibold text-slate-600">
          Min Net Savings (₹)
          <input
            type="number"
            value={minSavings}
            onChange={(e) => setMinSavings(Number(e.target.value))}
            className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#5B4CE4] focus:outline-none"
          />
        </label>
        <div className="flex items-end gap-2">
          <label className="flex-1 text-xs font-semibold text-slate-600">
            Notify Email (opt.)
            <input
              value={notifyTarget}
              onChange={(e) => setNotifyTarget(e.target.value)}
              placeholder="agent@agency.com"
              className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:border-[#5B4CE4] focus:outline-none"
            />
          </label>
          <button
            type="submit"
            className="rounded-xl bg-[#5B4CE4] px-4 py-2 text-sm font-semibold text-white hover:bg-[#4a3cd0]"
          >
            Enroll
          </button>
        </div>
      </form>

      {statusMessage && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
          {statusMessage}
        </div>
      )}
      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          {error}
        </div>
      )}

      {/* Monitored PNRs Table */}
      <div className="space-y-3">
        <h3 className="text-base font-bold text-slate-900">Monitored PNRs ({watches.length})</h3>
        <div className="overflow-hidden rounded-2xl border border-slate-200/90 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50 text-xs font-semibold text-slate-500 uppercase">
              <tr>
                <th className="px-4 py-3">PNR</th>
                <th className="px-4 py-3">Flight &amp; Route</th>
                <th className="px-4 py-3">Paid Fare</th>
                <th className="px-4 py-3">Latest Observed</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {watches.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center text-slate-500">
                    No PNRs enrolled yet. Click &ldquo;Import PNRs&rdquo; or enroll one above.
                  </td>
                </tr>
              ) : (
                watches.map((w) => (
                  <tr key={w.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3 font-bold text-slate-900">{w.pnr}</td>
                    <td className="px-4 py-3 text-slate-700">
                      {w.flight_number} · {w.origin} → {w.destination} ({w.travel_date})
                    </td>
                    <td className="px-4 py-3">₹{w.paid_fare.toLocaleString("en-IN")}</td>
                    <td className="px-4 py-3">
                      {w.last_observed_fare != null
                        ? `₹${w.last_observed_fare.toLocaleString("en-IN")}`
                        : "Not checked"}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                          w.status === "active"
                            ? "bg-emerald-50 text-emerald-700"
                            : "bg-slate-100 text-slate-600"
                        }`}
                      >
                        {w.status === "active" ? "Active" : "Paused"}
                      </span>
                    </td>
                    <td className="space-x-2 px-4 py-3 text-right">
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
                            setError(err instanceof Error ? err.message : "Status update failed");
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
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Price Drop Alert Cards (Screenshot 2 Card Anatomy) */}
      <div className="space-y-3">
        <h3 className="text-base font-bold text-slate-900">Price Watch Alerts ({alerts.length})</h3>
        {alerts.length === 0 ? (
          <div className="rounded-2xl border border-slate-200/90 bg-slate-50/60 p-5 text-sm text-slate-500">
            No price-drop alerts triggered yet.
          </div>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {alerts.map((a) => (
              <div
                key={a.id}
                className="rounded-2xl border border-slate-200/90 bg-white p-4 shadow-2xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="rounded-md bg-emerald-600 px-2 py-0.5 text-xs font-bold text-white">
                      Save ₹{a.net_savings.toLocaleString("en-IN")}
                    </span>
                    <span className="text-sm font-bold text-slate-900">
                      IndiGo Airlines {a.flight_number} · {a.route.replace("-", " → ")}
                    </span>
                  </div>
                  <span className="text-[11px] font-medium text-slate-400">PNR {a.pnr}</span>
                </div>

                <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs">
                  <span className="rounded-md bg-indigo-50 px-2 py-0.5 font-medium text-[#5B4CE4] line-through">
                    IndiGo ₹{a.old_fare.toLocaleString("en-IN")}
                  </span>
                  <span className="text-slate-400">→</span>
                  <span className="rounded-md bg-emerald-50 px-2 py-0.5 font-bold text-emerald-700">
                    IndiGo ₹{a.new_fare.toLocaleString("en-IN")}
                  </span>
                </div>

                <div className="mt-2 flex items-center gap-2 text-[11px] text-slate-500">
                  <span className="inline-flex items-center gap-1 font-medium text-emerald-700">
                    <Check className="h-3 w-3" /> Comparable fare
                  </span>
                  <span>·</span>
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
    </div>
  );
}
