import { useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  History,
  Pause,
  Play,
  RefreshCw,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  TrendingDown,
} from "lucide-react";
import { formatMinorCurrency, SaaSPriceWatchItem } from "../lib/api";

interface PriceWatchCardProps {
  watch: SaaSPriceWatchItem;
  busy?: boolean;
  checking?: boolean;
  onRecheck: (watchId: string) => void;
  onSyncBooking?: (watchId: string) => void;
  onTogglePause: (watch: SaaSPriceWatchItem) => void;
  onResolveFailure: (watch: SaaSPriceWatchItem) => void;
  onViewSnapshots: (watch: SaaSPriceWatchItem) => void;
  onDelete: (watchId: string) => void;
  onReview?: (watch: SaaSPriceWatchItem, verdict: "confirmed" | "wrong_alert" | "clear") => void;
}

function formatIstShort(iso?: string | null): string {
  if (!iso) return "Never";
  try {
    return (
      new Date(iso).toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      }) + " IST"
    );
  } catch {
    return iso;
  }
}

export function PriceWatchCard({
  watch,
  busy = false,
  checking = false,
  onRecheck,
  onSyncBooking,
  onTogglePause,
  onResolveFailure,
  onViewSnapshots,
  onDelete,
  onReview,
}: PriceWatchCardProps) {
  const [showFareBreakdown, setShowFareBreakdown] = useState(false);
  const isCheckingNow = checking || busy;
  const hasSavings = watch.price_delta != null && watch.price_delta > 0;
  const deductedExtrasInr = Number(watch.deducted_extras_inr ?? 0);
  const deductedItems = watch.fare_breakdown?.deducted_items ?? [];
  const isDropped = watch.status === "price_dropped";
  const isFailing = watch.status === "failing";
  const isPaused = watch.status === "paused";

  const statusBadge = isCheckingNow
    ? { label: "Checking Price…", cls: "animate-pulse bg-amber-200 text-amber-900" }
    : isDropped
    ? { label: "Price Dropped", cls: "bg-emerald-100 text-emerald-800" }
    : isFailing
      ? { label: "Failing", cls: "bg-red-100 text-red-700" }
      : isPaused
        ? { label: "Paused", cls: "bg-slate-200 text-slate-600" }
        : watch.status === "cancelled"
          ? { label: "Cancelled", cls: "bg-slate-200 text-slate-600" }
          : watch.status === "changed"
            ? {
                label:
                  watch.failure_code === "PRE_REPORT_BOOKING"
                    ? "Missing Prior Month"
                    : "Itinerary Changed",
                cls: "bg-amber-100 text-amber-800",
              }
          : watch.status === "flown"
            ? { label: "Flown", cls: "bg-slate-100 text-slate-500" }
            : watch.status === "ancillary_only"
              ? { label: "Fee / Add-on Only", cls: "bg-amber-50 text-amber-700" }
              : { label: "Active", cls: "bg-indigo-50 text-[#5B4CE4]" };

  return (
    <div
      className={`flex flex-col justify-between rounded-2xl border p-4 shadow-xs transition ${
        isCheckingNow
          ? "border-amber-400 bg-amber-50/80 ring-2 ring-amber-300/70 shadow-sm"
          : isDropped
            ? "border-emerald-200/90 bg-white ring-1 ring-emerald-100"
            : isFailing
              ? "border-red-200/90 bg-white"
              : "border-slate-200/90 bg-white"
      }`}
    >
      <div className="space-y-3">
        {/* Card Header: PNR, Booking Ref, Supplier & Status */}
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Link
                to={`/bookings/pnr/${watch.pnr}`}
                className="text-sm font-bold text-[#001B94] hover:underline"
                title="Open IndiGo-style Itinerary & Fare Breakdown Page"
              >
                {watch.pnr}
              </Link>
              <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                {watch.booking_ref}
              </span>
              <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500 uppercase">
                {watch.supplier_code}
              </span>
              {watch.is_corporate && (
                <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-[#5B4CE4]">
                  {watch.corporate_code || "CORP"}
                </span>
              )}
              {watch.product_class && (
                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500">
                  Fare {watch.product_class}
                </span>
              )}
              {(watch.pax_count ?? 1) > 1 && (
                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500">
                  {watch.pax_count} pax
                </span>
              )}
              {watch.booked_fare_estimated && (
                <span
                  title="Return / multi-city booking: the paid fare is split evenly across journeys, so savings are indicative and no automatic alert is sent."
                  className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700"
                >
                  Estimated fare
                </span>
              )}
            </div>
            <div className="mt-1 text-xs font-medium text-slate-700">
              {watch.flight_number ? `${watch.flight_number} · ` : ""}
              {watch.origin} → {watch.destination} · {watch.cabin_class}
            </div>
            <div className="text-[11px] text-slate-400">
              Departs {watch.depart_at.slice(0, 10)}
              {watch.passenger_last_name ? ` · ${watch.passenger_last_name}` : ""}
            </div>
          </div>

          <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${statusBadge.cls}`}>
            {statusBadge.label}
          </span>
        </div>

        {/* Fare Comparison Row */}
        <div className="grid grid-cols-3 gap-2 rounded-xl border border-slate-100 bg-slate-50/70 p-3 text-xs">
          <div>
            <div className="text-[10px] font-semibold uppercase text-slate-400">Booked</div>
            <div className="mt-0.5 font-bold text-slate-800">
              {formatMinorCurrency(watch.booked_amount, watch.currency)}
            </div>
          </div>
          <div>
            <div className="text-[10px] font-semibold uppercase text-slate-400">Current</div>
            <div
              className={`mt-0.5 font-bold ${
                hasSavings ? "text-emerald-700" : "text-slate-700"
              }`}
            >
              {formatMinorCurrency(watch.current_amount, watch.currency)}
            </div>
          </div>
          <div>
            <div className="text-[10px] font-semibold uppercase text-slate-400">Savings</div>
            {hasSavings ? (
              <div className="mt-0.5 inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-800">
                <TrendingDown className="h-3 w-3" />
                {formatMinorCurrency(watch.price_delta, watch.currency)}
              </div>
            ) : (
              <div className="mt-0.5 text-slate-400">—</div>
            )}
          </div>
        </div>

        {/* Deducted Extras Transparency Strip */}
        {(deductedExtrasInr > 0 || deductedItems.length > 0) && (
          <div className="rounded-xl border border-slate-100 bg-slate-50/50 px-3 py-2 text-[11px] text-slate-600">
            <button
              type="button"
              onClick={() => setShowFareBreakdown((prev) => !prev)}
              className="flex w-full items-center justify-between text-left font-medium text-slate-600 hover:text-slate-900"
            >
              <span>
                Excl.{" "}
                <strong className="text-slate-800">
                  {formatMinorCurrency(Math.round(deductedExtrasInr * 100), watch.currency)}
                </strong>{" "}
                optional extras
                {watch.fare_breakdown?.gross_total_inr != null &&
                (watch.pax_count ?? 1) === 1 &&
                !watch.booked_fare_estimated
                  ? ` (Gross ₹${Math.round(watch.fare_breakdown.gross_total_inr).toLocaleString("en-IN")})`
                  : ""}
              </span>
              {showFareBreakdown ? (
                <ChevronUp className="h-3.5 w-3.5 text-slate-400" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
              )}
            </button>
            {showFareBreakdown && deductedItems.length > 0 && (
              <div className="mt-2 space-y-1 border-t border-slate-200/70 pt-2 text-[10.5px]">
                {deductedItems.map((item) => (
                  <div key={item.code} className="flex items-center justify-between gap-2">
                    <span className="truncate text-slate-600">
                      <span className="font-semibold text-slate-700">{item.code}</span> ·{" "}
                      {item.full_form}
                    </span>
                    <span className="shrink-0 font-semibold text-rose-600">
                      −{formatMinorCurrency(Math.round(item.amount_inr * 100), watch.currency)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Failure / Info Diagnostics */}
        {(isFailing || watch.failure_reason) && (
          <div
            className={`flex items-start gap-2 rounded-xl border p-2.5 text-[11px] ${
              watch.failure_code === "PRE_REPORT_BOOKING"
                ? "border-amber-200 bg-amber-50/70 text-amber-800"
                : "border-red-200 bg-red-50/70 text-red-700"
            }`}
          >
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div className="min-w-0">
              <div className="font-bold">
                {watch.failure_code || "SUPPLIER_ERROR"}
                {watch.failure_code === "PRE_REPORT_BOOKING"
                  ? ""
                  : ` (${watch.consecutive_failures}/3 failures)`}
              </div>
              {watch.failure_reason && <div className="truncate">{watch.failure_reason}</div>}
            </div>
          </div>
        )}
      </div>

      {/* Footer Timestamps & Actions */}
      <div className="mt-3 space-y-2.5 border-t border-slate-100 pt-3">
        <div className="flex items-center justify-between text-[11px] text-slate-400">
          <span>Checked: {formatIstShort(watch.last_checked_at)}</span>
          <span className="uppercase">{watch.service_type}</span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => onRecheck(watch.id)}
            className="inline-flex items-center gap-1 rounded-lg bg-[#5B4CE4] px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#4a3cd0] disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${busy ? "animate-spin" : ""}`} />
            Re-check Now
          </button>

          {onSyncBooking &&
            (watch.status === "changed" ||
              Boolean(watch.failure_reason?.includes("Could not find IndiGo flight")) ||
              Boolean(watch.failure_reason?.includes("No IndiGo flights returned"))) && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onSyncBooking(watch.id)}
                title="Pull latest flight number, departure time, and fare from IndiGo Access My Bookings"
                className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-[11px] font-semibold text-[#5B4CE4] hover:bg-indigo-100 disabled:opacity-50"
              >
                Sync PNR
              </button>
            )}

          <button
            type="button"
            disabled={busy}
            onClick={() => onTogglePause(watch)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
          >
            {isPaused ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}
            {isPaused ? "Resume" : "Pause"}
          </button>

          {(isFailing || watch.consecutive_failures > 0) && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onResolveFailure(watch)}
              className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-100"
            >
              <CheckCircle2 className="h-3 w-3" />
              Resolve Failure
            </button>
          )}

          {onReview && (isDropped || watch.review_verdict) && (
            watch.review_verdict ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => onReview(watch, "clear")}
                title={watch.review_note ?? "Click to clear the review"}
                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-semibold ${
                  watch.review_verdict === "confirmed"
                    ? "border border-emerald-200 bg-emerald-50 text-emerald-700"
                    : "border border-red-200 bg-red-50 text-red-700"
                }`}
              >
                {watch.review_verdict === "confirmed" ? (
                  <ThumbsUp className="h-3 w-3" />
                ) : (
                  <ThumbsDown className="h-3 w-3" />
                )}
                {watch.review_verdict === "confirmed" ? "Confirmed" : "Wrong alert"}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onReview(watch, "confirmed")}
                  title="You checked IndiGo and the lower fare is real"
                  className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-50"
                >
                  <ThumbsUp className="h-3 w-3" />
                  Confirmed
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onReview(watch, "wrong_alert")}
                  title="IndiGo does not show this saving for the same flight and fare"
                  className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-red-700 hover:bg-red-50"
                >
                  <ThumbsDown className="h-3 w-3" />
                  Wrong alert
                </button>
              </>
            )
          )}

          <Link
            to={`/bookings/pnr/${watch.pnr}`}
            className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-blue-50/70 px-2.5 py-1.5 text-[11px] font-semibold text-[#001B94] hover:bg-blue-100"
          >
            Itinerary
          </Link>

          <button
            type="button"
            onClick={() => onViewSnapshots(watch)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
          >
            <History className="h-3 w-3" />
            Snapshots
          </button>

          <button
            type="button"
            onClick={() => onDelete(watch.id)}
            aria-label={`Remove watch ${watch.pnr}`}
            className="ml-auto inline-flex items-center rounded-lg border border-red-200 bg-white p-1.5 text-red-600 hover:bg-red-50"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}
