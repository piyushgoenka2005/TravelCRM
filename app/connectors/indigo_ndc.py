import contextlib
import json
import logging
import random
import threading
import time as py_time
import uuid
from collections.abc import Iterator
from datetime import UTC, date, datetime, time, timedelta
from typing import Any

import httpx

from app.connectors.base import BaseAirlineConnector, FlightOffer, PnrRecord
from app.db import NdcConnection, decrypt_secret, encrypt_secret, settings, utc_now
from app.rate_limit import rate_limiter

logger = logging.getLogger("indigo_ndc")

_LOCAL_REFRESH_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()


def _get_local_lock(conn_id: str) -> threading.Lock:
    with _LOCKS_GUARD:
        lock = _LOCAL_REFRESH_LOCKS.get(conn_id)
        if lock is None:
            lock = threading.Lock()
            _LOCAL_REFRESH_LOCKS[conn_id] = lock
        return lock


@contextlib.contextmanager
def _distributed_token_lock(conn_id: str) -> Iterator[None]:
    """Serialize token refreshes via Redis when configured, else per-process lock."""
    if settings.redis_url:
        try:
            import redis

            client = redis.from_url(settings.redis_url, socket_connect_timeout=1.5)
            lock = client.lock(f"ndc:token_refresh:{conn_id}", timeout=20, blocking_timeout=15)
            if lock.acquire(blocking=True):
                try:
                    yield
                finally:
                    with contextlib.suppress(Exception):
                        lock.release()
                return
        except Exception as exc:  # noqa: BLE001
            logger.debug("Redis token lock fallback triggered: %s", exc)

    local_lock = _get_local_lock(conn_id)
    with local_lock:
        yield


def request_with_retry(
    method: str,
    url: str,
    *,
    rate_key: str = "indigo_ndc",
    max_attempts: int = 3,
    **kwargs: Any,
) -> httpx.Response:
    """Execute HTTP request with rate limiting and exponential backoff on 429/5xx."""
    last_exc: Exception | None = None
    for attempt in range(max_attempts):
        rate_limiter.acquire(rate_key)
        try:
            resp = httpx.request(method, url, timeout=kwargs.pop("timeout", 20.0), **kwargs)
        except (httpx.TimeoutException, httpx.TransportError) as exc:
            last_exc = exc
            if attempt + 1 >= max_attempts:
                raise
            delay = min(16.0, (2**attempt) + random.uniform(0.1, 0.6))
            py_time.sleep(delay)
            continue

        if resp.status_code in (429, 502, 503, 504) and attempt + 1 < max_attempts:
            retry_after = resp.headers.get("Retry-After")
            try:
                delay = float(retry_after) if retry_after else (2**attempt) + random.uniform(0.1, 0.5)
            except ValueError:
                delay = float(2**attempt)
            py_time.sleep(min(30.0, delay))
            continue

        return resp

    assert last_exc is not None
    raise last_exc


class IndiGoNDCConnector(BaseAirlineConnector):
    """Official IndiGo NDC API connector (strictly isolated from Playwright/OTP portal)."""

    vendor_code = "indigo_ndc"
    display_name = "IndiGo NDC API"

    def authenticate(
        self,
        *,
        client_id: str,
        client_secret: str,
        api_key: str | None,
        agency_code: str,
        base_url: str,
        environment: str,
    ) -> tuple[str, str | None, datetime]:
        """Authenticate via authorized NDC API credentials without interactive OTP."""
        if settings.ndc_mode == "fixture":
            token = f"ndc_tok_{uuid.uuid4().hex[:16]}"
            refresh = f"ndc_ref_{uuid.uuid4().hex[:16]}"
            return token, refresh, utc_now() + timedelta(hours=1)

        token_url = f"{base_url.rstrip('/')}/oauth/token"
        headers: dict[str, str] = {"Accept": "application/json"}
        if api_key:
            headers["X-Api-Key"] = api_key
        payload = {
            "grant_type": "client_credentials",
            "client_id": client_id,
            "client_secret": client_secret,
            "agency_code": agency_code,
            "environment": environment,
        }
        resp = request_with_retry(
            "POST", token_url, rate_key="ndc:auth", json=payload, headers=headers
        )
        if resp.status_code >= 400:
            raise RuntimeError(
                f"IndiGo NDC auth endpoint ({token_url}) returned HTTP {resp.status_code}. "
                "Complete Phase 0 onboarding on developer.goindigo.in to confirm live token schema."
            )
        data = resp.json()
        access_token = str(data.get("access_token") or "")
        if not access_token:
            raise RuntimeError("IndiGo NDC auth response did not include an access_token.")
        refresh_token = data.get("refresh_token")
        expires_in = int(data.get("expires_in") or 3600)
        return access_token, str(refresh_token) if refresh_token else None, (
            utc_now() + timedelta(seconds=expires_in)
        )

    def ensure_valid_token(self, conn: NdcConnection, *, refresh_skew_seconds: int = 120) -> str:
        """Return a valid NDC access token, refreshing proactively under lock when near expiry."""
        now = utc_now()
        exp = conn.token_expires_at
        if exp is not None and exp.tzinfo is None:
            exp = exp.replace(tzinfo=UTC)

        if (
            conn.encrypted_access_token
            and exp is not None
            and exp > now + timedelta(seconds=refresh_skew_seconds)
        ):
            return decrypt_secret(conn.encrypted_access_token)

        with _distributed_token_lock(conn.id):
            # Re-check after acquiring lock in case another worker already renewed it
            exp = conn.token_expires_at
            if exp is not None and exp.tzinfo is None:
                exp = exp.replace(tzinfo=UTC)
            now = utc_now()
            if (
                conn.encrypted_access_token
                and exp is not None
                and exp > now + timedelta(seconds=refresh_skew_seconds)
            ):
                return decrypt_secret(conn.encrypted_access_token)

            client_secret = decrypt_secret(conn.encrypted_client_secret)
            api_key = decrypt_secret(conn.encrypted_api_key) if conn.encrypted_api_key else None
            access_token, refresh_token, new_exp = self.authenticate(
                client_id=conn.client_id,
                client_secret=client_secret,
                api_key=api_key,
                agency_code=conn.agency_code,
                base_url=conn.base_url or settings.ndc_base_url,
                environment=conn.environment,
            )
            conn.encrypted_access_token = encrypt_secret(access_token)
            if refresh_token:
                conn.encrypted_refresh_token = encrypt_secret(refresh_token)
            conn.token_expires_at = new_exp
            conn.status = "connected"
            conn.last_error = None
            conn.last_verified_at = utc_now()
            return access_token

    def search_flights(
        self,
        *,
        origin: str,
        destination: str,
        travel_date: date,
        cabin: str,
        session_data: str | None = None,
        corporate_code: str | None = None,
        flight_number: str | None = None,
        passenger_count: int = 1,
    ) -> list[FlightOffer]:
        """Run AirShopping via NDC API (includes corporate fare identification when configured)."""
        if passenger_count != 1:
            raise ValueError("The configured IndiGo NDC adapter currently supports one passenger.")
        if settings.ndc_mode == "fixture":
            dep_1 = datetime.combine(travel_date, time(8, 15), tzinfo=UTC)
            dep_2 = datetime.combine(travel_date, time(17, 30), tzinfo=UTC)
            offers = [
                FlightOffer(
                    vendor_code=self.vendor_code,
                    vendor_name=self.display_name,
                    airline_code="6E",
                    airline_name="IndiGo",
                    flight_number="6E-204",
                    origin=origin.upper(),
                    destination=destination.upper(),
                    departure_time=dep_1,
                    arrival_time=dep_1 + timedelta(hours=2, minutes=15),
                    cabin=cabin,
                    fare_family="Saver",
                    fare_basis="Y0SAVER",
                    is_corporate=False,
                    baggage="15 kg check-in / 7 kg cabin",
                    refundable=False,
                    total_fare=4790.0,
                    offer_ref=f"ndc_{uuid.uuid4().hex[:8]}",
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
                    arrival_time=dep_2 + timedelta(hours=2, minutes=20),
                    cabin=cabin,
                    fare_family="Flexi Plus",
                    fare_basis="Y0FLEXI",
                    is_corporate=False,
                    baggage="15 kg check-in / 7 kg cabin",
                    refundable=True,
                    total_fare=5450.0,
                    offer_ref=f"ndc_{uuid.uuid4().hex[:8]}",
                ),
            ]
            if corporate_code:
                offers.append(
                    FlightOffer(
                        vendor_code=self.vendor_code,
                        vendor_name=self.display_name,
                        airline_code="6E",
                        airline_name="IndiGo",
                        flight_number="6E-204",
                        origin=origin.upper(),
                        destination=destination.upper(),
                        departure_time=dep_1,
                        arrival_time=dep_1 + timedelta(hours=2, minutes=15),
                        cabin=cabin,
                        fare_family="Corporate Fare",
                        fare_basis="CORPFLEX",
                        corporate_code=corporate_code,
                        is_corporate=True,
                        baggage="15 kg check-in / 7 kg cabin",
                        refundable=True,
                        total_fare=5150.0,
                        offer_ref=f"ndc_corp_{uuid.uuid4().hex[:8]}",
                    )
                )
            if flight_number:
                target_flight = flight_number.upper().replace(" ", "").replace("-", "")
                offers = [
                    offer
                    for offer in offers
                    if offer.flight_number.upper().replace(" ", "").replace("-", "")
                    == target_flight
                ]
            return offers

        ctx = _parse_ndc_session_context(session_data)
        token = ctx.get("access_token")
        base_url = ctx.get("base_url") or settings.ndc_base_url
        if not token:
            raise RuntimeError("IndiGo NDC access token is missing. Connect NDC API first.")

        url = f"{base_url.rstrip('/')}/ndc/v21.3/AirShopping"
        headers = {
            "Authorization": f"Bearer {token}",
            "Accept": "application/json",
        }
        if ctx.get("api_key"):
            headers["X-Api-Key"] = ctx["api_key"]
        body: dict[str, Any] = {
            "origin": origin.upper(),
            "destination": destination.upper(),
            "travelDate": str(travel_date),
            "cabin": cabin,
        }
        if corporate_code:
            body["corporateCode"] = corporate_code

        resp = request_with_retry("POST", url, rate_key="ndc:shopping", json=body, headers=headers)
        if resp.status_code >= 400:
            raise RuntimeError(
                f"IndiGo NDC AirShopping ({url}) returned HTTP {resp.status_code}. "
                "Verify Phase 0 NDC endpoint paths and schema mapping."
            )
        offers = _parse_air_shopping_response(resp.json(), origin, destination, cabin)
        if flight_number:
            target_flight = flight_number.upper().replace(" ", "").replace("-", "")
            offers = [
                offer
                for offer in offers
                if offer.flight_number.upper().replace(" ", "").replace("-", "") == target_flight
            ]
        return offers

    def fetch_pnrs(self, *, session_data: str | None = None) -> list[PnrRecord]:
        """Fetch accessible active PNRs/orders via IndiGo NDC API."""
        if settings.ndc_mode == "fixture":
            upcoming = date.today() + timedelta(days=14)
            return [
                PnrRecord(
                    pnr="NDC101",
                    passenger_last_name="VERMA",
                    airline_code="6E",
                    origin="CCU",
                    destination="DEL",
                    travel_date=upcoming,
                    flight_number="6E-204",
                    cabin="Economy",
                    paid_fare=5800.0,
                    source_channel="ndc_api",
                    ndc_order_id="ORD-6E-1001",
                    fare_family="Saver",
                    fare_basis="Y0SAVER",
                    is_corporate=False,
                    pax_count=1,
                ),
                PnrRecord(
                    pnr="CRP202",
                    passenger_last_name="KAPOOR",
                    airline_code="6E",
                    origin="DEL",
                    destination="BOM",
                    travel_date=upcoming + timedelta(days=2),
                    flight_number="6E-204",
                    cabin="Economy",
                    paid_fare=6200.0,
                    source_channel="ndc_api",
                    ndc_order_id="ORD-6E-1002",
                    fare_family="Corporate Fare",
                    fare_basis="CORPFLEX",
                    corporate_code="CORP-ACME",
                    is_corporate=True,
                    pax_count=1,
                ),
            ]

        ctx = _parse_ndc_session_context(session_data)
        token = ctx.get("access_token")
        base_url = ctx.get("base_url") or settings.ndc_base_url
        if not token:
            raise RuntimeError("IndiGo NDC access token is missing. Connect NDC API first.")

        url = f"{base_url.rstrip('/')}/ndc/v21.3/OrderList"
        headers = {
            "Authorization": f"Bearer {token}",
            "Accept": "application/json",
        }
        if ctx.get("api_key"):
            headers["X-Api-Key"] = ctx["api_key"]
        resp = request_with_retry("GET", url, rate_key="ndc:orders", headers=headers)
        if resp.status_code >= 400:
            raise RuntimeError(
                f"IndiGo NDC OrderList ({url}) returned HTTP {resp.status_code}. "
                "Confirm bulk PNR visibility in Phase 0 or enable Portal CSV fallback."
            )
        return _parse_order_list_response(resp.json())


def _parse_ndc_session_context(session_data: str | None) -> dict[str, Any]:
    if not session_data:
        return {}
    try:
        parsed = json.loads(session_data)
        return parsed if isinstance(parsed, dict) else {}
    except ValueError:
        return {}


def _parse_air_shopping_response(
    payload: dict[str, Any], origin: str, destination: str, cabin: str
) -> list[FlightOffer]:
    offers_raw = payload.get("offers") or payload.get("results") or []
    results: list[FlightOffer] = []
    for item in offers_raw:
        if not isinstance(item, dict):
            continue
        dep = datetime.fromisoformat(item["departureTime"])
        arr = datetime.fromisoformat(item["arrivalTime"])
        results.append(
            FlightOffer(
                vendor_code="indigo_ndc",
                vendor_name="IndiGo NDC API",
                airline_code="6E",
                airline_name="IndiGo",
                flight_number=str(item["flightNumber"]).upper(),
                origin=str(item.get("origin", origin)).upper(),
                destination=str(item.get("destination", destination)).upper(),
                departure_time=dep,
                arrival_time=arr,
                cabin=str(item.get("cabin", cabin)),
                fare_family=item.get("fareFamily"),
                fare_basis=item.get("fareBasis"),
                corporate_code=item.get("corporateCode"),
                is_corporate=bool(item.get("isCorporate", bool(item.get("corporateCode")))),
                baggage=item.get("baggage"),
                refundable=item.get("refundable"),
                total_fare=float(item["totalFare"]),
                offer_ref=str(item.get("offerId") or f"ndc_{uuid.uuid4().hex[:8]}"),
                comparison_status=(
                    "incomplete" if item.get("comparisonStatus") == "incomplete" else "comparable"
                ),
            )
        )
    return results


def _parse_order_list_response(payload: dict[str, Any]) -> list[PnrRecord]:
    orders_raw = payload.get("orders") or payload.get("results") or []
    records: list[PnrRecord] = []
    for item in orders_raw:
        if not isinstance(item, dict):
            continue
        records.append(
            PnrRecord(
                pnr=str(item["pnr"]).upper(),
                passenger_last_name=str(item.get("passengerLastName", "")).upper(),
                airline_code="6E",
                origin=str(item["origin"]).upper(),
                destination=str(item["destination"]).upper(),
                travel_date=date.fromisoformat(str(item["travelDate"])),
                flight_number=str(item["flightNumber"]).upper(),
                cabin=str(item.get("cabin", "Economy")),
                paid_fare=float(item["paidFare"]),
                source_channel="ndc_api",
                ndc_order_id=item.get("orderId"),
                fare_family=item.get("fareFamily"),
                fare_basis=item.get("fareBasis"),
                corporate_code=item.get("corporateCode"),
                is_corporate=bool(item.get("isCorporate", bool(item.get("corporateCode")))),
                pax_count=max(1, int(item.get("paxCount") or 1)),
            )
        )
    return records


ndc_connector = IndigoNDC = IndiGoNDCConnector()
