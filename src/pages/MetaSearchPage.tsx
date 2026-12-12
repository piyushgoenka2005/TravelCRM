import { FormEvent, useState } from "react";
import { useNavigate } from "react-router-dom";
import { createWatch, FlightSearchResponse, searchFlights, StandardFlightResult } from "../lib/api";

export function MetaSearchPage() {
  const navigate = useNavigate();
  const [origin, setOrigin] = useState("CCU");
  const [destination, setDestination] = useState("DEL");
  const [departureDate, setDepartureDate] = useState("2026-12-20");
  const [adults, setAdults] = useState(1);
  const [cabin, setCabin] = useState("Economy");
  const [directOnly, setDirectOnly] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<FlightSearchResponse | null>(null);
  const [watchedRef, setWatchedRef] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    setWatchedRef(null);
    try {
      const response = await searchFlights({
        origin: origin.trim().toUpperCase(),
        destination: destination.trim().toUpperCase(),
        departure_date: departureDate,
        adults,
        cabin,
        direct_only: directOnly,
      });
      setData(response);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Search request failed");
    } finally {
      setLoading(false);
    }
  }

  async function handleWatchOffer(offer: StandardFlightResult) {
    try {
      await createWatch({
        reference_label: `${offer.departure_airport}-${offer.arrival_airport} ${offer.flight_number}`,
        origin: offer.departure_airport,
        destination: offer.arrival_airport,
        travel_date: departureDate,
        flight_number: offer.flight_number,
        cabin: offer.cabin,
        original_fare: offer.total_fare,
        min_drop_amount: 100,
        interval_minutes: 180,
      });
      setWatchedRef(offer.supplier_offer_reference);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not enroll in Price Watch");
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-slate-900">Flight Meta-Search</h2>
        <p className="text-sm text-slate-600">
          Search connected travel suppliers in parallel, compare normalized fare terms, and enroll offers into Price Watch.
        </p>
      </div>

      <form
        onSubmit={handleSubmit}
        className="grid gap-4 rounded-xl border border-slate-200 bg-white p-5 shadow-xs sm:grid-cols-6"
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
          Adults
          <input
            type="number"
            min={1}
            max={9}
            value={adults}
            onChange={(e) => setAdults(Number(e.target.value))}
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
        <div className="flex flex-col justify-between gap-2">
          <label className="flex items-center gap-2 text-xs font-medium text-slate-600">
            <input
              type="checkbox"
              checked={directOnly}
              onChange={(e) => setDirectOnly(e.target.checked)}
              className="rounded border-slate-300"
            />
            Direct flights only
          </label>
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

      {watchedRef && (
        <div className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
          <span>Enrolled offer in Price Watch.</span>
          <button
            type="button"
            onClick={() => navigate("/price-watch")}
            className="font-semibold underline"
          >
            View Price Watch →
          </button>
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
                  <th className="px-4 py-3">Baggage &amp; Fare</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Total Fare</th>
                  <th className="px-4 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {data.results.map((offer) => (
                  <tr key={offer.supplier_offer_reference}>
                    <td className="px-4 py-3 font-medium text-slate-900">{offer.vendor_name}</td>
                    <td className="px-4 py-3">
                      {offer.airline} ({offer.flight_number})
                    </td>
                    <td className="px-4 py-3">
                      {offer.departure_airport} → {offer.arrival_airport}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600">
                      {offer.fare_family ?? "Unavailable"} • {offer.baggage ?? "N/A"}
                    </td>
                    <td className="px-4 py-3">
                      <span className="rounded bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700">
                        {offer.comparison_status}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right font-bold text-slate-900">
                      ₹{offer.total_fare.toLocaleString("en-IN")}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        onClick={() => handleWatchOffer(offer)}
                        className="rounded-md border border-teal-600 px-2.5 py-1 text-xs font-medium text-teal-700 hover:bg-teal-50"
                      >
                        Watch Fare
                      </button>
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
