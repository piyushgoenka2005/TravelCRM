const PRODUCT_CLASS_LABELS = {
  R: "Economy (Saver R)",
  F: "Flexi Plus (F)",
  M: "Super 6E (M)",
  J: "Super 6E (J)",
  O: "Economy (O)",
  S: "Economy (S)",
  SM: "SME Corporate (SM)",
  CP: "Corporate (CP)",
  BR: "IndiGoStretch Business (BR)",
  BC: "IndiGoStretch Business (BC)",
};

export function normalizeFlightNumber(raw) {
  const parts = String(raw || "")
    .split("/")
    .map((part) => {
      const clean = part.replace(/\s+/g, "").toUpperCase();
      if (!clean) return "";
      if (clean.includes("-")) return clean;
      if (/^\d+$/.test(clean)) return `6E-${clean}`;
      if (clean.startsWith("6E") && /^\d+$/.test(clean.slice(2))) {
        return `6E-${clean.slice(2)}`;
      }
      return clean;
    })
    .filter(Boolean);
  return parts.join(" / ");
}

export function classifyFareCabin(productClass, fareName = "") {
  const pc = String(productClass || "").trim().toUpperCase();
  const label = String(fareName || "").toUpperCase();
  if (
    pc === "BR" ||
    pc === "BC" ||
    pc === "BU" ||
    label.includes("STRETCH") ||
    label.includes("BUSINESS")
  ) {
    return "Business";
  }
  return "Economy";
}

export function formatProductClassLabel(productClass, cabin) {
  const pc = String(productClass || "").trim().toUpperCase();
  if (PRODUCT_CLASS_LABELS[pc]) return PRODUCT_CLASS_LABELS[pc];
  return pc ? `${cabin} (${pc})` : cabin;
}

function toIstDateAndMinutes(dateOrIso) {
  if (!dateOrIso) return null;
  const raw = String(dateOrIso).trim();
  let dt;
  // IndiGo search designator.departure often omits timezone offset (e.g. "2026-12-22T08:35:00");
  // Indian domestic/partner times from IndiGo are IST local times.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(raw)) {
    dt = new Date(`${raw}+05:30`);
  } else {
    dt = dateOrIso instanceof Date ? dateOrIso : new Date(raw);
  }
  if (Number.isNaN(dt.getTime())) return null;

  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(dt).map((p) => [p.type, p.value]));
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    hhmm: `${parts.hour}:${parts.minute}`,
    minutesOfDay: hour * 60 + minute,
  };
}

export function parseDetailedFlightsFromPayload(payload, { origin, destination }) {
  const trips = payload?.data?.trips;
  if (!Array.isArray(trips)) return [];

  const flights = [];
  for (const trip of trips) {
    const journeys = trip?.journeysAvailable || trip?.journeys || trip?.flights || [];
    for (const j of journeys) {
      const segs = Array.isArray(j.segments) ? j.segments : [];
      const firstSeg = segs[0] || j;
      const lastSeg = segs[segs.length - 1] || j;
      const jOrig = String(firstSeg?.designator?.origin || j.origin || origin).toUpperCase();
      const jDest = String(
        lastSeg?.designator?.destination || j.destination || destination
      ).toUpperCase();
      const flightNums = segs
        .map((s) => {
          const c = s?.identifier?.carrierCode || "6E";
          const n = s?.identifier?.identifier || "";
          return n ? `${c}-${n}` : "";
        })
        .filter(Boolean);
      const flightNumber = normalizeFlightNumber(
        flightNums.join(" / ") || String(j.flightNumber || "")
      );
      const departureRaw = String(firstSeg?.designator?.departure || j.std || "");
      const arrivalRaw = String(lastSeg?.designator?.arrival || j.sta || "");

      const rawFares = Array.isArray(j.fares) ? j.fares : j.passengerFares ? [j] : [];
      const fares = [];
      for (const f of rawFares) {
        const total = Number(
          f?.totals?.fareTotal ??
            f?.fareTotal ??
            f?.passengerFares?.[0]?.fareAmount ??
            f?.amount
        );
        if (!Number.isFinite(total) || total <= 0) continue;
        const pc = String(f?.productClass || f?.fareClass || "").trim().toUpperCase() || null;
        const fareName = String(f?.productClassDescription || f?.fareType || f?.fareClass || "");
        const cabin = classifyFareCabin(pc, fareName);
        fares.push({
          productClass: pc,
          cabin,
          fareFamily: formatProductClassLabel(pc, cabin),
          fareBasis: f?.fareBasisCode || null,
          totalFareInr: Math.round(total),
        });
      }

      if (fares.length > 0) {
        fares.sort((a, b) => a.totalFareInr - b.totalFareInr);
        flights.push({
          flightNumber,
          origin: jOrig,
          destination: jDest,
          departureRaw,
          arrivalRaw,
          departureIst: toIstDateAndMinutes(departureRaw),
          fares,
        });
      }
    }
  }
  return flights;
}

export function matchWatchFare(flights, watch) {
  const reqOrig = String(watch.origin || "").toUpperCase();
  const reqDest = String(watch.destination || "").toUpperCase();
  const reqFlightNo = normalizeFlightNumber(watch.flight_number);
  const watchIst = toIstDateAndMinutes(watch.depart_at);

  const sameRoute = flights.filter(
    (fl) => fl.origin === reqOrig && fl.destination === reqDest
  );
  if (sameRoute.length === 0) {
    throw new Error(
      `No IndiGo flights returned for ${reqOrig}→${reqDest} on ${watchIst?.dateStr || "the target date"}.`
    );
  }

  const withDiff = sameRoute.map((fl) => {
    const depDiffMin =
      watchIst && fl.departureIst
        ? Math.abs(fl.departureIst.minutesOfDay - watchIst.minutesOfDay)
        : 9999;
    return {
      ...fl,
      depDiffMin,
      sameFlightNo: Boolean(reqFlightNo && fl.flightNumber === reqFlightNo),
    };
  });

  // Step 1: Match same timing flight (prefer same flight number + within 15 mins of scheduled IST time)
  let matchedFlight =
    withDiff
      .filter((fl) => fl.sameFlightNo && fl.depDiffMin <= 15)
      .sort((a, b) => a.depDiffMin - b.depDiffMin)[0] ||
    withDiff
      .filter((fl) => fl.depDiffMin <= 15)
      .sort((a, b) => a.depDiffMin - b.depDiffMin)[0] ||
    withDiff
      .filter((fl) => fl.sameFlightNo)
      .sort((a, b) => a.depDiffMin - b.depDiffMin)[0];

  if (!matchedFlight) {
    throw new Error(
      `Could not find IndiGo flight ${reqFlightNo || `${reqOrig}→${reqDest}`} departing near ${watchIst?.hhmm || "booked time"} IST among ${sameRoute.length} search results.`
    );
  }

  // Step 2: Map fare class
  // - Corporate tickets map to Economy class (lowest Economy fare on that same-timing flight).
  // - Non-corporate tickets map to exact booked productClass first, then same cabin fallback.
  const isCorp = Boolean(watch.is_corporate || watch.corporate_code);
  const bookedPc = String(watch.product_class || "").trim().toUpperCase() || null;
  const bookedCabin = classifyFareCabin(bookedPc);

  let selectedFare = null;
  let mappingRule = "exact_class";

  if (isCorp) {
    mappingRule = "corporate_mapped_to_economy";
    const econFares = matchedFlight.fares.filter((f) => f.cabin === "Economy");
    // Prefer Retail Economy (R) if available at the lowest Economy price, else lowest Economy fare.
    const sortedEcon = [...econFares].sort((a, b) => a.totalFareInr - b.totalFareInr);
    selectedFare = sortedEcon[0] || matchedFlight.fares[0];
  } else {
    if (bookedPc) {
      selectedFare = matchedFlight.fares.find((f) => f.productClass === bookedPc) || null;
    }
    if (!selectedFare) {
      mappingRule = bookedPc ? `cabin_fallback_${bookedCabin.toLowerCase()}` : "lowest_cabin";
      const sameCabin = matchedFlight.fares.filter((f) => f.cabin === bookedCabin);
      selectedFare =
        [...sameCabin].sort((a, b) => a.totalFareInr - b.totalFareInr)[0] ||
        matchedFlight.fares[0];
    }
  }

  if (!selectedFare) {
    throw new Error(
      `No comparable fare class available on flight ${matchedFlight.flightNumber} (${matchedFlight.departureIst?.hhmm || ""} IST).`
    );
  }

  const checkedAmountMinor = Math.round(selectedFare.totalFareInr * 100);
  const bookedAmountMinor = Number(watch.booked_amount ?? 0);
  const priceDeltaMinor = bookedAmountMinor - checkedAmountMinor;

  return {
    checkedAmountMinor,
    priceDeltaMinor,
    nextStatus: priceDeltaMinor > 0 ? "price_dropped" : "active",
    fareMeta: {
      vendor_name: "IndiGo Access Portal",
      matched_flight_number: matchedFlight.flightNumber,
      matched_departure_ist: matchedFlight.departureIst?.hhmm || null,
      schedule_diff_minutes: matchedFlight.depDiffMin,
      matched_product_class: selectedFare.productClass,
      matched_cabin: selectedFare.cabin,
      fare_family: selectedFare.fareFamily,
      fare_basis: selectedFare.fareBasis,
      booked_product_class: bookedPc,
      is_corporate: isCorp,
      corporate_code: watch.corporate_code || null,
      mapping_rule: mappingRule,
      available_fares: matchedFlight.fares.map((f) => ({
        product_class: f.productClass,
        cabin: f.cabin,
        fare_family: f.fareFamily,
        total_fare_inr: f.totalFareInr,
      })),
    },
  };
}
