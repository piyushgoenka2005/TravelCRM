import { FormEvent, useEffect, useState } from "react";
import {
  AlertItem,
  checkSinglePnr,
  createPnrWatch,
  listAlerts,
  listPnrWatches,
  PnrWatchItem,
  runDuePnrChecks,
  syncMainAccountPnrs,
  updatePnrWatchStatus,
} from "../lib/api";

export function PriceWatchPage() {
  const [watches, setWatches] = useState<PnrWatchItem[]>([]);
  const [alerts, setAlerts] = useState<AlertItem[]>([]);
  const [pnr, setPnr] = useState("XY98ZT");
  const [lastName, setLastName] = useState("SHARMA");
  const [origin, setOrigin] = useState("CCU");
  const [destination, setDestination] = useState("DEL");
  const [travelDate, setTravelDate] = useState("2026-12-26");
  const [flightNumber, setFlightNumber] = useState("6E-204");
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
      setStatusMessage(`Synced ${res.fetched} PNR(s) from Main Account (${res.newly_enrolled} new).`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "PNR sync failed");
    }
  }

  async function handleRunDue() {
    setError(null);
    try {
      const res = await runDuePnrChecks();
      setStatusMessage(`Checked ${res.checked} due PNR(s) using pricing account.`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Batch check failed");
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold text-slate-900">Auto PNR Price Watch</h2>
          <p className="text-sm text-slate-600">
            Import PNRs from the main account, poll prices on the secondary account, and alert on net drops.
          </p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={handleSyncMain}
            className="rounded-lg border border-teal-600 px-3.5 py-2 text-xs font-semibold text-teal-700 hover:bg-teal-50"
          >
            Sync PNRs (Main Account)
          </button>
          <button
            type="button"
            onClick={handleRunDue}
            className="rounded-lg bg-teal-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-teal-700"
          >
            Run Due Checks Now
          </button>
        </div>
      </div>

      <form
        onSubmit={handleCreate}
        className="grid gap-3 rounded-xl border border-slate-200 bg-white p-5 shadow-xs sm:grid-cols-5"
      >
        <label className="text-xs font-medium text-slate-600">
          PNR
          <input
            value={pnr}
            onChange={(e) => setPnr(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm uppercase"
          />
        </label>
        <label className="text-xs font-medium text-slate-600">
          Last Name
          <input
            value={lastName}
            onChange={(e) => setLastName(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm uppercase"
          />
        </label>
        <label className="text-xs font-medium text-slate-600">
          Origin
          <input
            value={origin}
            onChange={(e) => setOrigin(e.target.value)}
            maxLength={3}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm uppercase"
          />
        </label>
        <label className="text-xs font-medium text-slate-600">
          Destination
          <input
            value={destination}
            onChange={(e) => setDestination(e.target.value)}
            maxLength={3}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm uppercase"
          />
        </label>
        <label className="text-xs font-medium text-slate-600">
          Travel Date
          <input
            type="date"
            value={travelDate}
            onChange={(e) => setTravelDate(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
        </label>
        <label className="text-xs font-medium text-slate-600">
          Flight #
          <input
            value={flightNumber}
            onChange={(e) => setFlightNumber(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm uppercase"
          />
        </label>
        <label className="text-xs font-medium text-slate-600">
          Paid Fare (₹)
          <input
            type="number"
            value={paidFare}
            onChange={(e) => setPaidFare(Number(e.target.value))}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
        </label>
        <label className="text-xs font-medium text-slate-600">
          Est. Reissue Fee (₹)
          <input
            type="number"
            value={reissueFee}
            onChange={(e) => setReissueFee(Number(e.target.value))}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
        </label>
        <label className="text-xs font-medium text-slate-600">
          Min Net Savings (₹)
          <input
            type="number"
            value={minSavings}
            onChange={(e) => setMinSavings(Number(e.target.value))}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
        </label>
        <div className="flex items-end gap-2">
          <label className="flex-1 text-xs font-medium text-slate-600">
            Notify Email (opt.)
            <input
              value={notifyTarget}
              onChange={(e) => setNotifyTarget(e.target.value)}
              placeholder="agent@agency.com"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
          </label>
          <button
            type="submit"
            className="rounded-lg bg-teal-600 px-4 py-2 text-sm font-semibold text-white hover:bg-teal-700"
          >
            Enroll
          </button>
        </div>
      </form>

      {statusMessage && (
        <div className="rounded-lg border border-teal-200 bg-teal-50 p-3 text-sm text-teal-800">
          {statusMessage}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          {error}
        </div>
      )}

      <div className="space-y-3">
        <h3 className="text-lg font-semibold text-slate-900">Monitored PNRs ({watches.length})</h3>
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-100 text-xs font-semibold text-slate-600 uppercase">
              <tr>
                <th className="px-4 py-3">PNR</th>
                <th className="px-4 py-3">Flight &amp; Route</th>
                <th className="px-4 py-3">Paid Fare</th>
                <th className="px-4 py-3">Latest Observed</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {watches.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center text-slate-500">
                    No PNRs enrolled yet. Click &ldquo;Sync PNRs (Main Account)&rdquo; or enroll one above.
                  </td>
                </tr>
              ) : (
                watches.map((w) => (
                  <tr key={w.id}>
                    <td className="px-4 py-3 font-bold text-slate-900">{w.pnr}</td>
                    <td className="px-4 py-3">
                      {w.flight_number} • {w.origin} → {w.destination} ({w.travel_date})
                    </td>
                    <td className="px-4 py-3">₹{w.paid_fare.toLocaleString("en-IN")}</td>
                    <td className="px-4 py-3">
                      {w.last_observed_fare != null
                        ? `₹${w.last_observed_fare.toLocaleString("en-IN")}`
                        : "Not checked"}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`rounded px-2 py-0.5 text-xs font-medium ${
                          w.status === "active"
                            ? "bg-emerald-50 text-emerald-700"
                            : "bg-slate-100 text-slate-600"
                        }`}
                      >
                        {w.status}
                      </span>
                    </td>
                    <td className="space-x-2 px-4 py-3 text-right">
                      <button
                        type="button"
                        disabled={w.status !== "active"}
                        onClick={async () => {
                          await checkSinglePnr(w.id);
                          await refresh();
                        }}
                        className="rounded-md bg-teal-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-teal-700 disabled:opacity-50"
                      >
                        Check Now
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          await updatePnrWatchStatus(
                            w.id,
                            w.status === "active" ? "paused" : "active"
                          );
                          await refresh();
                        }}
                        className="rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        {w.status === "active" ? "Pause" : "Resume"}
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="space-y-3">
        <h3 className="text-lg font-semibold text-slate-900">Price Drop Alerts ({alerts.length})</h3>
        {alerts.length === 0 ? (
          <div className="rounded-xl border border-slate-200 bg-white p-5 text-sm text-slate-500">
            No price-drop alerts triggered yet.
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            {alerts.map((a) => (
              <div key={a.id} className="rounded-xl border border-emerald-200 bg-emerald-50 p-4">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-bold text-emerald-900">
                    PNR {a.pnr} ({a.route})
                  </span>
                  <span className="rounded-full bg-emerald-600 px-2.5 py-0.5 text-xs font-semibold text-white">
                    Net Savings ₹{a.net_savings.toLocaleString("en-IN")}
                  </span>
                </div>
                <p className="mt-1 text-xs text-emerald-800">
                  {a.flight_number} • Channel: {a.channel}
                </p>
                <p className="mt-2 text-sm text-emerald-900">
                  Paid ₹{a.old_fare.toLocaleString("en-IN")} → Observed{" "}
                  <strong>₹{a.new_fare.toLocaleString("en-IN")}</strong>
                </p>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
