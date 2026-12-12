import { ReactNode } from "react";
import { NavLink } from "react-router-dom";
import {
  Activity,
  Briefcase,
  LayoutDashboard,
  PlaneTakeoff,
  ReceiptIndianRupee,
  Users,
} from "lucide-react";

const navItems = [
  { to: "/", label: "Dashboard", icon: LayoutDashboard },
  { to: "/search", label: "Flight Meta-Search", icon: PlaneTakeoff },
  { to: "/price-watch", label: "Price Watch", icon: Activity },
  { to: "/bookings", label: "Bookings & PNRs", icon: Briefcase },
  { to: "/customers", label: "Customers", icon: Users },
  { to: "/ledger", label: "Savings & Ledger", icon: ReceiptIndianRupee },
];

export function Layout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen bg-slate-50">
      <aside className="w-64 shrink-0 border-r border-slate-200 bg-slate-900 text-slate-100">
        <div className="border-b border-slate-800 px-5 py-4">
          <p className="text-xs font-semibold tracking-wider text-teal-400 uppercase">
            Travel Agency CRM
          </p>
          <h1 className="text-lg font-bold text-white">PriceWatch &amp; Search</h1>
        </div>
        <nav className="space-y-1 p-3">
          {navItems.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              end={to === "/"}
              className={({ isActive }) =>
                `flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition ${
                  isActive
                    ? "bg-teal-600 text-white"
                    : "text-slate-300 hover:bg-slate-800 hover:text-white"
                }`
              }
            >
              <Icon className="h-4 w-4" />
              {label}
            </NavLink>
          ))}
        </nav>
      </aside>

      <div className="flex flex-1 flex-col">
        <header className="flex items-center justify-between border-b border-slate-200 bg-white px-6 py-3.5">
          <div className="text-sm text-slate-500">
            Tenant: <span className="font-semibold text-slate-800">Demo Agency</span>
          </div>
          <div className="rounded-full bg-emerald-50 px-3 py-1 text-xs font-medium text-emerald-700">
            Human-Approval Reissue Guard: Active
          </div>
        </header>
        <main className="flex-1 p-6">{children}</main>
      </div>
    </div>
  );
}
