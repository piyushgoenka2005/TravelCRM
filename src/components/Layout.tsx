import { ReactNode, useEffect, useState } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import {
  Activity,
  Bell,
  Check,
  Home,
  KeyRound,
  Plane,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { AlertItem, listAlerts } from "../lib/api";

const topTabs = [
  { to: "/", label: "Home", icon: Home },
  { to: "/search", label: "Search", icon: Search },
  { to: "/bookings/price-watch", label: "Price watch", icon: Activity },
  { to: "/connectors", label: "Suppliers", icon: KeyRound },
];

function getPageTabTitle(pathname: string): string {
  if (pathname.startsWith("/search")) return "Flight Search";
  if (pathname.startsWith("/bookings/pnr/")) {
    return "PNR Itinerary";
  }
  if (pathname.startsWith("/bookings/price-watch") || pathname.startsWith("/price-watch")) {
    return "Price watch";
  }
  if (pathname.startsWith("/connectors")) return "Suppliers";
  return "Home";
}

export function Layout({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [alerts, setAlerts] = useState<AlertItem[]>([]);
  const [readIds, setReadIds] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem("pw_read_alerts");
      return saved ? (JSON.parse(saved) as string[]) : [];
    } catch {
      return [];
    }
  });
  const [filterTab, setFilterTab] = useState<"all" | "unread">("all");

  async function refreshAlerts() {
    try {
      setAlerts(await listAlerts());
    } catch {
      // Keep UI responsive if API is starting up
    }
  }

  useEffect(() => {
    void refreshAlerts();
  }, [location.pathname]);

  function markAllRead() {
    const allIds = alerts.map((a) => a.id);
    setReadIds(allIds);
    localStorage.setItem("pw_read_alerts", JSON.stringify(allIds));
  }

  const unreadCount = alerts.filter((a) => !readIds.includes(a.id)).length;
  const visibleAlerts =
    filterTab === "unread" ? alerts.filter((a) => !readIds.includes(a.id)) : alerts;

  return (
    <div className="flex min-h-screen flex-col text-slate-900">
      {/* Top Horizontal Pill Navigation */}
      <header className="mx-auto flex w-full max-w-[1380px] flex-wrap items-center justify-between gap-3 px-4 pt-3.5 pb-2.5 sm:px-6">
        <div className="flex flex-wrap items-center gap-2.5">
          {/* Brand Logo */}
          <NavLink
            to="/"
            className="mr-1 flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-[#5B4CE4] to-emerald-500 text-white shadow-xs"
            title="Flight Meta-Search & Price Watch"
          >
            <Plane className="h-4 w-4" />
          </NavLink>

          {/* Navigation Pills */}
          <nav className="flex flex-wrap items-center gap-1.5">
            {topTabs.map(({ to, label, icon: Icon }) => (
              <NavLink
                key={to}
                to={to}
                end={to === "/"}
                className={({ isActive }) =>
                  `flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-sm font-medium transition ${
                    isActive
                      ? "bg-[#5B4CE4] text-white shadow-xs"
                      : "border border-slate-200/80 bg-white text-slate-700 hover:bg-slate-50"
                  }`
                }
              >
                <Icon className="h-3.5 w-3.5" />
                {label}
              </NavLink>
            ))}
          </nav>
        </div>

        {/* Right Utility Bar */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => navigate("/search")}
            className="flex h-9 w-9 items-center justify-center rounded-full border border-slate-200/80 bg-white text-slate-600 hover:bg-slate-50"
            title="Quick Flight Search"
          >
            <Search className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={() => {
              void refreshAlerts();
              setDrawerOpen(true);
            }}
            className="relative flex h-9 w-9 items-center justify-center rounded-full border border-slate-200/80 bg-white text-slate-600 hover:bg-slate-50"
            title="Price Watch Notifications"
          >
            <Bell className="h-4 w-4" />
            {unreadCount > 0 && (
              <span className="absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-[#5B4CE4] px-1 text-[10px] font-bold text-white">
                {unreadCount}
              </span>
            )}
          </button>

          <div className="rounded-full border border-slate-200/80 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700">
            INR ₹
          </div>

          <div className="hidden items-center gap-2 rounded-full border border-slate-200/80 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 sm:flex">
            <span className="h-2 w-2 rounded-full bg-emerald-500" />
            IndiGo
          </div>
        </div>
      </header>

      {/* Main White Workspace Card */}
      <div className="mx-auto flex w-full max-w-[1380px] flex-1 flex-col px-4 pb-3 sm:px-6">
        <div className="flex flex-1 flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-sm">
          {/* Inner Browser-Style Tab Strip */}
          <div className="flex items-center justify-between border-b border-slate-200/80 bg-slate-50/70 px-4 pt-2.5">
            <div className="flex items-center gap-2">
              <div className="flex items-center gap-2 rounded-t-xl border border-b-0 border-slate-200/90 bg-white px-4 py-2 text-xs font-semibold text-slate-800">
                <span className="h-2 w-2 rounded-full bg-[#5B4CE4]" />
                {getPageTabTitle(location.pathname)}
              </div>
            </div>
            <div className="flex items-center gap-2 pb-2">
              <button
                type="button"
                onClick={() => void refreshAlerts()}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-200/60"
                title="Refresh"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {/* Active Screen Content */}
          <main className="flex-1 p-5 sm:p-7">{children}</main>
        </div>
      </div>

      {/* Minimal Footer Strip */}
      <footer className="mx-auto flex w-full max-w-[1380px] flex-wrap items-center justify-between gap-2 px-6 pb-3 text-xs text-slate-500">
        <div className="flex items-center gap-2">
          <span className="font-bold text-slate-800">TravelWatch</span>
          <span className="rounded-full bg-white px-2.5 py-0.5 text-[11px] text-slate-500 border border-slate-200">
            Flight Meta-Search &amp; Auto PNR Price Watch
          </span>
        </div>
        <div className="flex items-center gap-4">
          <span className="flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-emerald-500" />
            IndiGo Airline Portal
          </span>
          <span>{alerts.length} Price Watch Alerts</span>
        </div>
      </footer>

      {/* Slide-Over Notifications Drawer (Screenshot 2 Style) */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/20 backdrop-blur-[1px]">
          <div className="flex h-full w-full max-w-md flex-col bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <div className="flex items-center gap-2.5">
                <span className="flex h-8 w-8 items-center justify-center rounded-full bg-indigo-50 text-[#5B4CE4]">
                  <Bell className="h-4 w-4" />
                </span>
                <h2 className="text-base font-bold text-slate-900">Notifications</h2>
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={markAllRead}
                  className="text-xs font-medium text-slate-500 hover:text-slate-800"
                >
                  Mark all read
                </button>
                <button
                  type="button"
                  onClick={() => setDrawerOpen(false)}
                  className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="flex gap-2 border-b border-slate-100 px-5 py-3">
              <button
                type="button"
                onClick={() => setFilterTab("all")}
                className={`rounded-full px-3 py-1 text-xs font-semibold ${
                  filterTab === "all"
                    ? "bg-slate-900 text-white"
                    : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
              >
                Price watch ({alerts.length})
              </button>
              <button
                type="button"
                onClick={() => setFilterTab("unread")}
                className={`rounded-full px-3 py-1 text-xs font-semibold ${
                  filterTab === "unread"
                    ? "bg-slate-900 text-white"
                    : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
              >
                Unread ({unreadCount})
              </button>
            </div>

            <div className="flex-1 space-y-3 overflow-y-auto p-4">
              {visibleAlerts.length === 0 ? (
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-6 text-center text-sm text-slate-500">
                  No Price Watch alerts right now. Run a PNR check to detect fare drops.
                </div>
              ) : (
                visibleAlerts.map((alert) => (
                  <div
                    key={alert.id}
                    className="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs"
                  >
                    <div className="flex items-start gap-3">
                      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-50 text-[#5B4CE4]">
                        <Plane className="h-5 w-5" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded-md bg-emerald-600 px-2 py-0.5 text-xs font-bold text-white">
                            Drop ₹{(alert.price_difference ?? alert.net_savings).toLocaleString("en-IN")}
                          </span>
                          <span className="text-xs font-bold text-slate-900">
                            IndiGo {alert.flight_number} · {alert.route.replace("-", " → ")}
                          </span>
                        </div>

                        <div className="mt-1.5 flex flex-wrap gap-2 text-[11px] text-slate-500">
                          {alert.passenger_last_name && (
                            <span>Pax: {alert.passenger_last_name}</span>
                          )}
                          {alert.travel_date && <span>· {alert.travel_date}</span>}
                        </div>

                        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                          <span className="rounded-md bg-indigo-50 px-2 py-0.5 font-medium text-[#5B4CE4] line-through">
                            Original ₹{alert.old_fare.toLocaleString("en-IN")}
                          </span>
                          <span className="text-slate-400">→</span>
                          <span className="rounded-md bg-emerald-50 px-2 py-0.5 font-bold text-emerald-700">
                            Current ₹{alert.new_fare.toLocaleString("en-IN")}
                          </span>
                        </div>

                        <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
                          <span className="inline-flex items-center gap-1 font-medium text-emerald-700">
                            <Check className="h-3 w-3" /> PNR {alert.pnr}
                          </span>
                          <span>·</span>
                          <span>
                            {new Date(alert.checked_at || alert.sent_at).toLocaleString("en-IN", {
                              timeZone: "Asia/Kolkata",
                              day: "2-digit",
                              month: "short",
                              hour: "2-digit",
                              minute: "2-digit",
                            })}{" "}
                            IST
                          </span>
                        </div>

                        <button
                          type="button"
                          onClick={() => {
                            setDrawerOpen(false);
                            navigate("/price-watch");
                          }}
                          className="mt-3 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                        >
                          View PNR watch
                        </button>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
