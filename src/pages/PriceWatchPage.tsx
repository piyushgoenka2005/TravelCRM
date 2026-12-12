import { FormEvent, useEffect, useState } from "react";
import {
  checkWatchNow,
  createWatch,
  listAlerts,
  listWatches,
  PriceWatchAlertItem,
  PriceWatchItem,
  updateWatchStatus,
} from "../lib/api";

export function PriceWatchPage() {
  const [watches, setWatches] = useState<PriceWatchItem[]>([]);
  const [alerts, setAlerts] = useState<PriceWatchAlertItem[]>([]);
  const [label, setLabel] = useState("CCU-DEL Morning");
  const [origin, setOrigin] = useState("CCU");
  const [destination, setDestination] = useState("DEL");
  const [travelDate, setTravelDate] = useState("2026-12-20");
  const [flightNumber, setFlightNumber] = useState("SA-204");
  const [cabin, setCabin] = useState("Economy");
  const [originalFare, setOriginalFare] = useState(5500);
  const [minDrop, setMinDrop] = useState(200);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    try {
      const [w, a] = await Promise.all([listWatches(), listAlerts()]);
      setWatches(w);
      setAlerts(a);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load Price Watch data");
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await createWatch({
        reference_label: label.trim(),
        origin: origin.trim().toUpperCase(),
        destination: destination.trim().toUpperCase(),
        travel_date: travelDate,
        flight_number: flightNumber.trim().toUpperCase(),
        cabin,
        original_fare: originalFare,
        min_drop_amount: minDrop,
        interval_minutes: 180,
      });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create watch");
    }
  }

  async function handleRunCheck(watchId: string) {
    setError(null);
    try {
      await checkWatchNow(watchId);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Fare check failed");
    }
  }

  async function handleToggleStatus(watch: PriceWatchItem) {
    setError(null);
    try {
      await updateWatchStatus(watch.id, watch.status === "active" ? "paused" : "active");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Status update failed");
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-slate-900">Price Watch Monitoring</h2>
        <p className="text-sm text-slate-600">
          Track target flight fares across connected suppliers and trigger alerts when comparable fares drop.
        </p>
      </div>

      <form
        onSubmit={handleCreate}
        className="grid gap-4 rounded-xl border border-slate-200 bg-white p-5 shadow-xs sm:grid-cols-4"
      >
        <label className="text-xs font-medium text-slate-600">
          Watch Label
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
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
          Flight Number
          <input
            value={flightNumber}
            onChange={(e) => setFlightNumber(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm uppercase"
          />
        </label>
        <label className="text-xs font-medium text-slate-600">
          Cabin
          <select
            value={cabin}
            onChange={(e) => setCabin(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
          >
            <option>Economy</option>
            <option>Premium Economy</option>
            <option>Business</option>
            <option>First</option>
          </select>
        </label>
        <label className="text-xs font-medium text-slate-600">
          Reference Fare (₹)
          <input
            type="number"
            value={originalFare}
            onChange={(e) => setOriginalFare(Number(e.target.value))}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
        </label>
        <div className="flex items-end gap-2">
          <label className="flex-1 text-xs font-medium text-slate-600">
            Alert Drop (₹)
            <input
              type="number"
              value={minDrop}
              onChange={(e) => setMinDrop(Number(e.target.value))}
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
          </label>
          <button
            type="submit"
            className="rounded-lg bg-teal-600 px-4 py-2 text-sm font-semibold text-white hover:bg-teal-700"
          >
            Add Watch
          </button>
        </div>
      </form>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          {error}
        </div>
      )}

      <div className="space-y-3">
        <h3 className="text-lg font-semibold text-slate-900">Monitored Flights ({watches.length})</h3>
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-100 text-xs font-semibold text-slate-600 uppercase">
              <tr>
                <th className="px-4 py-3">Label</th>
                <th className="px-4 py-3">Flight &amp; Route</th>
                <th className="px-4 py-3">Reference Fare</th>
                <th className="px-4 py-3">Latest Observed</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {watches.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center text-slate-500">
                    No flights enrolled yet. Add one above or click &ldquo;Watch Fare&rdquo; in Meta-Search.
                  </td>
                </tr>
              ) : (
                watches.map((w) => (
                  <tr key={w.id}>
                    <td className="px-4 py-3 font-medium text-slate-900">{w.reference_label}</td>
                    <td className="px-4 py-3">
                      {w.flight_number} • {w.origin} → {w.destination} ({w.travel_date})
                    </td>
                    <td className="px-4 py-3">₹{w.original_fare.toLocaleString("en-IN")}</td>
                    <td className="px-4 py-3">
                      {w.last_observed_fare != null
                        ? `₹${w.last_observed_fare.toLocaleString("en-IN")} (${w.last_observed_vendor})`
                        : "Not checked yet"}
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
                        onClick={() => handleRunCheck(w.id)}
                        className="rounded-md bg-teal-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-teal-700 disabled:opacity-50"
                      >
                        Check Now
                      </button>
                      <button
                        type="button"
                        onClick={() => handleToggleStatus(w)}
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
                  <span className="text-sm font-bold text-emerald-900">{a.reference_label}</span>
                  <span className="rounded-full bg-emerald-600 px-2.5 py-0.5 text-xs font-semibold text-white">
                    Drop ₹{a.gross_drop.toLocaleString("en-IN")}
                  </span>
                </div>
                <p className="mt-1 text-xs text-emerald-800">
                  {a.route} ({a.flight_number}) • Vendor: {a.vendor_id}
                </p>
                <p className="mt-2 text-sm text-emerald-900">
                  Reference ₹{a.reference_fare.toLocaleString("en-IN")} → Observed{" "}
                  <strong>₹{a.observed_fare.toLocaleString("en-IN")}</strong>
                </p>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
