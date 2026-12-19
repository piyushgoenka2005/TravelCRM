# Price Watch pilot (Phase 5) - one week on real PNRs

Goal: before relying on automatic alerts, prove on the office laptop that (1) IndiGo does not
block the secondary search account, (2) checks find like-for-like corporate fares, and
(3) price-drop alerts are correct when checked by hand.

## Before day 1 (about 1 hour)

1. Office laptop set up with `desktop\setup.ps1` (see README "Office Laptop").
2. Suppliers page: connect only the **secondary corporate** account (fare search). The main
   account is never automated: IndiGo refuses logins from the automated browser.
3. In your **normal Chrome**, Agent Portal -> My Report: download the Transaction Report for
   the **last 6 months**. The app imports it from Downloads within 30 seconds; the Price Watch
   page shows the counts (active PNRs, journeys watched).
4. Set `INDIGO_ESTIMATED_REBOOK_COST_PER_PAX` in `.env` to your corporate fares' real
   cancellation charge, then restart the app.
5. Run the one-day search test while staff are in the office:
   `.venv\Scripts\python.exe scripts\validate_search_account.py --max-searches 25`
   - Any `BLOCKED` row: stop. Do not run the scheduler. Talk to the IndiGo account manager.
   - Then run `.venv\Scripts\python.exe scripts\inspect_search_samples.py`. If it warns that
     booking fare types never appear in search results, stop and share the output: the
     fare-type mapping must be fixed before the pilot means anything.

## Every day of the pilot (10 minutes)

- Morning: download a fresh Transaction Report in normal Chrome so new bookings and
  cancellations are picked up (imported automatically from Downloads).
- Look at **Failing** cards. `OTP_REQUIRED` / `SEARCH_ACCOUNT_NOT_CONNECTED`: reconnect on
  Suppliers. `CORPORATE_FARE_UNAVAILABLE`: note the corporate code.
- For every card showing a price drop: open IndiGo with the secondary account, search the same
  flight, date, fare type and corporate code, then click **Confirmed** or **Wrong alert**
  (say what IndiGo showed). This is the most important step of the pilot.
- Evening: `.venv\Scripts\python.exe scripts\pilot_report.py --days 1`

## After 5 working days: go / no-go

`.venv\Scripts\python.exe scripts\pilot_report.py --days 7` prints the verdict. **GO** needs:

| Criterion | Target |
|---|---|
| IndiGo blocks / rate limits | 0 |
| Checks that returned fares (excluding blocks) | at least 90% |
| "No matching offer" among returned checks | at most 20% |
| Open bookings checked each day (average) | at least 80% |
| Price drops reviewed by staff | at least 5 |
| Reviewed alerts that were correct | at least 90% |

## Tuning (in `.env`, restart the app after changing)

| Symptom | Change |
|---|---|
| Any block | Stop; raise `INDIGO_BACKGROUND_MIN/MAX_GAP_SECONDS` (e.g. 300/480) before retrying |
| Coverage below 80% with no blocks | Lower gap carefully (not below 150/240) or widen office hours |
| Too many small alerts | Raise the tenant minimum savings (Price Watch settings) |
| Alerts wrong because of fees | Correct `INDIGO_ESTIMATED_REBOOK_COST_PER_PAX` |
| Many "no matching offer" | Share `inspect_search_samples.py` output - fare-type codes need mapping |

Reports in `pilot_reports\` and logs in `validation_runs\` contain PNRs: keep them on the
office laptop (they are git-ignored).
