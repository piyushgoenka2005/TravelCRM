import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  ArrowLeft,
  ArrowRight,
  Briefcase,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  History,
  Luggage,
  Pause,
  Plane,
  Play,
  RefreshCw,
  ShieldCheck,
  TrendingDown,
  User,
  Utensils,
  XCircle,
} from "lucide-react";
import { OtpPromptModal } from "../components/OtpPromptModal";
import {
  formatMinorCurrency,
  getPnrDetail,
  OtpChallenge,
  OtpRequiredError,
  PnrDetailResponse,
  recheckSaaSPriceWatch,
  syncSaaSPriceWatchBooking,
  updateSaaSPriceWatchStatus,
} from "../lib/api";

function formatInr(amount: number | null | undefined, currency = "INR"): string {
  if (amount == null || Number.isNaN(Number(amount))) return "—";
  try {
    return new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: currency || "INR",
      maximumFractionDigits: Math.abs(amount % 1) < 0.005 ? 0 : 2,
    }).format(amount);
  } catch {
    return `${currency} ${Number(amount).toLocaleString("en-IN")}`;
  }
}

function formatDateHeading(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString("en-GB", {
      timeZone: "Asia/Kolkata",
      weekday: "short",
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
  } catch {
    return iso.slice(0, 10);
  }
}

function formatTimeIst(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString("en-GB", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return "—";
  }
}

function formatIstFull(iso?: string | null): string {
  if (!iso) return "Never";
  try {
    return (
      new Date(iso).toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }) + " IST"
    );
  } catch {
    return iso;
  }
}

export function PnrDetailPage() {
  const { pnr = "" } = useParams();
  const navigate = useNavigate();

  const [detail, setDetail] = useState<PnrDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const [showPaxDetails, setShowPaxDetails] = useState(true);
  const [showRefundSummary, setShowRefundSummary] = useState(true);
  const [showFlightSummary, setShowFlightSummary] = useState(true);
  const [showAddonsSummary, setShowAddonsSummary] = useState(true);
  const [showLedger, setShowLedger] = useState(true);

  const [otpChallenge, setOtpChallenge] = useState<OtpChallenge | null>(null);
  const [pendingRetry, setPendingRetry] = useState<(() => Promise<void>) | null>(null);

  async function loadPnr() {
    if (!pnr) return;
    setLoading(true);
    setError(null);
    try {
      const data = await getPnrDetail(pnr);
      setDetail(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to load PNR ${pnr}`);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadPnr();
  }, [pnr]);

  async function handleCopyPnr() {
    if (!detail?.pnr) return;
    try {
      await navigator.clipboard.writeText(detail.pnr);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  }

  async function handleRecheckWatch(watchId: string) {
    setBusyAction(watchId);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await recheckSaaSPriceWatch(watchId);
      if (res.error) {
        setError(res.error);
      } else {
        setStatusMessage(`Updated live fare for ${res.watch.origin} → ${res.watch.destination}.`);
      }
      await loadPnr();
    } catch (err) {
      if (err instanceof OtpRequiredError) {
        setOtpChallenge(err.challenge);
        setPendingRetry(() => () => handleRecheckWatch(watchId));
        return;
      }
      setError(err instanceof Error ? err.message : "Live re-check failed");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSyncBooking(watchId: string) {
    setBusyAction("sync");
    setError(null);
    setStatusMessage(null);
    try {
      const res = await syncSaaSPriceWatchBooking(watchId);
      if (res.error) {
        setError(res.error);
      } else if (res.cancelled) {
        setStatusMessage(`IndiGo reports PNR ${detail?.pnr} as Cancelled.`);
      } else {
        setStatusMessage(
          `Synced live IndiGo itinerary (${res.watch.flight_number} · ${res.watch.origin}→${res.watch.destination}).`
        );
      }
      await loadPnr();
    } catch (err) {
      if (err instanceof OtpRequiredError) {
        setOtpChallenge(err.challenge);
        setPendingRetry(() => () => handleSyncBooking(watchId));
        return;
      }
      setError(err instanceof Error ? err.message : "Sync from IndiGo failed");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleTogglePause(watchId: string, currentlyPaused: boolean) {
    setBusyAction("pause");
    setError(null);
    try {
      await updateSaaSPriceWatchStatus(watchId, currentlyPaused ? "active" : "paused");
      await loadPnr();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update pause state");
    } finally {
      setBusyAction(null);
    }
  }

  if (loading && !detail) {
    return (
      <div className="mx-auto max-w-6xl space-y-4 py-6">
        <div className="h-44 animate-pulse rounded-2xl bg-slate-200" />
        <div className="h-64 animate-pulse rounded-2xl bg-slate-100" />
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="mx-auto max-w-3xl rounded-2xl border border-red-200 bg-white p-8 text-center">
        <p className="text-sm font-semibold text-red-700">{error || `PNR ${pnr} not found.`}</p>
        <button
          type="button"
          onClick={() => navigate("/bookings/price-watch")}
          className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-[#001B94] px-4 py-2 text-xs font-semibold text-white"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Back to Price Watch
        </button>
      </div>
    );
  }

  const primaryWatch = detail.watches[0] || null;
  const fs = detail.flight_summary;
  const firstRoute = primaryWatch
    ? `${primaryWatch.origin} — ${primaryWatch.destination}`
    : detail.transactions[0]?.first_leg || "IndiGo";
  const tripLabel = detail.watches.length > 1 ? "Multi-Leg / Return" : "OneWay";
  const isCancelled = detail.status === "cancelled";

  return (
    <div className="mx-auto max-w-[1220px] space-y-5 pb-12">
      {/* Top Breadcrumb Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link
          to="/bookings/price-watch"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#001B94] hover:underline"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to Price Watch
        </Link>
        <div className="flex items-center gap-2 text-xs text-slate-500">
          <span>Ref: {detail.booking_ref}</span>
          <span>·</span>
          <span className="font-semibold text-slate-800">PNR {detail.pnr}</span>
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

      {/* Main IndiGo Access Two-Column Layout */}
      <div className="grid gap-6 lg:grid-cols-[1fr_290px]">
        {/* Left Main Itinerary Column */}
        <div className="space-y-5">
          {/* IndiGo Hero Header Card */}
          <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
            <div className="relative bg-gradient-to-r from-[#001259] via-[#002387] to-[#1246C8] px-6 py-8 text-white">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="text-xs font-semibold uppercase tracking-wider text-blue-200">
                    IndiGo Access · Itinerary
                  </div>
                  <h1 className="mt-1 text-2xl font-bold tracking-tight sm:text-3xl">
                    {isCancelled ? "Booking cancelled" : "Booking confirmed"}
                  </h1>
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-blue-100">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-white">
                      <Plane className="h-3.5 w-3.5" />
                      {firstRoute.replace(" — ", " → ")}
                    </span>
                    <span className="rounded-full bg-white/15 px-2.5 py-0.5 text-[11px] font-semibold">
                      {tripLabel}
                    </span>
                    <span>
                      {primaryWatch ? formatDateHeading(primaryWatch.depart_at) : ""} ·{" "}
                      {detail.pax_count} Pax · PNR: <strong>{detail.pnr}</strong>
                    </span>
                  </div>
                </div>

                <span
                  className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-bold ${
                    isCancelled
                      ? "bg-red-500/90 text-white"
                      : "bg-emerald-500/95 text-white"
                  }`}
                >
                  {isCancelled ? (
                    <XCircle className="h-3.5 w-3.5" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5" />
                  )}
                  {isCancelled ? "Cancelled" : "Confirmed"}
                </span>
              </div>
            </div>

            {/* Meta Info Bar (Booked for / Ref / Booked on / Booked by) */}
            <div className="grid grid-cols-2 gap-4 border-t border-slate-100 bg-slate-50/70 px-6 py-4 text-xs sm:grid-cols-4">
              <div className="flex items-center gap-2.5">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-blue-100 text-[11px] font-bold text-[#001B94]">
                  {(detail.lead_passenger || "PA")[0]}
                </div>
                <div className="min-w-0">
                  <div className="text-[10px] text-slate-400">Booked for</div>
                  <div className="truncate font-semibold text-slate-800">
                    {detail.lead_passenger || "Passenger"}
                  </div>
                </div>
              </div>
              <div>
                <div className="text-[10px] text-slate-400">Ref / Booking ID</div>
                <div className="font-semibold text-slate-800">{detail.booking_ref}</div>
              </div>
              <div>
                <div className="text-[10px] text-slate-400">Booked on</div>
                <div className="font-semibold text-slate-800">{detail.booked_on || "—"}</div>
              </div>
              <div>
                <div className="text-[10px] text-slate-400">Booked by</div>
                <div className="font-semibold text-slate-800">{detail.booked_by}</div>
              </div>
            </div>
          </div>

          {/* Passengers & Add-ons Section */}
          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-2xs">
            <button
              type="button"
              onClick={() => setShowPaxDetails((v) => !v)}
              className="flex w-full items-center justify-between text-left"
            >
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  Passengers and add-ons ({detail.pax_count} Pax)
                </h2>
                <p className="text-[11px] text-slate-500">
                  {detail.passengers.length < detail.pax_count
                    ? `Lead passenger ${detail.lead_passenger} shown from Transaction Report · Click Sync from IndiGo in Quick Actions for all co-passenger names & seat numbers`
                    : `${detail.passengers.length} passenger(s) synced`}
                </p>
              </div>
              {showPaxDetails ? (
                <ChevronUp className="h-4 w-4 text-slate-400" />
              ) : (
                <ChevronDown className="h-4 w-4 text-slate-400" />
              )}
            </button>

            {showPaxDetails && (
              <div className="mt-4 space-y-2.5">
                {detail.passengers.map((p, idx) => (
                  <div
                    key={`${p.name}-${idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-100 bg-slate-50/70 px-4 py-3 text-xs"
                  >
                    <div className="flex items-center gap-2">
                      <User className="h-4 w-4 text-[#001B94]" />
                      <span className="font-semibold text-slate-900">{p.name}</span>
                      <span className="rounded bg-slate-200/70 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                        {p.pax_type || "ADT"}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-600">
                      {p.seat && (
                        <span className="rounded-md bg-blue-50 px-2 py-0.5 font-semibold text-[#001B94]">
                          Seat {p.seat}
                        </span>
                      )}
                      <span className="inline-flex items-center gap-1 rounded-md bg-white px-2 py-0.5 ring-1 ring-slate-200">
                        <Briefcase className="h-3 w-3 text-slate-400" /> 7kg Cabin
                      </span>
                      <span className="inline-flex items-center gap-1 rounded-md bg-white px-2 py-0.5 ring-1 ring-slate-200">
                        <Luggage className="h-3 w-3 text-slate-400" /> 15kg Check-in
                      </span>
                      {detail.corporate_code && (
                        <span className="inline-flex items-center gap-1 rounded-md bg-indigo-50 px-2 py-0.5 font-semibold text-[#5B4CE4]">
                          <Utensils className="h-3 w-3" /> Corp {detail.corporate_code}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Flight Details Cards (one per leg/journey) */}
          <section className="space-y-3">
            <h2 className="text-sm font-bold text-slate-900">Flight details & Price Watch</h2>
            {detail.watches.map((w, idx) => {
              const hasDrop = w.price_delta != null && w.price_delta > 0;
              return (
                <div
                  key={w.id}
                  className="rounded-2xl border border-slate-200 bg-white p-5 shadow-2xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-bold text-slate-700">
                        Journey {idx + 1} · {formatDateHeading(w.depart_at)}
                      </span>
                      <span className="rounded-md bg-blue-50 px-2 py-0.5 text-[11px] font-bold text-[#001B94]">
                        {detail.fare_brand_label}
                      </span>
                      {w.corporate_code && (
                        <span className="rounded-md bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-[#5B4CE4]">
                          {w.corporate_code}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() => void handleRecheckWatch(w.id)}
                        className="inline-flex items-center gap-1 rounded-lg bg-[#5B4CE4] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#493bce] disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`h-3 w-3 ${busyAction === w.id ? "animate-spin" : ""}`}
                        />
                        Re-check Live Price
                      </button>
                    </div>
                  </div>

                  {/* Route Timing Strip matching IndiGo Flight Card */}
                  <div className="mt-4 grid items-center gap-4 sm:grid-cols-[1fr_auto_1fr]">
                    <div>
                      <div className="text-xs font-semibold text-slate-400">DEPARTURE</div>
                      <div className="mt-0.5 text-2xl font-bold text-slate-900">
                        {formatTimeIst(w.depart_at)}
                      </div>
                      <div className="text-sm font-bold text-[#001B94]">{w.origin}</div>
                    </div>

                    <div className="flex flex-col items-center text-center text-[11px] text-slate-500">
                      <span className="font-bold text-slate-800">{w.flight_number}</span>
                      <div className="my-1 flex items-center gap-1.5 text-slate-300">
                        <span className="h-px w-10 bg-slate-300" />
                        <Plane className="h-3.5 w-3.5 text-[#001B94]" />
                        <span className="h-px w-10 bg-slate-300" />
                      </div>
                      <span>{w.cabin_class}</span>
                    </div>

                    <div className="sm:text-right">
                      <div className="text-xs font-semibold text-slate-400">ARRIVAL AIRPORT</div>
                      <div className="mt-0.5 text-2xl font-bold text-slate-900">{w.destination}</div>
                      <div className="text-[11px] text-slate-500">IndiGo 6E</div>
                    </div>
                  </div>

                  {/* Live Price Watch Comparison Banner */}
                  <div className="mt-4 grid grid-cols-3 gap-3 rounded-xl border border-slate-100 bg-slate-50 p-3 text-xs">
                    <div>
                      <div className="text-[10px] font-semibold uppercase text-slate-400">
                        Comparable Booked (1 Pax)
                      </div>
                      <div className="mt-0.5 text-sm font-bold text-slate-900">
                        {formatMinorCurrency(w.booked_amount, w.currency)}
                      </div>
                      {Number(w.deducted_extras_inr ?? 0) > 0 && (
                        <div className="text-[10px] text-slate-500">
                          Excl. {formatInr(Number(w.deducted_extras_inr), w.currency)} extras/pax
                        </div>
                      )}
                    </div>
                    <div>
                      <div className="text-[10px] font-semibold uppercase text-slate-400">
                        Live IndiGo Price
                      </div>
                      <div
                        className={`mt-0.5 text-sm font-bold ${
                          hasDrop ? "text-emerald-700" : "text-slate-900"
                        }`}
                      >
                        {formatMinorCurrency(w.current_amount, w.currency)}
                      </div>
                      <div className="text-[10px] text-slate-400">
                        Checked: {formatIstFull(w.last_checked_at)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] font-semibold uppercase text-slate-400">
                        Difference / Status
                      </div>
                      {hasDrop ? (
                        <div className="mt-0.5 inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-bold text-emerald-800">
                          <TrendingDown className="h-3.5 w-3.5" />
                          Drop {formatMinorCurrency(w.price_delta, w.currency)}
                        </div>
                      ) : w.price_delta != null ? (
                        <div className="mt-0.5 font-semibold text-slate-600">
                          +{formatMinorCurrency(Math.abs(w.price_delta), w.currency)} higher
                        </div>
                      ) : (
                        <div className="mt-0.5 text-slate-400">Not checked yet</div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </section>

          {/* Payment Details — Styled directly after IndiGo Access */}
          <section className="space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-slate-900">Payment details</h2>
              {detail.has_split_transfer && (
                <span className="rounded-full bg-blue-50 px-2.5 py-0.5 text-[11px] font-semibold text-[#001B94]">
                  Proportional Split-PNR values applied ({detail.pax_count} remaining pax)
                </span>
              )}
            </div>

            {/* Refund Summary (if modifications/refunds occurred) */}
            {fs.total_refund_inr > 0 && (
              <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-2xs">
                <button
                  type="button"
                  onClick={() => setShowRefundSummary((v) => !v)}
                  className="flex w-full items-center justify-between text-left"
                >
                  <span className="text-xs font-bold text-slate-900">Refund summary</span>
                  {showRefundSummary ? (
                    <ChevronUp className="h-4 w-4 text-slate-400" />
                  ) : (
                    <ChevronDown className="h-4 w-4 text-slate-400" />
                  )}
                </button>
                {showRefundSummary && (
                  <div className="mt-3 space-y-2 border-t border-slate-100 pt-3 text-xs">
                    <div className="flex justify-between text-slate-600">
                      <span>Refunds / split transfers recorded</span>
                      <span>{formatInr(fs.total_refund_inr, detail.currency)}</span>
                    </div>
                    <div className="flex justify-between border-t border-slate-100 pt-2 font-bold text-slate-900">
                      <span>Total refund / credit</span>
                      <span>{formatInr(fs.total_refund_inr, detail.currency)}</span>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Flight Summary Card */}
            <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-2xs">
              <button
                type="button"
                onClick={() => setShowFlightSummary((v) => !v)}
                className="flex w-full items-center justify-between text-left"
              >
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold text-slate-900">Flight summary</span>
                  <span className="rounded bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-[#001B94]">
                    {detail.fare_brand_label}
                  </span>
                </div>
                {showFlightSummary ? (
                  <ChevronUp className="h-4 w-4 text-slate-400" />
                ) : (
                  <ChevronDown className="h-4 w-4 text-slate-400" />
                )}
              </button>

              {showFlightSummary && (
                <div className="mt-3 space-y-2 border-t border-slate-100 pt-3 text-xs">
                  <div className="flex justify-between text-slate-600">
                    <span>AirFare charge (BaseFare)</span>
                    <span>{formatInr(fs.airfare_charge_inr, detail.currency)}</span>
                  </div>
                  {fs.fuel_charge_inr !== 0 && (
                    <div className="flex justify-between text-slate-600">
                      <span>Fuel Charge / CUTE (OtherFeeTotal)</span>
                      <span>{formatInr(fs.fuel_charge_inr, detail.currency)}</span>
                    </div>
                  )}
                  {fs.aviation_security_fee_inr !== 0 && (
                    <div className="flex justify-between text-slate-600">
                      <span>Aviation Security Fee (ASF)</span>
                      <span>{formatInr(fs.aviation_security_fee_inr, detail.currency)}</span>
                    </div>
                  )}
                  {fs.user_development_fee_inr !== 0 && (
                    <div className="flex justify-between text-slate-600">
                      <span>User Development Fee (UDF)</span>
                      <span>{formatInr(fs.user_development_fee_inr, detail.currency)}</span>
                    </div>
                  )}
                  {fs.statutory_tax_inr !== 0 && (
                    <div className="flex justify-between text-slate-600">
                      <span>Arrival UDF / Statutory Levy (TF / RCF / PHF)</span>
                      <span>{formatInr(fs.statutory_tax_inr, detail.currency)}</span>
                    </div>
                  )}
                  {fs.gst_inr !== 0 && (
                    <div className="flex justify-between text-slate-600">
                      <span>IGST / GST</span>
                      <span>{formatInr(fs.gst_inr, detail.currency)}</span>
                    </div>
                  )}
                  {fs.seat_fee_inr !== 0 && (
                    <div className="flex justify-between text-slate-600">
                      <span>Seat Fee (SEAT — excluded from ticket check)</span>
                      <span>{formatInr(fs.seat_fee_inr, detail.currency)}</span>
                    </div>
                  )}

                  <div className="flex justify-between border-t border-slate-100 pt-2 font-semibold text-slate-800">
                    <span>Total Gross Fare ({detail.pax_count} Pax)</span>
                    <span>{formatInr(fs.total_gross_fare_inr, detail.currency)}</span>
                  </div>
                  {fs.deducted_total_inr > 0 && (
                    <div className="flex justify-between text-rose-600">
                      <span>Less: Optional Extras &amp; Penalties</span>
                      <span>−{formatInr(fs.deducted_total_inr, detail.currency)}</span>
                    </div>
                  )}
                  <div className="flex justify-between rounded-xl bg-blue-50/70 px-3 py-2.5 text-sm font-bold text-[#001B94]">
                    <span>
                      Comparable Ticket Fare ({detail.pax_count} Pax · {formatInr(fs.comparable_per_pax_inr, detail.currency)}/pax)
                    </span>
                    <span>{formatInr(fs.comparable_ticket_fare_inr, detail.currency)}</span>
                  </div>
                </div>
              )}
            </div>

            {/* Add-ons Summary Card */}
            <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-2xs">
              <button
                type="button"
                onClick={() => setShowAddonsSummary((v) => !v)}
                className="flex w-full items-center justify-between text-left"
              >
                <span className="text-xs font-bold text-slate-900">
                  Add-ons &amp; Deducted Extras Summary
                </span>
                {showAddonsSummary ? (
                  <ChevronUp className="h-4 w-4 text-slate-400" />
                ) : (
                  <ChevronDown className="h-4 w-4 text-slate-400" />
                )}
              </button>

              {showAddonsSummary && (
                <div className="mt-3 space-y-1.5 border-t border-slate-100 pt-3 text-xs">
                  {fs.deducted_items.length === 0 ? (
                    <p className="text-slate-400">
                      No paid add-ons or servicing extras deducted for this PNR.
                    </p>
                  ) : (
                    fs.deducted_items.map((item) => (
                      <div key={item.code} className="flex justify-between text-slate-600">
                        <span>
                          <strong className="text-slate-800">{item.code}</strong> · {item.full_form}
                        </span>
                        <span className="font-semibold text-rose-600">
                          {formatInr(item.amount_inr, detail.currency)}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>

            {/* Contact & GST Card */}
            <div className="rounded-2xl border border-slate-200 bg-slate-50/70 p-4 text-xs text-slate-600">
              <div className="font-bold text-slate-800">Contact details</div>
              <div className="mt-1 flex flex-wrap gap-x-6 gap-y-1">
                <span>Phone: {detail.phone || "—"}</span>
                <span>Email: {detail.email || "—"}</span>
              </div>
            </div>
          </section>

          {/* Transaction Ledger & Snapshots History */}
          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-2xs">
            <button
              type="button"
              onClick={() => setShowLedger((v) => !v)}
              className="flex w-full items-center justify-between text-left"
            >
              <span className="text-xs font-bold text-slate-900">
                Transaction Report Ledger ({detail.transactions.length} row(s)) &amp; Price Snapshots ({detail.snapshots.length})
              </span>
              {showLedger ? (
                <ChevronUp className="h-4 w-4 text-slate-400" />
              ) : (
                <ChevronDown className="h-4 w-4 text-slate-400" />
              )}
            </button>

            {showLedger && (
              <div className="mt-4 space-y-5">
                <div className="overflow-x-auto">
                  <table className="min-w-full divide-y divide-slate-100 text-[11px]">
                    <thead className="bg-slate-50 text-left font-semibold text-slate-500">
                      <tr>
                        <th className="px-2.5 py-2">Pay #</th>
                        <th className="px-2.5 py-2">Date</th>
                        <th className="px-2.5 py-2">Pax</th>
                        <th className="px-2.5 py-2">Leg / Flight</th>
                        <th className="px-2.5 py-2">BaseFare</th>
                        <th className="px-2.5 py-2">Total / PayAmt</th>
                        <th className="px-2.5 py-2">Extras / Notes</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {detail.transactions.map((t, idx) => (
                        <tr key={idx}>
                          <td className="px-2.5 py-2 font-semibold text-slate-800">
                            {t.payment_number || "—"}
                          </td>
                          <td className="px-2.5 py-2 text-slate-600">
                            {t.payment_dtm || t.transaction_date}
                          </td>
                          <td className="px-2.5 py-2">{t.pax_count}</td>
                          <td className="px-2.5 py-2 text-slate-600">
                            {t.first_leg} ({t.flight_no ? `6E-${t.flight_no}` : ""})
                          </td>
                          <td className="px-2.5 py-2">{formatInr(t.base_fare_inr, detail.currency)}</td>
                          <td className="px-2.5 py-2 font-semibold text-slate-900">
                            {formatInr(
                              t.total_inr !== 0 ? t.total_inr : t.payment_amount_inr,
                              detail.currency
                            )}
                          </td>
                          <td className="px-2.5 py-2 text-slate-500">
                            {t.is_split_transfer
                              ? "Split-PNR passenger transfer"
                              : t.deductibles.map((d) => `${d.code}: ${d.amount_inr}`).join(", ") || "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {detail.snapshots.length > 0 && (
                  <div className="border-t border-slate-100 pt-3">
                    <div className="mb-2 text-xs font-bold text-slate-800">
                      Live Fare Check Snapshots
                    </div>
                    <div className="space-y-1.5 text-xs">
                      {detail.snapshots.slice(0, 10).map((s) => (
                        <div
                          key={s.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2"
                        >
                          <span className="text-slate-600">{formatIstFull(s.checked_at)}</span>
                          <span className="font-semibold text-slate-800">
                            {String(s.raw_fare_meta?.fare_family || "Corporate Plus")}
                          </span>
                          <span className="font-bold text-slate-900">
                            {formatMinorCurrency(s.checked_amount, s.currency)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>

        {/* Right Quick Actions Sidebar — Matching IndiGo Access */}
        <aside className="space-y-4">
          <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-2xs">
            <h3 className="text-sm font-bold text-slate-900">
              Quick <span className="text-emerald-600">actions</span>
            </h3>
            <div className="mt-3 divide-y divide-slate-100 text-xs">
              {primaryWatch && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleRecheckWatch(primaryWatch.id)}
                  className="flex w-full items-center justify-between py-2.5 text-left font-medium text-slate-700 hover:text-[#001B94] disabled:opacity-50"
                >
                  <span className="inline-flex items-center gap-2">
                    <RefreshCw
                      className={`h-3.5 w-3.5 text-[#5B4CE4] ${
                        busyAction === primaryWatch.id ? "animate-spin" : ""
                      }`}
                    />
                    Re-check Live Price
                  </span>
                  <ArrowRight className="h-3.5 w-3.5 text-slate-400" />
                </button>
              )}

              {primaryWatch && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleSyncBooking(primaryWatch.id)}
                  className="flex w-full items-center justify-between py-2.5 text-left font-medium text-slate-700 hover:text-[#001B94] disabled:opacity-50"
                >
                  <span className="inline-flex items-center gap-2">
                    <ShieldCheck className="h-3.5 w-3.5 text-[#001B94]" />
                    Sync from IndiGo My Bookings
                  </span>
                  <ArrowRight className="h-3.5 w-3.5 text-slate-400" />
                </button>
              )}

              {primaryWatch && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    void handleTogglePause(primaryWatch.id, primaryWatch.status === "paused")
                  }
                  className="flex w-full items-center justify-between py-2.5 text-left font-medium text-slate-700 hover:text-[#001B94] disabled:opacity-50"
                >
                  <span className="inline-flex items-center gap-2">
                    {primaryWatch.status === "paused" ? (
                      <Play className="h-3.5 w-3.5 text-emerald-600" />
                    ) : (
                      <Pause className="h-3.5 w-3.5 text-slate-500" />
                    )}
                    {primaryWatch.status === "paused" ? "Resume Price Watch" : "Pause Price Watch"}
                  </span>
                  <ArrowRight className="h-3.5 w-3.5 text-slate-400" />
                </button>
              )}

              <button
                type="button"
                onClick={() => void handleCopyPnr()}
                className="flex w-full items-center justify-between py-2.5 text-left font-medium text-slate-700 hover:text-[#001B94]"
              >
                <span className="inline-flex items-center gap-2">
                  {copied ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600" />
                  ) : (
                    <Copy className="h-3.5 w-3.5 text-slate-500" />
                  )}
                  {copied ? "PNR Copied!" : `Copy PNR (${detail.pnr})`}
                </span>
                <ArrowRight className="h-3.5 w-3.5 text-slate-400" />
              </button>

              <button
                type="button"
                onClick={() => navigate("/bookings/price-watch")}
                className="flex w-full items-center justify-between py-2.5 text-left font-medium text-slate-700 hover:text-[#001B94]"
              >
                <span className="inline-flex items-center gap-2">
                  <History className="h-3.5 w-3.5 text-slate-500" />
                  All Monitored PNRs
                </span>
                <ArrowRight className="h-3.5 w-3.5 text-slate-400" />
              </button>
            </div>
          </div>
        </aside>
      </div>

      {otpChallenge && (
        <OtpPromptModal
          challenge={otpChallenge}
          onClose={() => {
            setOtpChallenge(null);
            setPendingRetry(null);
          }}
          onVerified={async () => {
            const retry = pendingRetry;
            setOtpChallenge(null);
            setPendingRetry(null);
            if (retry) await retry();
          }}
        />
      )}
    </div>
  );
}
