import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, MapPin } from "lucide-react";
import { Airport, AIRPORTS } from "../data/airports";

interface AirportSelectProps {
  label: string;
  value: string;
  onChange: (code: string) => void;
  placeholder?: string;
}

export function AirportSelect({
  label,
  value,
  onChange,
  placeholder = "City or IATA code",
}: AirportSelectProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);

  const selectedAirport = useMemo(
    () => AIRPORTS.find((a) => a.code === value.toUpperCase()),
    [value]
  );

  useEffect(() => {
    function handleOutsideClick(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
        setQuery("");
      }
    }
    document.addEventListener("mousedown", handleOutsideClick);
    return () => document.removeEventListener("mousedown", handleOutsideClick);
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return AIRPORTS.slice(0, 80);
    const exactCode: Airport[] = [];
    const prefixCity: Airport[] = [];
    const others: Airport[] = [];
    for (const airport of AIRPORTS) {
      const code = airport.code.toLowerCase();
      const city = airport.city.toLowerCase();
      if (code === q || code.startsWith(q)) {
        exactCode.push(airport);
      } else if (city.startsWith(q)) {
        prefixCity.push(airport);
      } else if (
        city.includes(q) ||
        airport.name.toLowerCase().includes(q) ||
        airport.country.toLowerCase().includes(q)
      ) {
        others.push(airport);
      }
      if (exactCode.length + prefixCity.length + others.length >= 200) {
        // Keep filtering ultra-fast while prioritizing exact IATA & city matches
      }
    }
    return [...exactCode, ...prefixCity, ...others].slice(0, 80);
  }, [query]);

  const customCode = query.trim().toUpperCase();
  const showCustomOption =
    /^[A-Z]{3}$/.test(customCode) && !AIRPORTS.some((a) => a.code === customCode);

  function selectCode(code: string) {
    onChange(code.toUpperCase());
    setOpen(false);
    setQuery("");
  }

  return (
    <div ref={containerRef} className="relative">
      <span className="block text-xs font-semibold text-slate-600">{label}</span>
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="mt-1.5 flex w-full items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-left text-sm transition hover:border-slate-300 focus:border-[#5B4CE4] focus:outline-none"
      >
        <span className="truncate">
          {selectedAirport ? (
            <>
              <strong className="font-bold text-slate-900">{selectedAirport.code}</strong>{" "}
              <span className="text-slate-500">— {selectedAirport.city}</span>
            </>
          ) : value ? (
            <strong className="font-bold text-slate-900">{value.toUpperCase()}</strong>
          ) : (
            <span className="text-slate-400">{placeholder}</span>
          )}
        </span>
        <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
      </button>

      {open && (
        <div className="absolute z-40 mt-1.5 w-80 rounded-2xl border border-slate-200 bg-white p-2 shadow-xl">
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setOpen(false);
                setQuery("");
              } else if (e.key === "Enter") {
                e.preventDefault();
                if (filtered.length > 0) {
                  selectCode(filtered[0].code);
                } else if (showCustomOption) {
                  selectCode(customCode);
                }
              }
            }}
            placeholder={`Search ${AIRPORTS.length.toLocaleString("en-IN")} airports (city, country, IATA)`}
            className="mb-1.5 w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-800 focus:border-[#5B4CE4] focus:bg-white focus:outline-none"
          />

          <div className="max-h-64 overflow-y-auto">
            {showCustomOption && (
              <button
                type="button"
                onClick={() => selectCode(customCode)}
                className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs hover:bg-indigo-50"
              >
                <span className="rounded-md bg-[#5B4CE4] px-1.5 py-0.5 font-bold text-white">
                  {customCode}
                </span>
                <span className="text-slate-700">Use custom IATA code</span>
              </button>
            )}

            {filtered.length === 0 && !showCustomOption ? (
              <p className="px-3 py-4 text-center text-xs text-slate-400">
                No matching airports. Enter any 3-letter IATA code.
              </p>
            ) : (
              filtered.map((airport) => (
                <button
                  key={airport.code}
                  type="button"
                  onClick={() => selectCode(airport.code)}
                  className={`flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition hover:bg-indigo-50/70 ${
                    airport.code === value ? "bg-indigo-50" : ""
                  }`}
                >
                  <span className="mt-0.5 flex h-6 w-10 shrink-0 items-center justify-center rounded-md bg-slate-100 text-[11px] font-bold text-slate-800">
                    {airport.code}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-semibold text-slate-900">
                      {airport.city}, {airport.country}
                    </div>
                    <div className="flex items-center gap-1 truncate text-[11px] text-slate-400">
                      <MapPin className="h-2.5 w-2.5 shrink-0" />
                      {airport.name}
                    </div>
                  </div>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
