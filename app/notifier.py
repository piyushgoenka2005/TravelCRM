import logging

import httpx

from app.db import settings

logger = logging.getLogger("notifier")


def send_price_drop_notification(
    *,
    pnr: str,
    route: str,
    flight_number: str,
    old_fare: float,
    new_fare: float,
    net_savings: float,
    passenger_last_name: str = "",
    travel_date: str = "",
    notify_target: str | None = None,
) -> str:
    """Send alert via Telegram or Resend Email if configured; always falls back to in-app log."""
    pax_part = f" | Pax: {passenger_last_name}" if passenger_last_name else ""
    date_part = f" on {travel_date}" if travel_date else ""
    message = (
        f"Price Drop Alert — PNR {pnr}{pax_part} ({flight_number}, {route}{date_part}): "
        f"Paid ₹{old_fare:,.0f} -> Live ₹{new_fare:,.0f} | "
        f"Est. Net Savings: ₹{net_savings:,.0f}. "
        f"Check live fare and reissue manually on IndiGo."
    )

    if settings.telegram_bot_token and settings.telegram_chat_id:
        try:
            url = f"https://api.telegram.org/bot{settings.telegram_bot_token}/sendMessage"
            httpx.post(
                url,
                json={"chat_id": settings.telegram_chat_id, "text": message},
                timeout=5.0,
            )
            return "telegram"
        except httpx.HTTPError as exc:
            logger.warning("Telegram notification failed: %s", exc)

    if settings.resend_api_key and notify_target and "@" in notify_target:
        try:
            httpx.post(
                "https://api.resend.com/emails",
                headers={"Authorization": f"Bearer {settings.resend_api_key}"},
                json={
                    "from": settings.alert_from_email,
                    "to": [notify_target],
                    "subject": f"Price Drop Alert: {pnr} ({route})",
                    "text": message,
                },
                timeout=5.0,
            )
            return "email"
        except httpx.HTTPError as exc:
            logger.warning("Resend email notification failed: %s", exc)

    logger.info("In-app alert recorded: %s", message)
    return "in_app"
