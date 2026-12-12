import json
import re
import uuid
from datetime import UTC, date, datetime, time, timedelta

from app.connectors.base import BaseAirlineConnector, FlightOffer, PnrRecord
from app.db import settings

OTP_PATTERN = re.compile(r"\b(\d{4,8})\b")


def extract_otp_from_email(subject: str, body: str) -> str | None:
    """Extract a 4-to-8 digit OTP code from a forwarded supplier OTP email."""
    combined = f"{subject}\n{body}"
    for line in combined.splitlines():
        if "otp" in line.lower() or "verification" in line.lower() or "code" in line.lower():
            match = OTP_PATTERN.search(line)
            if match:
                return match.group(1)
    match = OTP_PATTERN.search(combined)
    return match.group(1) if match else None


class IndigoConnector(BaseAirlineConnector):
    """IndiGo (6E) connector supporting isolated main_pnr and search_pricing accounts."""

    vendor_code = "indigo"
    display_name = "IndiGo (6E)"

    def verify_login_with_otp(
        self, *, login_id: str, password: str, otp_code: str
    ) -> str:
        """Validate credentials + caught OTP and return serialized session cookies/token.

        In fixture mode (`INDIGO_MODE=fixture`), returns a synthetic session payload.
        In live mode (`INDIGO_MODE=live`), wire your authorised IndiGo / partner HTTP flow here.
        """
        if settings.indigo_mode != "fixture":
            raise RuntimeError(
                "Live IndiGo portal/API adapter is not yet configured; "
                "set INDIGO_MODE=fixture for local verification or implement live HTTP client."
            )
        session_payload = {
            "login_id": login_id,
            "verified_with_otp": otp_code,
            "session_token": f"6e_sess_{uuid.uuid4().hex[:12]}",
            "issued_at": datetime.now(UTC).isoformat(),
        }
        return json.dumps(session_payload)

    def search_flights(
        self,
        *,
        origin: str,
        destination: str,
        travel_date: date,
        cabin: str,
        session_data: str | None = None,
    ) -> list[FlightOffer]:
        if settings.indigo_mode != "fixture":
            raise RuntimeError("Live IndiGo search adapter requires authorised API credentials.")

        dep_1 = datetime.combine(travel_date, time(7, 30), tzinfo=UTC)
        dep_2 = datetime.combine(travel_date, time(16, 45), tzinfo=UTC)
        return [
            FlightOffer(
                vendor_code=self.vendor_code,
                vendor_name=self.display_name,
                airline_code="6E",
                airline_name="IndiGo",
                flight_number="6E-204",
                origin=origin.upper(),
                destination=destination.upper(),
                departure_time=dep_1,
                arrival_time=dep_1 + timedelta(hours=2, minutes=20),
                cabin=cabin,
                fare_family="Saver",
                baggage="15 kg check-in / 7 kg cabin",
                refundable=False,
                total_fare=4850.0,
                offer_ref=f"6e_{uuid.uuid4().hex[:8]}",
            ),
            FlightOffer(
                vendor_code=self.vendor_code,
                vendor_name=self.display_name,
                airline_code="6E",
                airline_name="IndiGo",
                flight_number="6E-618",
                origin=origin.upper(),
                destination=destination.upper(),
                departure_time=dep_2,
                arrival_time=dep_2 + timedelta(hours=2, minutes=25),
                cabin=cabin,
                fare_family="Flexi Plus",
                baggage="15 kg check-in / 7 kg cabin",
                refundable=True,
                total_fare=5490.0,
                offer_ref=f"6e_{uuid.uuid4().hex[:8]}",
            ),
        ]

    def fetch_pnrs(self, *, session_data: str | None = None) -> list[PnrRecord]:
        if settings.indigo_mode != "fixture":
            raise RuntimeError("Live IndiGo PNR sync requires authorised agency access.")

        upcoming = date.today() + timedelta(days=14)
        return [
            PnrRecord(
                pnr="AB12CD",
                passenger_last_name="SHARMA",
                airline_code="6E",
                origin="CCU",
                destination="DEL",
                travel_date=upcoming,
                flight_number="6E-204",
                cabin="Economy",
                paid_fare=5800.0,
            )
        ]


CONNECTORS: dict[str, BaseAirlineConnector] = {
    "indigo": IndigoConnector(),
}
