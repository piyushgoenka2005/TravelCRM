import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Activity,
  Check,
  Clock,
  Copy,
  History,
  KeyRound,
  Plane,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import {
  AlertItem,
  cancelJobRun,
  checkSinglePnr,
  ConnectorPublic,
  deletePnrWatch,
  FareHistoryItem,
  getJobStatus,
  getPnrFareHistory,
  JobRunItem,
  listAlerts,
  listConnectors,
  listJobRuns,
  listNdcConnections,
  listPnrWatches,
  NdcConnectionPublic,
  OtpChallenge,
  OtpRequiredError,
  PnrWatchItem,
  startAsyncPriceCheck,
  syncMainAccountPnrs,
  syncNdcPnrs,
  updatePnrWatchStatus,
} from "../lib/api";
import { OtpPromptModal } from "../components/OtpPromptModal";

type WatchFilter = "all" | "drops" | "active" | "paused";

const PAGE_SIZE = 50;

function formatIstDateTime(iso?: string | null): string {
  if (!iso) return "—";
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

export function PriceWatchPage() {
  const navigate = useNavigate();
  const [watches, setWatches] = useState<PnrWatchItem[]>([]);
  const [alerts, setAlerts] = useState<AlertItem[]>([]);
  const [ndcConnections, setNdcConnections] = useState<NdcConnectionPublic[]>([]);
  const [connectors, setConnectors] = useState<ConnectorPublic[]>([]);
  const [jobs, setJobs] = useState<JobRunItem[]>([]);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<WatchFilter>("all");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [copiedPnr, setCopiedPnr] = useState<string | null>(null);
  const [historyTarget, setHistoryTarget] = useState<PnrWatchItem | null>(null);
  const [historyItems, setHistoryItems] = useState<FareHistoryItem[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [activeJob, setActiveJob] = useState<JobRunItem | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [otpChallenge, setOtpChallenge] = useState<OtpChallenge | null>(null);
  const [pendingRetry, setPendingRetry] = useState<(() => Promise<void>) | null>(null);

  async function refresh() {
    try {
      const [w, a, ndc, c, j] = await Promise.all([
        listPnrWatches(),
        listAlerts(),
        listNdcConnections(),
        listConnectors(),
        listJobRuns(),
      ]);
      setWatches(w);
      setAlerts(a);
      setNdcConnections(ndc);
      setConnectors(c);
      setJobs(j);
      if (j[0]?.status === "running") {
        setActiveJob(j[0]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load Price Watch data");
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  useEffect(() => {
    if (!activeJob || activeJob.status !== "running") return;
    let cancelled = false;

    const timer = window.setInterval(async () => {
      try {
        const [job, w, a] = await Promise.all([
          getJobStatus(activeJob.id),
          listPnrWatches(),
          listAlerts(),
        ]);
        if (cancelled) return;
        setWatches(w);
        setAlerts(a);

        if (job.status === "running") {
          setActiveJob(job);
          return;
        }

        setActiveJob(null);
        await refresh();

        if (job.status === "awaiting_otp" && job.otp_challenge) {
          setOtpChallenge(job.otp_challenge);
          setPendingRetry(() => () => startAsyncRun(job.id));
          return;
        }
        if (job.status === "completed") {
          setStatusMessage(
            `Checked ${job.items_succeeded} active PNR(s) across ${job.buckets_total} route+date search(es).`
          );
        } else if (job.status === "completed_with_errors") {
          setError(
            `${job.items_failed} PNR check(s) failed (${job.items_succeeded} succeeded)${
              job.error_summary ? `: ${job.error_summary}` : "."
            }`
          );
        } else if (job.status === "cancelled") {
          setStatusMessage(
            job.current_step ??
              `Stopped at ${job.buckets_completed}/${job.buckets_total} route+dates.`
          );
        } else if (job.error_summary) {
          setError(job.error_summary);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to poll job progress");
        }
      }
    }, 2500);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeJob?.id, activeJob?.status]);

  const ndcConnected = ndcConnections.some((n) => n.status === "connected");
  const portalBookingConnected = connectors.some(
    (c) => c.account_role === "main_pnr" && (c.status === "connected" || c.imap_auto_otp)
  );
  const latestJob = jobs[0];

  async function handleSyncPnrs() {
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      if (ndcConnected) {
        const res = await syncNdcPnrs();
        setStatusMessage(
          `Synced ${res.fetched} PNR(s) via IndiGo NDC API (${res.newly_enrolled} new).`
        );
      } else {
        const res = await syncMainAccountPnrs();
        setStatusMessage(
          `Synced ${res.fetched} PNR(s) via Agent Portal fallback (${res.newly_enrolled} new).`
        );
      }
      await refresh();
    } catch (err) {
      if (err instanceof OtpRequiredError) {
        setOtpChallenge(err.challenge);
        setPendingRetry(() => handleSyncPnrs);
        return;
      }
      setError(err instanceof Error ? err.message : "PNR sync failed");
    } finally {
      setBusy(false);
    }
  }

  async function startAsyncRun(resumeJobId?: string | null) {
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const job = await startAsyncPriceCheck({
        enforce_due: false,
        include_sync: false,
        resume_job_id: resumeJobId ?? null,
      });
      setActiveJob(job);
    } catch (err) {
      if (err instanceof OtpRequiredError) {
        setOtpChallenge(err.challenge);
        setPendingRetry(() => () => startAsyncRun(resumeJobId));
        return;
      }
      setError(err instanceof Error ? err.message : "Could not start price check");
    } finally {
      setBusy(false);
    }
  }

  async function handleRunDue() {
    await startAsyncRun(null);
  }

  async function handleCancelActiveJob() {
    if (!activeJob) return;
    try {
      const updated = await cancelJobRun(activeJob.id);
      setActiveJob(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to cancel running job");
    }
  }

  async function handleCheckSingle(watchId: string) {
    setError(null);
    setStatusMessage(null);
    try {
      const res = await checkSinglePnr(watchId);
      if (res.status === "error" && typeof res.error === "string") {
        setError(res.error);
      }
      await refresh();
    } catch (err) {
      if (err instanceof OtpRequiredError) {
        setOtpChallenge(err.challenge);
        setPendingRetry(() => () => handleCheckSingle(watchId));
        return;
      }
      setError(err instanceof Error ? err.message : "Check failed");
    }
  }

  async function handleOpenHistory(watch: PnrWatchItem) {
    setHistoryTarget(watch);
    setHistoryItems([]);
    setHistoryLoading(true);
    try {
      setHistoryItems(await getPnrFareHistory(watch.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load fare history");
    } finally {
      setHistoryLoading(false);
    }
  }

  async function handleCopyPnr(pnr: string) {
    try {
      await navigator.clipboard.writeText(pnr);
      setCopiedPnr(pnr);
      setTimeout(() => setCopiedPnr((prev) => (prev === pnr ? null : prev)), 1500);
    } catch {
      // Clipboard API unavailable in non-HTTPS context
    }
  }

  const filteredWatches = useMemo(() => {
    const q = query.trim().toUpperCase();
    return watches.filter((w) => {
      if (filter === "active" && w.status !== "active") return false;
      if (filter === "paused" && w.status !== "paused") return false;
      if (
        filter === "drops" &&
        !(
          w.last_observed_fare != null &&
          w.paid_fare - w.last_observed_fare >= w.min_savings_alert
        )
      ) {
        return false;
      }
      if (!q) return true;
      return (
        w.pnr.toUpperCase().includes(q) ||
        w.passenger_last_name.toUpperCase().includes(q) ||
        w.flight_number.toUpperCase().includes(q) ||
        w.origin.toUpperCase().includes(q) ||
        w.destination.toUpperCase().includes(q) ||
        (w.corporate_code ?? "").toUpperCase().includes(q)
      );
    });
  }, [watches, query, filter]);

  const visibleWatches = filteredWatches.slice(0, visibleCount);

  return (
    <div className="space-y-6">
      {/* Sub-navigation Pill Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => navigate("/search")}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <Plane className="h-3.5 w-3.5 text-emerald-600" />
            Flights
          </button>
          <div className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-200/80 bg-emerald-50 px-3.5 py-2 text-xs font-bold text-emerald-700">
            <Activity className="h-3.5 w-3.5" />
            Price watch
            {alerts.length > 0 && (
              <span className="ml-0.5 rounded-full bg-amber-400 px-1.5 py-0.2 text-[10px] font-bold text-slate-900">
                {alerts.length}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => navigate("/connectors")}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <KeyRound className="h-3.5 w-3.5 text-orange-500" />
            Suppliers
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy || activeJob?.status === "running"}
            onClick={handleSyncPnrs}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} />
            Sync PNRs
          </button>
          <button
            type="button"
            disabled={busy || activeJob?.status === "running"}
            onClick={handleRunDue}
            className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${busy || activeJob?.status === "running" ? "animate-spin" : ""}`}
            />
            {activeJob?.status === "running" ? "Checking Fares..." : "Run Price Check"}
          </button>
        </div>
      </div>

      {/* Monitoring Overview Bar */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-200/90 bg-slate-50/70 px-5 py-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm font-bold text-slate-900">
            <ShieldCheck className="h-4 w-4 text-emerald-600" />
            Automated IndiGo Price Monitoring (3× Daily IST)
          </div>
          <p className="text-xs text-slate-500">
            Active PNRs are checked automatically 3× daily at <strong>06:00, 14:00, and 22:00 IST</strong>{" "}
            against comparable retail and corporate fares. Alerts fire once per lower fare tier.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <button
            type="button"
            onClick={() => navigate("/connectors")}
            className={`rounded-full px-3 py-1 font-semibold ${
              ndcConnected
                ? "bg-emerald-50 text-emerald-700"
                : "bg-amber-50 text-amber-700 hover:bg-amber-100"
            }`}
          >
            IndiGo NDC API: {ndcConnected ? "Connected" : "Configure in Suppliers"}
          </button>
          {portalBookingConnected && (
            <span className="rounded-full bg-slate-100 px-3 py-1 font-semibold text-slate-600">
              Portal Fallback: Active
            </span>
          )}
          {latestJob && (
            <span className="rounded-full border border-slate-200 bg-white px-3 py-1 font-medium text-slate-600">
              Last Run: {latestJob.status} ({latestJob.items_succeeded}/{latestJob.items_total})
            </span>
          )}
        </div>
      </div>

      {activeJob && activeJob.status === "running" && (
        <div className="space-y-2.5 rounded-2xl border border-indigo-200 bg-indigo-50/50 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <div className="text-xs font-bold text-slate-900">
                Live Fare Check Running ({activeJob.buckets_completed}/{activeJob.buckets_total}{" "}
                route+dates)
              </div>
              <div className="text-xs text-slate-600">
                {activeJob.current_step || "Preparing route searches..."} ·{" "}
                <strong>{activeJob.items_succeeded}</strong>/{activeJob.items_total} PNRs updated
              </div>
            </div>
            <button
              type="button"
              disabled={activeJob.cancel_requested}
              onClick={handleCancelActiveJob}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              {activeJob.cancel_requested ? "Stopping..." : "Stop"}
            </button>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-indigo-100">
            <div
              className="h-full rounded-full bg-[#5B4CE4] transition-all duration-500"
              style={{
                width: `${
                  activeJob.buckets_total > 0
                    ? Math.min(
                        100,
                        Math.round((activeJob.buckets_completed / activeJob.buckets_total) * 100)
                      )
                    : 8
                }%`,
              }}
            />
          </div>
        </div>
      )}

      {!activeJob &&
        latestJob &&
        (latestJob.status === "awaiting_otp" ||
          latestJob.status === "interrupted" ||
          latestJob.status === "cancelled") && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50/70 px-4 py-3 text-xs text-amber-900">
            <div>
              <strong>
                Price check paused ({latestJob.buckets_completed}/{latestJob.buckets_total}{" "}
                route+dates finished)
              </strong>
              {latestJob.error_summary ? ` — ${latestJob.error_summary}` : ""}
            </div>
            <button
              type="button"
              onClick={() => {
                if (latestJob.status === "awaiting_otp" && latestJob.otp_challenge) {
                  setOtpChallenge(latestJob.otp_challenge);
                  setPendingRetry(() => () => startAsyncRun(latestJob.id));
                } else {
                  void startAsyncRun(latestJob.id);
                }
              }}
              className="rounded-lg bg-amber-600 px-3 py-1.5 font-semibold text-white hover:bg-amber-700"
            >
              {latestJob.status === "awaiting_otp" ? "Enter OTP & Resume" : "Resume Remaining"}
            </button>
          </div>
        )}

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

      {/* Price Drop Alert Cards */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-base font-bold text-slate-900">
            Price Drop Alerts ({alerts.length})
          </h3>
          <span className="text-xs text-slate-400">
            Comparable fare drops detected vs. original booked fare
          </span>
        </div>

        {alerts.length === 0 ? (
          <div className="rounded-2xl border border-slate-200/90 bg-slate-50/60 p-5 text-sm text-slate-500">
            No price drops detected yet. Notifications appear here with full PNR, fare, and check
            time details when a comparable fare drops below the original paid fare.
          </div>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {alerts.map((a) => (
              <div
                key={a.id}
                className="rounded-2xl border border-emerald-200/90 bg-white p-4 shadow-2xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-md bg-emerald-600 px-2 py-0.5 text-xs font-bold text-white">
                      Drop ₹{(a.price_difference ?? a.net_savings).toLocaleString("en-IN")}
                    </span>
                    <span className="text-sm font-bold text-slate-900">
                      IndiGo {a.flight_number} · {a.route.replace("-", " → ")}
                    </span>
                    {a.is_corporate && (
                      <span className="rounded-md bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-[#5B4CE4]">
                        Corporate{a.corporate_code ? `: ${a.corporate_code}` : ""}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyPnr(a.pnr)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs font-bold text-slate-800 hover:bg-slate-100"
                  >
                    {copiedPnr === a.pnr ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-600" /> Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3 text-slate-500" /> PNR {a.pnr}
                      </>
                    )}
                  </button>
                </div>

                <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-slate-600">
                  {a.passenger_last_name && (
                    <span>
                      Passenger: <strong>{a.passenger_last_name}</strong>
                    </span>
                  )}
                  {a.travel_date && (
                    <span>
                      Travel Date: <strong>{a.travel_date}</strong>
                    </span>
                  )}
                </div>

                <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs">
                  <span className="rounded-md bg-indigo-50 px-2 py-0.5 font-medium text-[#5B4CE4] line-through">
                    Original ₹{a.old_fare.toLocaleString("en-IN")}
                  </span>
                  <span className="text-slate-400">→</span>
                  <span className="rounded-md bg-emerald-50 px-2 py-0.5 font-bold text-emerald-700">
                    Current ₹{a.new_fare.toLocaleString("en-IN")}
                  </span>
                </div>

                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                  <span className="inline-flex items-center gap-1 font-medium text-slate-600">
                    <Clock className="h-3 w-3 text-emerald-600" /> Checked{" "}
                    {formatIstDateTime(a.checked_at || a.sent_at)}
                  </span>
                  <span>
                    Channel:{" "}
                    {a.channel === "in_app"
                      ? "Website"
                      : a.channel === "email"
                        ? "Email"
                        : "Telegram"}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Monitored PNRs Directory */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-base font-bold text-slate-900">
            Monitored PNRs ({watches.length})
          </h3>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setVisibleCount(PAGE_SIZE);
                }}
                placeholder="Search PNR, surname, flight, corp..."
                className="w-64 rounded-xl border border-slate-200 bg-white py-1.5 pr-3 pl-8 text-xs focus:border-[#5B4CE4] focus:outline-none"
              />
            </div>

            {(
              [
                ["all", "All"],
                ["drops", "Price Drops"],
                ["active", "Active"],
                ["paused", "Paused"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => {
                  setFilter(key);
                  setVisibleCount(PAGE_SIZE);
                }}
                className={`rounded-lg px-2.5 py-1.5 text-xs font-semibold ${
                  filter === key
                    ? "bg-[#5B4CE4] text-white"
                    : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto rounded-2xl border border-slate-200/90">
          <table className="min-w-full divide-y divide-slate-200 text-sm">
            <thead className="bg-slate-50 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">PNR &amp; Passenger</th>
                <th className="px-4 py-3">Flight &amp; Route</th>
                <th className="px-4 py-3">Original Fare</th>
                <th className="px-4 py-3">Current Fare</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {visibleWatches.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                    {watches.length === 0
                      ? 'No synced PNRs yet. Connect IndiGo NDC API (or Portal fallback) in Suppliers and click "Sync PNRs".'
                      : "No PNRs match your current filter."}
                  </td>
                </tr>
              ) : (
                visibleWatches.map((w) => {
                  const hasDrop =
                    w.last_observed_fare != null &&
                    w.paid_fare - w.last_observed_fare >= w.min_savings_alert;
                  return (
                    <tr key={w.id} className="hover:bg-slate-50/60">
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-bold text-slate-900">{w.pnr}</span>
                          {w.is_corporate && (
                            <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-[#5B4CE4]">
                              {w.corporate_code || "Corp"}
                            </span>
                          )}
                        </div>
                        {w.passenger_last_name && (
                          <div className="text-xs text-slate-500">{w.passenger_last_name}</div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-slate-600">
                        <div className="font-medium text-slate-800">
                          {w.flight_number} · {w.origin} → {w.destination}
                        </div>
                        <div className="text-xs text-slate-400">
                          {w.travel_date}
                          {w.fare_family ? ` · ${w.fare_family}` : ""}
                        </div>
                      </td>
                      <td className="px-4 py-3">₹{w.paid_fare.toLocaleString("en-IN")}</td>
                      <td className="px-4 py-3">
                        {w.last_observed_fare != null ? (
                          <div>
                            <span
                              className={`font-semibold ${
                                hasDrop ? "text-emerald-700" : "text-slate-700"
                              }`}
                            >
                              ₹{w.last_observed_fare.toLocaleString("en-IN")}
                            </span>
                            {w.last_checked_at && (
                              <div className="text-[11px] text-slate-400">
                                {formatIstDateTime(w.last_checked_at)}
                              </div>
                            )}
                          </div>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                            w.status === "active"
                              ? "bg-emerald-50 text-emerald-700"
                              : "bg-slate-100 text-slate-500"
                          }`}
                        >
                          {w.status === "active" ? "Active" : "Paused"}
                        </span>
                        {w.last_error && (
                          <div
                            title={w.last_error}
                            className="mt-1 max-w-[200px] truncate text-[11px] text-red-600"
                          >
                            {w.last_error}
                          </div>
                        )}
                      </td>
                      <td className="space-x-1.5 px-4 py-3 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => void handleOpenHistory(w)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                        >
                          <History className="h-3 w-3" /> History
                        </button>
                        <button
                          type="button"
                          disabled={w.status !== "active"}
                          onClick={() => void handleCheckSingle(w.id)}
                          className="rounded-lg bg-[#5B4CE4] px-2.5 py-1 text-xs font-semibold text-white hover:bg-[#4a3cd0] disabled:opacity-50"
                        >
                          Check Now
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            setError(null);
                            try {
                              await updatePnrWatchStatus(
                                w.id,
                                w.status === "active" ? "paused" : "active"
                              );
                              await refresh();
                            } catch (err) {
                              setError(
                                err instanceof Error ? err.message : "Status update failed"
                              );
                            }
                          }}
                          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                        >
                          {w.status === "active" ? "Pause" : "Resume"}
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            setError(null);
                            setStatusMessage(null);
                            try {
                              await deletePnrWatch(w.id);
                              await refresh();
                            } catch (err) {
                              setError(err instanceof Error ? err.message : "Delete failed");
                            }
                          }}
                          className="rounded-lg border border-red-200 bg-white px-2.5 py-1 text-xs font-semibold text-red-600 hover:bg-red-50"
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {filteredWatches.length > visibleCount && (
          <div className="flex justify-center">
            <button
              type="button"
              onClick={() => setVisibleCount((c) => c + PAGE_SIZE)}
              className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              Show more ({visibleWatches.length} of {filteredWatches.length} shown)
            </button>
          </div>
        )}
      </div>

      {/* Fare History Modal */}
      {historyTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/30 p-4">
          <div className="w-full max-w-xl rounded-2xl bg-white p-5 shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <h4 className="text-sm font-bold text-slate-900">
                  Fare History · PNR {historyTarget.pnr} ({historyTarget.flight_number})
                </h4>
                <p className="text-xs text-slate-500">
                  {historyTarget.origin} → {historyTarget.destination} · {historyTarget.travel_date} ·
                  Original ₹{historyTarget.paid_fare.toLocaleString("en-IN")}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setHistoryTarget(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 max-h-72 overflow-y-auto">
              {historyLoading ? (
                <p className="py-6 text-center text-xs text-slate-400">Loading fare history...</p>
              ) : historyItems.length === 0 ? (
                <p className="py-6 text-center text-xs text-slate-400">
                  No fare checks recorded for this PNR yet.
                </p>
              ) : (
                <table className="min-w-full divide-y divide-slate-100 text-xs">
                  <thead className="bg-slate-50 text-left font-semibold text-slate-500">
                    <tr>
                      <th className="px-3 py-2">Check Time</th>
                      <th className="px-3 py-2">Fare Family</th>
                      <th className="px-3 py-2">Observed Fare</th>
                      <th className="px-3 py-2">Difference</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {historyItems.map((h) => (
                      <tr key={h.id}>
                        <td className="px-3 py-2 text-slate-600">
                          {formatIstDateTime(h.checked_at)}
                        </td>
                        <td className="px-3 py-2 text-slate-600">
                          {h.fare_family || (h.is_corporate ? "Corporate" : "Standard")}
                        </td>
                        <td className="px-3 py-2 font-semibold text-slate-900">
                          ₹{h.observed_fare.toLocaleString("en-IN")}
                        </td>
                        <td
                          className={`px-3 py-2 font-semibold ${
                            h.price_difference > 0 ? "text-emerald-700" : "text-slate-500"
                          }`}
                        >
                          {h.price_difference > 0
                            ? `-₹${h.price_difference.toLocaleString("en-IN")}`
                            : `₹${Math.abs(h.price_difference).toLocaleString("en-IN")}`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}
      <OtpPromptModal
        challenge={otpChallenge}
        onClose={() => {
          setOtpChallenge(null);
          setPendingRetry(null);
        }}
        onVerified={async () => {
          const retryFn = pendingRetry;
          setOtpChallenge(null);
          setPendingRetry(null);
          await refresh();
          if (retryFn) {
            await retryFn();
          }
        }}
      />
    </div>
  );
}
