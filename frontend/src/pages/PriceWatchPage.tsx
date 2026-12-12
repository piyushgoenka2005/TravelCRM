import { useState } from "react";
import { previewSavings, SavingsPreviewResponse } from "../lib/api";

export function PriceWatchPage() {
  const [orig, setOrig] = useState(12000);
  const [newFare, setNewFare] = useState(9000);
  const [reissueFee, setReissueFee] = useState(500);
  const [supplierFee, setSupplierFee] = useState(0);
  const [commissionPct, setCommissionPct] = useState(20);
  const [result, setResult] = useState<SavingsPreviewResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function calculate() {
    setError(null);
    try {
      const res = await previewSavings({
        original_ticket_value: orig,
        new_ticket_value: newFare,
        airline_reissue_charges: reissueFee,
        supplier_fees: supplierFee,
        commission_pct: commissionPct,
      });
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to calculate savings");
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-slate-900">Price Watch &amp; Savings Estimator</h2>
        <p className="text-sm text-slate-600">
          Validate net reissue savings after airline/supplier charges before routing for human approval.
        </p>
      </div>

      <div className="grid gap-4 rounded-xl border border-slate-200 bg-white p-5 shadow-xs sm:grid-cols-3">
        <label className="text-xs font-medium text-slate-600">
          Original Ticket Value (₹)
          <input
            type="number"
            value={orig}
            onChange={(e) => setOrig(Number(e.target.value))}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
        </label>
        <label className="text-xs font-medium text-slate-600">
          New Ticket Cost (₹)
          <input
            type="number"
            value={newFare}
            onChange={(e) => setNewFare(Number(e.target.value))}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
        </label>
        <label className="text-xs font-medium text-slate-600">
          Airline Reissue Charges (₹)
          <input
            type="number"
            value={reissueFee}
            onChange={(e) => setReissueFee(Number(e.target.value))}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
        </label>
        <label className="text-xs font-medium text-slate-600">
          Supplier Fees (₹)
          <input
            type="number"
            value={supplierFee}
            onChange={(e) => setSupplierFee(Number(e.target.value))}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
        </label>
        <label className="text-xs font-medium text-slate-600">
          Platform Share (%)
          <input
            type="number"
            value={commissionPct}
            onChange={(e) => setCommissionPct(Number(e.target.value))}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
        </label>
        <div className="flex items-end">
          <button
            type="button"
            onClick={calculate}
            className="w-full rounded-lg bg-teal-600 px-4 py-2 text-sm font-semibold text-white hover:bg-teal-700"
          >
            Calculate Net Savings
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          {error}
        </div>
      )}

      {result && (
        <div className="grid gap-4 sm:grid-cols-3">
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-xs text-slate-500">Estimated Net Savings</p>
            <p className="mt-1 text-2xl font-bold text-slate-900">
              ₹{result.estimated_net_savings.toLocaleString("en-IN")}
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-xs text-slate-500">Platform Commission</p>
            <p className="mt-1 text-2xl font-bold text-teal-700">
              ₹{result.platform_commission.toLocaleString("en-IN")}
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-xs text-slate-500">Agency Retained Savings</p>
            <p className="mt-1 text-2xl font-bold text-emerald-700">
              ₹{result.agency_retained_savings.toLocaleString("en-IN")}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
