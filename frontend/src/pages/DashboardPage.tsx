export function DashboardPage() {
  const stats = [
    { label: "Monitored Bookings", value: "0", note: "Enroll PNRs to begin tracking" },
    { label: "Price Drop Alerts", value: "0", note: "Awaiting human verification" },
    { label: "Connected Suppliers", value: "2", note: "Authorised test fixtures ready" },
    { label: "Realised Net Savings", value: "₹0", note: "Recorded post-reissue confirmation" },
  ];

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-slate-900">Agency Overview</h2>
        <p className="text-sm text-slate-600">
          Multi-vendor flight meta-search, Price Watch monitoring, and human-approved reissue ledger.
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {stats.map((item) => (
          <div key={item.label} className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
            <p className="text-xs font-medium tracking-wide text-slate-500 uppercase">
              {item.label}
            </p>
            <p className="mt-2 text-3xl font-bold text-slate-900">{item.value}</p>
            <p className="mt-1 text-xs text-slate-500">{item.note}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
