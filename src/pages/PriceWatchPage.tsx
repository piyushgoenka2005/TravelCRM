import { ChangeEvent, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  Activity,
  AlertTriangle,
  Check,
  Clock,
  Copy,
  FileUp,
  KeyRound,
  Plane,
  RefreshCw,
  Search,
  ShieldCheck,
  TrendingDown,
  X,
} from "lucide-react";
import {
  AlertItem,
  cancelJobRun,
  ConnectorPublic,
  deleteSaaSPriceWatch,
  formatMinorCurrency,
  getIndiGoGuardStatus,
  getJobStatus,
  IndiGoGuardSnapshot,
  JobRunItem,
  listAlerts,
  listConnectors,
  listJobRuns,
  listPriceWatchSnapshots,
  listSaaSPriceWatches,
  OtpChallenge,
  OtpRequiredError,
  PriceWatchKpis,
  PriceWatchSnapshotItem,
  recheckSaaSPriceWatch,
  reviewSaaSPriceWatch,
  runPriceWatchSchedulerTick,
  SaaSPriceWatchItem,
  describePnrReportSync,
  importTransactionReport,
  getReportInboxStatus,
  ReportInboxStatus,
  startAsyncPriceCheck,
  syncSaaSPriceWatchBooking,
  TenantConfig,
  updateSaaSPriceWatchStatus,
} from "../lib/api";
import { OtpPromptModal } from "../components/OtpPromptModal";
import { PriceWatchCard } from "../components/PriceWatchCard";
import { PriceWatchUnpaidBanner } from "../components/PriceWatchUnpaidBanner";

type WatchTab = "all" | "price_dropped" | "failing" | "paused";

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

function parseTabParam(raw: string | null): WatchTab {
  if (raw === "price_dropped" || raw === "failing" || raw === "paused") return raw;
  return "all";
}

export function PriceWatchPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const initialTab = parseTabParam(searchParams.get("status"));

  const [watches, setWatches] = useState<SaaSPriceWatchItem[]>([]);
  const [kpis, setKpis] = useState<PriceWatchKpis>({
    total_count: 0,
    active_count: 0,
    price_dropped_count: 0,
    failing_count: 0,
    paused_count: 0,
    total_potential_savings_minor: 0,
  });
  const [tenant, setTenant] = useState<TenantConfig | null>(null);
  const [guardSnap, setGuardSnap] = useState<IndiGoGuardSnapshot | null>(null);
  const [alerts, setAlerts] = useState<AlertItem[]>([]);
  const [connectors, setConnectors] = useState<ConnectorPublic[]>([]);
  const [jobs, setJobs] = useState<JobRunItem[]>([]);

  const [query, setQuery] = useState("");
  const [activeTab, setActiveTab] = useState<WatchTab>(initialTab);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [copiedPnr, setCopiedPnr] = useState<string | null>(null);

  const [snapshotTarget, setSnapshotTarget] = useState<SaaSPriceWatchItem | null>(null);
  const [snapshotItems, setSnapshotItems] = useState<PriceWatchSnapshotItem[]>([]);
  const [snapshotLoading, setSnapshotLoading] = useState(false);

  const [busy, setBusy] = useState(false);
  const [concurrency, setConcurrency] = useState<1 | 3 | 4>(3);
  const [cardBusyId, setCardBusyId] = useState<string | null>(null);
  const [activeJob, setActiveJob] = useState<JobRunItem | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [inbox, setInbox] = useState<ReportInboxStatus | null>(null);
  const lastInboxImport = useRef<string | null | undefined>(undefined);
  const reportInputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [otpChallenge, setOtpChallenge] = useState<OtpChallenge | null>(null);
  const [pendingRetry, setPendingRetry] = useState<(() => Promise<void>) | null>(null);

  useEffect(() => {
    setActiveTab(parseTabParam(searchParams.get("status")));
  }, [searchParams]);

  function selectTab(nextTab: WatchTab) {
    setActiveTab(nextTab);
    setVisibleCount(PAGE_SIZE);
    const nextParams = new URLSearchParams(searchParams);
    if (nextTab === "all") {
      nextParams.delete("status");
    } else {
      nextParams.set("status", nextTab);
    }
    setSearchParams(nextParams, { replace: true });
  }

  async function refresh() {
    try {
      const [pwResp, a, c, j, guard] = await Promise.all([
        listSaaSPriceWatches(),
        listAlerts(),
        listConnectors(),
        listJobRuns(),
        getIndiGoGuardStatus(),
      ]);
      setWatches(pwResp.items);
      setKpis(pwResp.kpis);
      setTenant(pwResp.tenant);
      setAlerts(a);
      setConnectors(c.filter((item) => item.account_role === "search_pricing"));
      setJobs(j);
      setGuardSnap(guard);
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

  // Reports downloaded in normal Chrome are imported by the desktop app; reload when one lands.
  useEffect(() => {
    let cancelled = false;
    async function pollInbox() {
      try {
        const status = await getReportInboxStatus();
        if (cancelled) return;
        setInbox(status);
        const stamp = status?.last_import?.imported_at ?? null;
        if (lastInboxImport.current !== undefined && stamp !== lastInboxImport.current) {
          await refresh();
        }
        lastInboxImport.current = stamp;
      } catch {
        // Older API without the inbox endpoint: keep the page working.
      }
    }
    void pollInbox();
    const timer = window.setInterval(pollInbox, 30000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!activeJob || activeJob.status !== "running") return;
    let cancelled = false;

    const timer = window.setInterval(async () => {
      try {
        const [job, pwResp, a] = await Promise.all([
          getJobStatus(activeJob.id),
          listSaaSPriceWatches(),
          listAlerts(),
        ]);
        if (cancelled) return;
        setWatches(pwResp.items);
        setKpis(pwResp.kpis);
        setTenant(pwResp.tenant);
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
    }, 1500);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeJob?.id, activeJob?.status]);

  const portalSearchConnected = connectors.some(
    (c) => c.account_role === "search_pricing" && (c.status === "connected" || c.imap_auto_otp)
  );
  const hasAnyFareSource = portalSearchConnected;
  const latestJob = jobs[0];

  async function handleImportReport(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (files.length === 0) return;
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      let lastRes = null;
      for (const file of files) {
        lastRes = await importTransactionReport(await file.text(), file.name);
      }
      if (lastRes) {
        const label =
          files.length === 1
            ? `Imported ${files[0].name}`
            : `Imported ${files.length} monthly reports`;
        setStatusMessage(describePnrReportSync(lastRes, label));
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Transaction Report import failed");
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
        concurrency,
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

  async function handleSchedulerTick() {
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await runPriceWatchSchedulerTick(false);
      setStatusMessage(
        `Deduplicated tick: ${res.due_watches} watch(es) collapsed into ${res.deduplicated_lookups} route/date lookup(s) (${res.succeeded} ok, ${res.failed} failed${
          res.deferred_by_breaker > 0 ? `, ${res.deferred_by_breaker} deferred by cooldown` : ""
        }).`
      );
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Scheduler tick failed");
    } finally {
      setBusy(false);
    }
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

  async function handleRecheckCard(watchId: string) {
    setCardBusyId(watchId);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await recheckSaaSPriceWatch(watchId);
      if (res.error) {
        setError(res.error);
      } else {
        setStatusMessage(`Updated live fare for PNR ${res.watch.pnr}.`);
      }
      await refresh();
    } catch (err) {
      if (err instanceof OtpRequiredError) {
        setOtpChallenge(err.challenge);
        setPendingRetry(() => () => handleRecheckCard(watchId));
        return;
      }
      setError(err instanceof Error ? err.message : "Re-check failed");
    } finally {
      setCardBusyId(null);
    }
  }

  async function handleSyncBookingCard(watchId: string) {
    setCardBusyId(watchId);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await syncSaaSPriceWatchBooking(watchId);
      if (res.error) {
        setError(res.error);
      } else if (res.cancelled) {
        setStatusMessage(`PNR ${res.watch.pnr} is marked Cancelled on IndiGo Access.`);
      } else {
        setStatusMessage(
          `Synced live itinerary for PNR ${res.watch.pnr} (${res.watch.flight_number}, ${res.watch.depart_at.slice(0, 10)}).`
        );
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Booking sync failed");
    } finally {
      setCardBusyId(null);
    }
  }

  async function handleTogglePause(watch: SaaSPriceWatchItem) {
    setCardBusyId(watch.id);
    setError(null);
    try {
      await updateSaaSPriceWatchStatus(watch.id, watch.status === "paused" ? "active" : "paused");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Status update failed");
    } finally {
      setCardBusyId(null);
    }
  }

  async function handleResolveFailure(watch: SaaSPriceWatchItem) {
    if (watch.failure_code === "OTP_REQUIRED" || watch.failure_code === "CREDENTIALS_EXPIRED") {
      navigate("/connectors");
      return;
    }
    setCardBusyId(watch.id);
    setError(null);
    try {
      await updateSaaSPriceWatchStatus(watch.id, "resolve");
      setStatusMessage(`Reset failure status on ${watch.pnr} and re-queued for next check.`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to resolve status");
    } finally {
      setCardBusyId(null);
    }
  }

  async function handleReview(
    watch: SaaSPriceWatchItem,
    verdict: "confirmed" | "wrong_alert" | "clear"
  ) {
    let note: string | undefined;
    if (verdict === "wrong_alert") {
      note = window.prompt(`What did IndiGo show for ${watch.pnr}? (optional)`) ?? undefined;
    }
    setCardBusyId(watch.id);
    setError(null);
    try {
      await reviewSaaSPriceWatch(watch.id, verdict, note);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Saving review failed");
    } finally {
      setCardBusyId(null);
    }
  }

  async function handleDeleteWatch(watchId: string) {
    setCardBusyId(watchId);
    setError(null);
    try {
      await deleteSaaSPriceWatch(watchId);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Delete failed");
    } finally {
      setCardBusyId(null);
    }
  }

  async function handleOpenSnapshots(watch: SaaSPriceWatchItem) {
    setSnapshotTarget(watch);
    setSnapshotItems([]);
    setSnapshotLoading(true);
    try {
      setSnapshotItems(await listPriceWatchSnapshots(watch.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load fare snapshots");
    } finally {
      setSnapshotLoading(false);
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
      if (activeTab !== "all" && w.status !== activeTab) return false;
      if (!q) return true;
      return (
        w.pnr.toUpperCase().includes(q) ||
        w.booking_ref.toUpperCase().includes(q) ||
        w.passenger_last_name.toUpperCase().includes(q) ||
        w.flight_number.toUpperCase().includes(q) ||
        w.origin.toUpperCase().includes(q) ||
        w.destination.toUpperCase().includes(q) ||
        (w.corporate_code ?? "").toUpperCase().includes(q)
      );
    });
  }, [watches, query, activeTab]);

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
            {kpis.price_dropped_count > 0 && (
              <span className="ml-0.5 rounded-full bg-amber-400 px-1.5 py-0.2 text-[10px] font-bold text-slate-900">
                {kpis.price_dropped_count}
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
          <input
            ref={reportInputRef}
            type="file"
            accept=".csv,text/csv"
            multiple
            className="hidden"
            onChange={handleImportReport}
          />
          <button
            type="button"
            disabled={busy || activeJob?.status === "running"}
            onClick={() => reportInputRef.current?.click()}
            title="Upload a Transaction Report CSV from Agent Portal -> My Report"
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
          >
            <FileUp className="h-3.5 w-3.5 text-[#5B4CE4]" />
            Import Transaction Report
          </button>
          <button
            type="button"
            disabled={busy || activeJob?.status === "running"}
            onClick={handleSchedulerTick}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
          >
            <Clock className="h-3.5 w-3.5 text-[#5B4CE4]" />
            Run Deduplicated Tick
          </button>
          <div className="inline-flex items-center rounded-xl border border-slate-200 bg-white p-0.5 text-[11px] font-semibold">
            {([1, 3, 4] as const).map((level) => (
              <button
                key={level}
                type="button"
                disabled={busy || activeJob?.status === "running"}
                onClick={() => setConcurrency(level)}
                title={
                  level === 1
                    ? "Serial mode (1 check at a time, lowest block risk)"
                    : `Check ${level} route+dates simultaneously`
                }
                className={`rounded-lg px-2 py-1 transition ${
                  concurrency === level
                    ? "bg-[#5B4CE4] text-white"
                    : "text-slate-600 hover:bg-slate-50"
                }`}
              >
                {level}x
              </button>
            ))}
          </div>
          <button
            type="button"
            disabled={busy || activeJob?.status === "running"}
            onClick={() => startAsyncRun(null)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${busy || activeJob?.status === "running" ? "animate-spin" : ""}`}
            />
            {activeJob?.status === "running" ? "Checking Fares..." : `Run Price Check (${concurrency}x)`}
          </button>
        </div>
      </div>

      {/* Conditional Agency Plan / Supplier Attention Banner */}
      <PriceWatchUnpaidBanner
        tenant={tenant}
        hasFareSource={hasAnyFareSource}
        guardSnap={guardSnap}
      />

      {/* Summary KPIs */}
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="rounded-2xl border border-slate-200/90 bg-white p-4">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>Active Watches</span>
            <ShieldCheck className="h-4 w-4 text-[#5B4CE4]" />
          </div>
          <div className="mt-1.5 text-2xl font-bold text-slate-900">{kpis.active_count}</div>
          <div className="mt-0.5 text-[11px] text-slate-400">
            {kpis.total_count} total · {kpis.paused_count} paused
          </div>
        </div>

        <div className="rounded-2xl border border-emerald-200/90 bg-emerald-50/40 p-4">
          <div className="flex items-center justify-between text-xs font-semibold text-emerald-700">
            <span>Total Potential Savings</span>
            <TrendingDown className="h-4 w-4 text-emerald-600" />
          </div>
          <div className="mt-1.5 text-2xl font-bold text-emerald-700">
            {formatMinorCurrency(kpis.total_potential_savings_minor, "INR")}
          </div>
          <div className="mt-0.5 text-[11px] text-emerald-600/80">
            {kpis.price_dropped_count} booking{kpis.price_dropped_count === 1 ? "" : "s"} dropped
          </div>
        </div>

        <div className="rounded-2xl border border-red-200/90 bg-red-50/30 p-4">
          <div className="flex items-center justify-between text-xs font-semibold text-red-700">
            <span>Failing</span>
            <AlertTriangle className="h-4 w-4 text-red-600" />
          </div>
          <div className="mt-1.5 text-2xl font-bold text-red-700">{kpis.failing_count}</div>
          <div className="mt-0.5 text-[11px] text-red-600/80">
            {kpis.failing_count > 0
              ? "Requires credential / OTP or PNR attention"
              : "All suppliers healthy"}
          </div>
        </div>
      </div>

      {/* Live Job Progress */}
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

      {inbox && (
        <div className="rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs text-slate-700">
          <span className="font-semibold">Bookings:</span> upload your IndiGo Transaction Report CSV
          or configure an automated import folder.{" "}
          {inbox.enabled ? (
            <>
              It is imported automatically from <span className="font-mono">{inbox.folder}</span>.{" "}
            </>
          ) : (
            <>Then use Import Transaction Report. </>
          )}
          {inbox.last_import ? (
            inbox.last_import.error ? (
              <span className="text-red-700">
                Last file {inbox.last_import.file} failed: {inbox.last_import.error}
              </span>
            ) : (
              <span className="text-slate-500">
                Last import: {inbox.last_import.file},{" "}
                {new Date(inbox.last_import.imported_at).toLocaleString("en-IN", {
                  timeZone: "Asia/Kolkata",
                  day: "2-digit",
                  month: "short",
                  hour: "2-digit",
                  minute: "2-digit",
                })}{" "}
                IST &middot; {inbox.last_import.active_pnrs ?? 0} active PNRs,{" "}
                {inbox.last_import.legs_to_watch ?? inbox.last_import.fetched ?? 0} journeys watched
              </span>
            )
          ) : (
            <span className="text-amber-700">No report imported yet.</span>
          )}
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
      {alerts.length > 0 && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-base font-bold text-slate-900">
              Recent Price Drop Alerts ({alerts.length})
            </h3>
            <span className="text-xs text-slate-400">
              Comparable fare drops vs. booked fare
            </span>
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            {alerts.slice(0, 6).map((a) => (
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

                <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                  <span className="rounded-md bg-indigo-50 px-2 py-0.5 font-medium text-[#5B4CE4] line-through">
                    Booked ₹{a.old_fare.toLocaleString("en-IN")}
                  </span>
                  <span className="text-slate-400">→</span>
                  <span className="rounded-md bg-emerald-50 px-2 py-0.5 font-bold text-emerald-700">
                    Current ₹{a.new_fare.toLocaleString("en-IN")}
                  </span>
                  <span className="ml-auto text-[11px] text-slate-400">
                    {formatIstDateTime(a.checked_at || a.sent_at)}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Filter Tabs + PriceWatchCard Grid */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ["all", `All (${kpis.total_count})`],
                ["price_dropped", `Price Dropped (${kpis.price_dropped_count})`],
                ["failing", `Failing (${kpis.failing_count})`],
                ["paused", `Paused (${kpis.paused_count})`],
              ] as const
            ).map(([tabKey, label]) => (
              <button
                key={tabKey}
                type="button"
                onClick={() => selectTab(tabKey)}
                className={`rounded-xl px-3 py-1.5 text-xs font-semibold transition ${
                  activeTab === tabKey
                    ? "bg-[#5B4CE4] text-white shadow-xs"
                    : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setVisibleCount(PAGE_SIZE);
              }}
              placeholder="Search PNR, booking ref, route..."
              className="w-64 rounded-xl border border-slate-200 bg-white py-1.5 pr-3 pl-8 text-xs focus:border-[#5B4CE4] focus:outline-none"
            />
          </div>
        </div>

        {visibleWatches.length === 0 ? (
          <div className="rounded-2xl border border-slate-200/90 bg-slate-50/50 p-8 text-center text-sm text-slate-500">
            {watches.length === 0
              ? 'No monitored bookings yet. Upload a Transaction Report CSV to start watching PNRs.'
              : "No Price Watch cards match your current tab or search query."}
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {visibleWatches.map((w) => {
              const isCardChecking = Boolean(
                activeJob?.status === "running" && activeJob.current_watch_ids?.includes(w.id)
              );
              return (
                <PriceWatchCard
                  key={w.id}
                  watch={w}
                  busy={cardBusyId === w.id}
                  checking={isCardChecking}
                  onRecheck={handleRecheckCard}
                  onSyncBooking={handleSyncBookingCard}
                  onTogglePause={handleTogglePause}
                  onResolveFailure={handleResolveFailure}
                  onViewSnapshots={handleOpenSnapshots}
                  onReview={handleReview}
                  onDelete={handleDeleteWatch}
                />
              );
            })}
          </div>
        )}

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

      {/* Snapshots Audit Modal */}
      {snapshotTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 p-4">
          <div className="w-full max-w-2xl rounded-2xl bg-white p-5 shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <h4 className="text-sm font-bold text-slate-900">
                  Price Snapshots · {snapshotTarget.pnr} ({snapshotTarget.booking_ref})
                </h4>
                <p className="text-xs text-slate-500">
                  {snapshotTarget.origin} → {snapshotTarget.destination} · Booked{" "}
                  {formatMinorCurrency(snapshotTarget.booked_amount, snapshotTarget.currency)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSnapshotTarget(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 max-h-80 overflow-y-auto">
              {snapshotLoading ? (
                <p className="py-6 text-center text-xs text-slate-400">Loading snapshots...</p>
              ) : snapshotItems.length === 0 ? (
                <p className="py-6 text-center text-xs text-slate-400">
                  No snapshots captured yet. Click Re-check Now to record a live price snapshot.
                </p>
              ) : (
                <table className="min-w-full divide-y divide-slate-100 text-xs">
                  <thead className="bg-slate-50 text-left font-semibold text-slate-500">
                    <tr>
                      <th className="px-3 py-2">Checked At</th>
                      <th className="px-3 py-2">Amount</th>
                      <th className="px-3 py-2">Delta vs Booked</th>
                      <th className="px-3 py-2">Fare Metadata</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {snapshotItems.map((snap) => {
                      const delta = snapshotTarget.booked_amount - snap.checked_amount;
                      const meta = snap.raw_fare_meta ?? {};
                      return (
                        <tr key={snap.id}>
                          <td className="px-3 py-2 text-slate-600">
                            {formatIstDateTime(snap.checked_at)}
                          </td>
                          <td className="px-3 py-2 font-semibold text-slate-900">
                            {formatMinorCurrency(snap.checked_amount, snap.currency)}
                          </td>
                          <td
                            className={`px-3 py-2 font-semibold ${
                              delta > 0 ? "text-emerald-700" : "text-slate-500"
                            }`}
                          >
                            {delta > 0
                              ? `-${formatMinorCurrency(delta, snap.currency)}`
                              : `+${formatMinorCurrency(Math.abs(delta), snap.currency)}`}
                          </td>
                          <td className="px-3 py-2 text-slate-500">
                            {String(meta.fare_family ?? "Standard")}
                            {meta.vendor_name ? ` · ${String(meta.vendor_name)}` : ""}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}

      <OtpPromptModal
        challenge={otpChallenge}
        timeoutSeconds={guardSnap?.otp_timeout_seconds ?? 180}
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
