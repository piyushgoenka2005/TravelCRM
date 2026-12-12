import { FormEvent, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Activity, KeyRound, Plane, Search } from "lucide-react";
import { createPnrWatch, FlightOffer, searchFlights, SearchResponse } from "../lib/api";

export function MetaSearchPage() {
  const navigate = useNavigate();
  const [origin, setOrigin] = useState("CCU");
  const [destination, setDestination] = useState("DEL");
  const [travelDate, setTravelDate] = useState("2026-12-26");
  const [cabin, setCabin] = useState("Economy");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<SearchResponse | null>(null);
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
        travel_date: travelDate,
        cabin,
      });
      setData(response);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Search request failed");
    } finally {
      setLoading(false);
    }
  }

  async function handleWatchOffer(offer: FlightOffer) {
    try {
      await createPnrWatch({
        pnr: `WATCH-${offer.flight_number}`,
        passenger_last_name: "",
        origin: offer.origin,
        destination: offer.destination,
        travel_date: travelDate,
        flight_number: offer.flight_number,
        cabin: offer.cabin,
        paid_fare: offer.total_fare,
        estimated_reissue_fee: 0,
        min_savings_alert: 200,
      });
      setWatchedRef(offer.offer_ref);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not enroll offer");
    }
  }

  return (
    <div className="space-y-6">
      {/* Sub-navigation Pill Strip Inspired by Screenshot 3 (Only Supported Features) */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-50 px-3.5 py-2 text-xs font-bold text-emerald-700 border border-emerald-200/80">
            <Plane className="h-3.5 w-3.5" />
            Flights
          </div>
          <button
            type="button"
            onClick={() => navigate("/price-watch")}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <Activity className="h-3.5 w-3.5 text-emerald-600" />
            Price watch
          </button>
          <button
            type="button"
            onClick={() => navigate("/connectors")}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <KeyRound className="h-3.5 w-3.5 text-orange-500" />
            Suppliers
          </button>
        </div>
        <span className="text-xs text-slate-500">
          Powered by secondary <strong className="text-slate-700">search_pricing</strong> account
        </span>
      </div>

      {/* Flight Search Card */}
      <form
        onSubmit={handleSubmit}
        className="grid gap-4 rounded-2xl border border-slate-200/90 bg-slate-50/70 p-5 sm:grid-cols-5"
      >
        <label className="text-xs font-semibold text-slate-600">
          Origin
          <input
            value={origin}
            onChange={(e) => setOrigin(e.target.value)}
            maxLength={3}
            className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm font-semibold uppercase focus:border-[#5B4CE4] focus:outline-none"
          />
        </label>
        <label className="text-xs font-semibold text-slate-600">
          Destination
          <input
            value={destination}
            onChange={(e) => setDestination(e.target.value)}
            maxLength={3}
            className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm font-semibold uppercase focus:border-[#5B4CE4] focus:outline-none"
          />
        </label>
        <label className="text-xs font-semibold text-slate-600">
          Travel Date
          <input
            type="date"
            value={travelDate}
            onChange={(e) => setTravelDate(e.target.value)}
            className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm focus:border-[#5B4CE4] focus:outline-none"
          />
        </label>
        <label className="text-xs font-semibold text-slate-600">
          Cabin
          <select
            value={cabin}
            onChange={(e) => setCabin(e.target.value)}
            className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm focus:border-[#5B4CE4] focus:outline-none"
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
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#5B4CE4] px-4 py-2.5 text-sm font-semibold text-white shadow-xs hover:bg-[#4a3cd0] disabled:opacity-60"
          >
            <Search className="h-4 w-4" />
            {loading ? "Searching..." : "Search Fares"}
          </button>
        </div>
      </form>

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-3.5 text-sm text-red-700">
          {error}
        </div>
      )}

      {watchedRef && (
        <div className="flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 text-sm text-emerald-800">
          <span>Enrolled flight in Auto PNR Price Watch.</span>
          <button
            type="button"
            onClick={() => navigate("/price-watch")}
            className="font-semibold underline"
          >
            Open Price watch →
          </button>
        </div>
      )}

      {data && (
        <div className="space-y-4">
          <div className="flex flex-wrap gap-2">
            {data.vendor_statuses.map((vs) => (
              <span
                key={vs.vendor_code}
                className="rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-700"
              >
                {vs.vendor_name}:{" "}
                <strong className={vs.status === "ok" ? "text-emerald-700" : "text-red-600"}>
                  {vs.status}
                </strong>{" "}
                ({vs.result_count})
              </span>
            ))}
          </div>

          <div className="space-y-3">
            {data.results.map((offer) => (
              <div
                key={offer.offer_ref}
                className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-200/90 bg-white p-4 transition hover:border-indigo-200"
              >
                <div className="flex items-center gap-3.5">
                  <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-indigo-50 text-[#5B4CE4]">
                    <Plane className="h-5 w-5" />
                  </span>
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-bold text-slate-900">
                        {offer.airline_name} {offer.flight_number}
                      </span>
                      <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                        {offer.fare_family ?? "Standard"}
                      </span>
                      <span className="rounded-md bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
                        {offer.comparison_status}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-slate-500">
                      {offer.origin} → {offer.destination} · {offer.cabin} ·{" "}
                      {offer.baggage ?? "Baggage N/A"}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-4">
                  <div className="text-right">
                    <p className="text-lg font-bold text-slate-900">
                      ₹{offer.total_fare.toLocaleString("en-IN")}
                    </p>
                    <p className="text-[11px] text-slate-400">Total comparable fare</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleWatchOffer(offer)}
                    className="rounded-xl border border-emerald-600 bg-emerald-50 px-3.5 py-2 text-xs font-semibold text-emerald-700 hover:bg-emerald-100"
                  >
                    Watch Fare
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
