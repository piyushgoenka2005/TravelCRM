import { AlertTriangle, CreditCard, ShieldAlert } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { IndiGoGuardSnapshot, TenantConfig } from "../lib/api";

interface PriceWatchUnpaidBannerProps {
  tenant: TenantConfig | null;
  hasFareSource: boolean;
  guardSnap: IndiGoGuardSnapshot | null;
}

export function PriceWatchUnpaidBanner({
  tenant,
  hasFareSource,
  guardSnap,
}: PriceWatchUnpaidBannerProps) {
  const navigate = useNavigate();

  if (tenant && !tenant.price_watch_enabled) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-800">
        <div className="flex items-center gap-2.5">
          <CreditCard className="h-4 w-4 shrink-0 text-red-600" />
          <div>
            <strong className="font-bold">Price Watch Disabled for Agency Plan.</strong>{" "}
            Automated price checks are paused until the <code>price_watch</code> feature flag is
            enabled on your subscription.
          </div>
        </div>
      </div>
    );
  }

  if (tenant && (tenant.subscription_status === "past_due" || tenant.subscription_status === "unpaid")) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-900">
        <div className="flex items-center gap-2.5">
          <CreditCard className="h-4 w-4 shrink-0 text-amber-600" />
          <div>
            <strong className="font-bold">
              Billing Attention Needed ({tenant.subscription_status.replace("_", " ")}).
            </strong>{" "}
            Renew your agency subscription to keep 3× daily automated price monitoring active.
          </div>
        </div>
      </div>
    );
  }

  if (guardSnap?.circuit_breaker.state === "open") {
    const mins = Math.max(1, Math.ceil(guardSnap.circuit_breaker.remaining_cooldown_ms / 60000));
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
        <div className="flex items-center gap-2.5">
          <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600" />
          <div>
            <strong className="font-bold">
              Supplier Cooldown Active ({mins} min remaining).
            </strong>{" "}
            Background checks for IndiGo are safely paused without counting failures:{" "}
            {guardSnap.circuit_breaker.last_reason || "rate limit protection"}
          </div>
        </div>
        <button
          type="button"
          onClick={() => navigate("/connectors")}
          className="rounded-xl border border-amber-300 bg-white px-3 py-1.5 font-semibold text-amber-800 hover:bg-amber-100"
        >
          Manage Suppliers
        </button>
      </div>
    );
  }

  if (!hasFareSource) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-orange-200 bg-orange-50 px-4 py-3 text-xs text-orange-900">
        <div className="flex items-center gap-2.5">
          <AlertTriangle className="h-4 w-4 shrink-0 text-orange-600" />
          <div>
            <strong className="font-bold">Supplier Connector Attention Needed.</strong> Connect your
            IndiGo NDC API credentials or Agent Portal fallback on Suppliers before running live
            checks.
          </div>
        </div>
        <button
          type="button"
          onClick={() => navigate("/connectors")}
          className="rounded-xl bg-orange-600 px-3 py-1.5 font-semibold text-white hover:bg-orange-700"
        >
          Open Suppliers
        </button>
      </div>
    );
  }

  return null;
}
