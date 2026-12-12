import { FormEvent, useState } from "react";
import { FlightSearchResponse, searchFlights } from "../lib/api";

export function MetaSearchPage() {
  const [origin, setOrigin] = useState("CCU");
  const [destination, setDestination] = useState("DEL");
  const [departureDate, setDepartureDate] = useState("2026-12-20");
  const [cabin, setCabin] = useState("Economy");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<FlightSearchResponse | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const response = await searchFlights({
        origin: origin.trim().toUpperCase(),
        destination: destination.trim().toUpperCase(),
        departure_date: departureDate,
        adults: 1,
        cabin,
      });
      setData(response);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Search request failed");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-slate-900">Flight Meta-Search</h2>
        <p className="text-sm text-slate-600">
          Dispatch one search request across enabled authorised suppliers and compare ranked fares.
        </p>
      </div>

      <form
        onSubmit={handleSubmit}
        className="grid gap-4 rounded-xl border border-slate-200 bg-white p-5 shadow-xs sm:grid-cols-5"
      >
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
          Departure Date
          <input
            type="date"
            value={departureDate}
            onChange={(e) => setDepartureDate(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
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
        <div className="flex items-end">
          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-lg bg-teal-600 px-4 py-2 text-sm font-semibold text-white hover:bg-teal-700 disabled:opacity-60"
          >
            {loading ? "Searching..." : "Compare Fares"}
          </button>
        </div>
      </form>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          {error} (Ensure FastAPI backend is running on port 8000.)
        </div>
      )}

      {data && (
        <div className="space-y-4">
          <div className="flex flex-wrap gap-2">
            {data.vendor_statuses.map((vs) => (
              <span
                key={vs.vendor_id}
                className="rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-700"
              >
                {vs.vendor_name}: <strong className="text-emerald-700">{vs.status}</strong> (
                {vs.result_count})
              </span>
            ))}
          </div>

          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
            <table className="w-full text-left text-sm">
              <thead className="bg-slate-100 text-xs font-semibold text-slate-600 uppercase">
                <tr>
                  <th className="px-4 py-3">Supplier</th>
                  <th className="px-4 py-3">Flight</th>
                  <th className="px-4 py-3">Route</th>
                  <th className="px-4 py-3">Fare Family</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Total Fare</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {data.results.map((offer) => (
                  <tr key={offer.supplier_offer_reference}>
                    <td className="px-4 py-3 font-medium text-slate-900">{offer.vendor_id}</td>
                    <td className="px-4 py-3">
                      {offer.airline} ({offer.flight_number})
                    </td>
                    <td className="px-4 py-3">
                      {offer.departure_airport} → {offer.arrival_airport}
                    </td>
                    <td className="px-4 py-3">{offer.fare_family ?? "Unavailable"}</td>
                    <td className="px-4 py-3">
                      <span className="rounded bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700">
                        {offer.comparison_status}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right font-bold text-slate-900">
                      ₹{offer.total_fare.toLocaleString("en-IN")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
