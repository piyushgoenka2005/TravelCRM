import { ReactNode } from "react";
import { NavLink } from "react-router-dom";
import { Activity, KeyRound, PlaneTakeoff } from "lucide-react";

const navItems = [
  { to: "/", label: "Flight Meta-Search", icon: PlaneTakeoff },
  { to: "/price-watch", label: "Auto PNR Watch", icon: Activity },
  { to: "/connectors", label: "IndiGo Connectors", icon: KeyRound },
];

export function Layout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen bg-slate-50">
      <aside className="w-60 shrink-0 border-r border-slate-200 bg-slate-900 text-slate-100">
        <div className="border-b border-slate-800 px-5 py-4">
          <p className="text-xs font-semibold tracking-wider text-teal-400 uppercase">
            IndiGo-First Stack
          </p>
          <h1 className="text-lg font-bold text-white">Meta-Search &amp; PNR Watch</h1>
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
          <div className="text-sm font-medium text-slate-700">
            Lightweight Flight Meta-Search &amp; Dual-Account PNR Monitor
          </div>
          <div className="rounded-full bg-teal-50 px-3 py-1 text-xs font-medium text-teal-700">
            IndiGo Active • Extensible to Air India / MMT
          </div>
        </header>
        <main className="flex-1 p-6">{children}</main>
      </div>
    </div>
  );
}
