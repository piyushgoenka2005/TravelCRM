/**
 * IndiGo Transaction Report fare normalization & extras deduction engine.
 *
 * Verified identity across IndiGo Navitaire CSV exports:
 *   Total == BaseFare + Sum(all 58 fee/tax/SSR columns AE..XXPN) + OtherFeeTotal + OtherSSRTotal
 *
 * Goal: Compute the pure, comparable air ticket fare (base + mandatory taxes +
 * carrier/airport fuel surcharges) matching the price rendered on IndiGo's live search
 * portal, omitting seats, meals, baggage, priority services, penalties, and infant add-ons.
 */

export const PRODUCT_CLASS_CATALOG = {
  F: { label: "Corporate Plus (F)", cabin: "Economy", corporate: true },
  M: { label: "Corporate Fare (M)", cabin: "Economy", corporate: true },
  SM: { label: "SME Corporate (SM)", cabin: "Economy", corporate: true },
  CP: { label: "Corporate (CP)", cabin: "Economy", corporate: true },
  E1: { label: "Apple Corporate (E1)", cabin: "Economy", corporate: true },
  R: { label: "Economy (Saver R)", cabin: "Economy", corporate: false },
  N: { label: "Economy (Saver N)", cabin: "Economy", corporate: false },
  T: { label: "Economy (Promo T)", cabin: "Economy", corporate: false },
  A: { label: "Economy (Family / Saver A)", cabin: "Economy", corporate: false },
  S: { label: "Economy (Sale S)", cabin: "Economy", corporate: false },
  B: { label: "Economy (Zero Bag B)", cabin: "Economy", corporate: false },
  C: { label: "Coupon Fare (C)", cabin: "Economy", corporate: false },
  E: { label: "Smart Fare (E)", cabin: "Economy", corporate: false },
  G2: { label: "Group Saver (G2)", cabin: "Economy", corporate: false },
  J: { label: "Flexi Plus Fare (J)", cabin: "Economy", corporate: false },
  O: { label: "IndiGo UpFront (O)", cabin: "Economy", corporate: false },
  BR: { label: "IndiGoStretch Business (BR)", cabin: "Business", corporate: false },
  BF: { label: "Stretch Corporate (BF)", cabin: "Business", corporate: true },
  BC: { label: "Stretch Plus Business (BC)", cabin: "Business", corporate: false },
  BU: { label: "IndiGoStretch Business (BU)", cabin: "Business", corporate: false },
};

/**
 * Every CSV code column whose non-zero amount represents an optional add-on,
 * meal/combo, baggage extra, servicing penalty, or non-adult passenger fee that must
 * be deducted when computing the comparable adult air ticket fare.
 */
export const DEDUCTIBLE_CODE_META = {
  // Seats & priority services
  SEAT: { fullForm: "Paid Seat Selection", category: "seat" },
  FFWD: { fullForm: "Fast Forward (Priority Check-in & Boarding)", category: "priority" },
  NXT: { fullForm: "6E Xtra / Next-Gen Add-on Bundle", category: "addon" },

  // Excess baggage & handling
  XBPB: { fullForm: "Pre-paid Excess Baggage", category: "baggage" },
  ABHF: { fullForm: "Additional Baggage Handling Fee", category: "baggage" },
  OVG: { fullForm: "Airport Excess Baggage / Overage", category: "baggage" },

  // Pre-booked meals, sandwiches, snacks & beverages
  AGSW: { fullForm: "IndiabyIndiGo Regional Veg Meal + Beverage", category: "meal" },
  CJSW: { fullForm: "Chicken Junglee Sandwich Combo", category: "meal" },
  CPML: { fullForm: "Corporate Meal + Beverage", category: "meal" },
  FRCK: { fullForm: "Fruit Cake Slice + Beverage", category: "meal" },
  JNML: { fullForm: "Jain Special Meal + Beverage", category: "meal" },
  LCML: { fullForm: "Low-Calorie Veg Meal + Beverage", category: "meal" },
  NUSW: { fullForm: "Special Sandwich Combo + Beverage", category: "meal" },
  PTSW: { fullForm: "Paneer Tikka Sandwich Combo", category: "meal" },
  UPMA: { fullForm: "Rava Upma Combo + Beverage", category: "meal" },
  VBIR: { fullForm: "Veg Biryani Combo + Beverage", category: "meal" },
  VCSW: { fullForm: "6E Eats Veg Choice Sandwich Combo", category: "meal" },
  VGAN: { fullForm: "Vegan Special Meal + Beverage", category: "meal" },

  // Catch-all SSR aggregate (burgers, meals, seats, excess baggage not split above)
  OtherSSRTotal: { fullForm: "Other Special Service Requests (Meals / SSRs)", category: "ssr" },

  // Servicing, modification, cancellation & administrative fees
  CHG: { fullForm: "Change / Reissue Fee", category: "modification" },
  CCF: { fullForm: "Call Center / Change Fee", category: "modification" },
  CXL: { fullForm: "Booking Cancellation Penalty", category: "cancellation" },
  SXL: { fullForm: "Segment Cancellation Penalty", category: "cancellation" },
  RAF: { fullForm: "Refund Administration Fee", category: "cancellation" },
  BKF: { fullForm: "Booking / Station Ticketing Fee", category: "fee" },
  FEE: { fullForm: "Service / Portal Fee", category: "fee" },
  NMV: { fullForm: "Airport Rebook / Misc Voucher Fee", category: "fee" },
  XXPN: { fullForm: "Penalty / Expired Credit Adjustment", category: "penalty" },
  CNX: { fullForm: "Connection Handling Fee", category: "fee" },

  // Passenger-category surcharges omitted from ADT=1 quote
  INFT: { fullForm: "Infant Fee", category: "passenger" },
  SRCT: { fullForm: "Senior Citizen / Special Assistance Fee", category: "passenger" },
};

export const DEDUCTIBLE_CODES = Object.keys(DEDUCTIBLE_CODE_META);

export function toNumericAmount(raw) {
  const cleaned = String(raw ?? "").replace(/,/g, "").trim();
  if (!cleaned) return 0;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

const LEDGER_MONTHS = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

function parseLedgerTimestampMs(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return 0;
  const m = text.match(
    /^(\d{1,2})-([A-Za-z]{3})-(\d{4})(?:\s+(\d{1,2}):(\d{2}):(\d{2})\s*(AM|PM))?$/i
  );
  if (!m) return 0;
  const day = Number(m[1]);
  const month = LEDGER_MONTHS[m[2].toLowerCase()];
  const year = Number(m[3]);
  if (month === undefined) return 0;
  let hh = m[4] ? Number(m[4]) : 0;
  const mm = m[5] ? Number(m[5]) : 0;
  const ss = m[6] ? Number(m[6]) : 0;
  if (m[7]) {
    const ampm = m[7].toUpperCase();
    if (ampm === "PM" && hh < 12) hh += 12;
    if (ampm === "AM" && hh === 12) hh = 0;
  }
  return Date.UTC(year, month, day, hh, mm, ss);
}

/**
 * Sorts deduplicated ledger rows chronologically across multiple monthly CSV exports
 * so `rows[rows.length - 1]` is always the true latest transaction (even when older
 * months are imported after newer months).
 */
export function sortPnrLedgerRows(group) {
  return [...group].sort((a, b) => {
    const tsA =
      parseLedgerTimestampMs(a.PaymentDtm) ||
      parseLedgerTimestampMs(a["Transaction Date"]) ||
      parseLedgerTimestampMs(a.BookingDate);
    const tsB =
      parseLedgerTimestampMs(b.PaymentDtm) ||
      parseLedgerTimestampMs(b["Transaction Date"]) ||
      parseLedgerTimestampMs(b.BookingDate);
    if (tsA !== tsB) return tsA - tsB;

    const pnA =
      String(a.PaymentNumber ?? "").trim() === ""
        ? 1
        : Math.trunc(toNumericAmount(a.PaymentNumber));
    const pnB =
      String(b.PaymentNumber ?? "").trim() === ""
        ? 1
        : Math.trunc(toNumericAmount(b.PaymentNumber));
    if (pnA !== pnB) return pnA - pnB;

    return toNumericAmount(b.Total) - toNumericAmount(a.Total);
  });
}

/**
 * Deduplicates exact overlapping ledger rows and drops empty-tax settlement stubs
 * created when Navitaire splits Payment 1 into a blank-PaymentNumber detail row +
 * a PaymentNumber="1" settlement row.
 */
export function normalizePnrLedgerRows(group) {
  const seen = new Set();
  const deduped = [];
  for (const r of sortPnrLedgerRows(group)) {
    const key = [
      String(r.RecordLocator ?? "").trim().toUpperCase(),
      String(r["Transaction Date"] ?? "").trim(),
      String(r.PaymentDtm ?? "").trim(),
      String(r.PaymentNumber ?? "").trim(),
      toNumericAmount(r.Total),
      toNumericAmount(r.BaseFare),
      toNumericAmount(r.PaymentAmount),
      String(r["First Leg"] ?? "").trim(),
      String(r["First Leg Dep Date"] ?? "").trim(),
    ].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(r);
  }

  const splitDetailAmounts = new Set(
    deduped
      .filter(
        (r) =>
          String(r.PaymentNumber ?? "").trim() === "" &&
          (toNumericAmount(r.Total) !== 0 || toNumericAmount(r.BaseFare) !== 0) &&
          toNumericAmount(r.PaymentAmount) === 0
      )
      .map((r) => Math.round(toNumericAmount(r.Total)))
  );

  if (splitDetailAmounts.size === 0) return deduped;

  // Drop stub rows that only duplicate a paired split detail row's settlement amount
  return deduped.filter((r) => {
    const hasFareOrTax =
      toNumericAmount(r.Total) !== 0 || toNumericAmount(r.BaseFare) !== 0;
    const payRounded = Math.round(toNumericAmount(r.PaymentAmount));
    const isPairedStub =
      !hasFareOrTax &&
      Math.trunc(toNumericAmount(r.PaymentNumber)) >= 1 &&
      splitDetailAmounts.has(payRounded);
    return !isPairedStub;
  });
}

/**
 * Calculates the pure comparable ticket fare for a PNR group and returns a full
 * breakdown suitable for storage in Neon (`actual_ticket_fare_inr`,
 * `deducted_extras_inr`, `fare_breakdown_json`).
 */
export function calculateComparableTicketFare(group, paxCount = 1, journeyShareCount = 1) {
  const rows = normalizePnrLedgerRows(group);
  const safePax = Math.max(1, Math.trunc(toNumericAmount(paxCount) || 1));
  const safeJourneys = Math.max(1, Math.trunc(toNumericAmount(journeyShareCount) || 1));

  let netBaseFareInr = 0;
  let actualTicketTotalInr = 0;
  let grossTotalInr = 0;
  let paymentAmountSumInr = 0;
  let keptFuelFeeInr = 0;
  let hasNonZeroPayment = false;
  let hasCancellationPenalty = false;
  let hasInitialBookingRow = false;

  const deductedMap = new Map();
  const addDeducted = (code, fullForm, category, amount) => {
    if (!amount) return;
    const prev = deductedMap.get(code) || {
      code,
      full_form: fullForm,
      category,
      amount_inr: 0,
    };
    prev.amount_inr = Math.round((prev.amount_inr + amount) * 100) / 100;
    deductedMap.set(code, prev);
  };

  let runningPax = rows.length > 0 ? Math.max(1, Math.trunc(toNumericAmount(rows[0].PaxCount) || safePax)) : safePax;

  for (const r of rows) {
    const paymentNum = Math.trunc(toNumericAmount(r.PaymentNumber));
    const baseFare = toNumericAmount(r.BaseFare);
    const total = toNumericAmount(r.Total);
    const paymentAmt = toNumericAmount(r.PaymentAmount);
    const otherFee = toNumericAmount(r.OtherFeeTotal);
    const rowPax = Math.max(1, Math.trunc(toNumericAmount(r.PaxCount) || runningPax));

    if (paymentAmt !== 0) hasNonZeroPayment = true;
    paymentAmountSumInr += paymentAmt;

    // Split-PNR transfer row: Navitaire leaves Total & BaseFare blank/0 while recording a negative
    // PaymentAmount and reducing PaxCount (e.g. W9543F splitting 1 of 4 pax out to ND6PKJ).
    const isSplitTransferRow =
      paymentNum >= 2 &&
      total === 0 &&
      baseFare === 0 &&
      paymentAmt < 0 &&
      runningPax > 0 &&
      rowPax < runningPax;

    if (isSplitTransferRow) {
      const splitRatio = rowPax / runningPax;
      actualTicketTotalInr = Math.round(actualTicketTotalInr * splitRatio * 100) / 100;
      netBaseFareInr = Math.round(netBaseFareInr * splitRatio * 100) / 100;
      grossTotalInr = Math.round(grossTotalInr * splitRatio * 100) / 100;
      keptFuelFeeInr = Math.round(keptFuelFeeInr * splitRatio * 100) / 100;
      for (const item of deductedMap.values()) {
        item.amount_inr = Math.round(item.amount_inr * splitRatio * 100) / 100;
      }
      runningPax = rowPax;
      continue;
    }

    grossTotalInr += total;
    netBaseFareInr += baseFare;
    runningPax = rowPax;

    if (paymentNum <= 1 && baseFare > 0) {
      hasInitialBookingRow = true;
    }
    if (
      toNumericAmount(r.CXL) !== 0 ||
      toNumericAmount(r.SXL) !== 0 ||
      toNumericAmount(r.RAF) !== 0
    ) {
      hasCancellationPenalty = true;
    }

    if (baseFare === 0) {
      // Standalone post-booking row (add-on seat/FFWD/baggage/convenience fee): exclude entirely from airfare
      let itemized = 0;
      for (const code of DEDUCTIBLE_CODES) {
        const val = toNumericAmount(r[code]);
        if (!val) continue;
        itemized += val;
        const meta = DEDUCTIBLE_CODE_META[code];
        addDeducted(code, meta.fullForm, meta.category, val);
      }
      if (otherFee !== 0) {
        itemized += otherFee;
        addDeducted("OtherFeeTotal", "Post-Booking Convenience / Service Fee", "fee", otherFee);
      }
      const isTaxRefundAdjustment =
        toNumericAmount(r.PSFR) !== 0 || toNumericAmount(r.UDFR) !== 0;
      const unallocated = Math.round((total - itemized) * 100) / 100;
      if (!isTaxRefundAdjustment && Math.abs(unallocated) > 0.01) {
        addDeducted("POST_BOOKING_ADDON", "Post-Booking Add-on / Adjustment", "addon", unallocated);
      }
      continue;
    }

    // Flight-fare bearing row (BaseFare != 0): KEEP BaseFare + Mandatory Taxes + OtherFeeTotal (Fuel/CUTE),
    // DEDUCT all optional SSRs, meals, seats, baggage, and servicing penalties.
    let rowDeductibles = 0;
    for (const code of DEDUCTIBLE_CODES) {
      const val = toNumericAmount(r[code]);
      if (!val) continue;
      rowDeductibles += val;
      const meta = DEDUCTIBLE_CODE_META[code];
      addDeducted(code, meta.fullForm, meta.category, val);
    }

    keptFuelFeeInr += otherFee;
    actualTicketTotalInr += total - rowDeductibles;
  }

  netBaseFareInr = Math.round(netBaseFareInr * 100) / 100;
  actualTicketTotalInr = Math.round(actualTicketTotalInr * 100) / 100;
  grossTotalInr = Math.round(grossTotalInr * 100) / 100;
  keptFuelFeeInr = Math.round(keptFuelFeeInr * 100) / 100;

  const grossReferenceInr =
    grossTotalInr !== 0
      ? grossTotalInr
      : hasNonZeroPayment
        ? Math.round(paymentAmountSumInr * 100) / 100
        : 0;

  const deductedItems = Array.from(deductedMap.values()).filter(
    (item) => Math.abs(item.amount_inr) >= 0.01
  );
  const deductedExtrasTotalInr =
    Math.round(deductedItems.reduce((sum, item) => sum + item.amount_inr, 0) * 100) / 100;

  const isCancelled =
    ((netBaseFareInr <= 0 || actualTicketTotalInr <= 0) && hasCancellationPenalty) ||
    (hasInitialBookingRow && netBaseFareInr <= 0 && grossTotalInr <= 0);
  const isMissingInitialFare =
    !isCancelled && !hasInitialBookingRow && netBaseFareInr < 0;
  const isAncillaryOnly = !isCancelled && !isMissingInitialFare && netBaseFareInr <= 0;

  const perPaxTicketInr =
    actualTicketTotalInr > 0 && netBaseFareInr > 0
      ? Math.round((actualTicketTotalInr / (safePax * safeJourneys)) * 100) / 100
      : 0;
  const perPaxExtrasInr =
    deductedExtrasTotalInr > 0
      ? Math.round((deductedExtrasTotalInr / (safePax * safeJourneys)) * 100) / 100
      : 0;
  const bookedAmountMinor = Math.max(0, Math.round(perPaxTicketInr * 100));

  return {
    actualTicketTotalInr,
    perPaxTicketInr,
    bookedAmountMinor,
    grossReferenceInr,
    deductedExtrasTotalInr,
    perPaxExtrasInr,
    netBaseFareInr,
    keptFuelFeeInr,
    paxCount: safePax,
    journeyShareCount: safeJourneys,
    hasInitialBookingRow,
    isCancelled,
    isMissingInitialFare,
    isAncillaryOnly,
    breakdown: {
      formula: "Total(BaseFare!=0) - DeductibleSSRs - ServicingFees - PassengerAdjustments",
      gross_total_inr: grossReferenceInr,
      actual_ticket_total_inr: actualTicketTotalInr,
      per_pax_ticket_inr: perPaxTicketInr,
      deducted_total_inr: deductedExtrasTotalInr,
      per_pax_deducted_inr: perPaxExtrasInr,
      kept_fuel_cute_fee_inr: keptFuelFeeInr,
      pax_count: safePax,
      journey_share_count: safeJourneys,
      deducted_items: deductedItems,
    },
  };
}
