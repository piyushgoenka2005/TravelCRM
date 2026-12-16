import email
import imaplib
import re
from datetime import UTC, datetime, timedelta
from email.header import decode_header
from email.message import Message
from email.utils import parsedate_to_datetime

from app.connectors.indigo import extract_otp_from_email

_TAG_RE = re.compile(r"<[^>]+>")


def normalize_app_password(raw: str) -> str:
    """Strip whitespace from Gmail 16-character App Passwords."""
    return "".join((raw or "").split())


def _decode_header_value(raw: str | None) -> str:
    if not raw:
        return ""
    parts: list[str] = []
    for chunk, charset in decode_header(raw):
        if isinstance(chunk, bytes):
            parts.append(chunk.decode(charset or "utf-8", errors="ignore"))
        else:
            parts.append(chunk)
    return "".join(parts)


def _extract_email_body(msg: Message) -> str:
    plain_parts: list[str] = []
    html_parts: list[str] = []
    if msg.is_multipart():
        for part in msg.walk():
            ctype = (part.get_content_type() or "").lower()
            disp = (part.get("Content-Disposition") or "").lower()
            if "attachment" in disp:
                continue
            payload = part.get_payload(decode=True)
            if not payload:
                continue
            charset = part.get_content_charset() or "utf-8"
            decoded = payload.decode(charset, errors="ignore")
            if ctype == "text/plain":
                plain_parts.append(decoded)
            elif ctype == "text/html":
                html_parts.append(_TAG_RE.sub(" ", decoded))
    else:
        payload = msg.get_payload(decode=True)
        if payload:
            charset = msg.get_content_charset() or "utf-8"
            decoded = payload.decode(charset, errors="ignore")
            if (msg.get_content_type() or "").lower() == "text/html":
                html_parts.append(_TAG_RE.sub(" ", decoded))
            else:
                plain_parts.append(decoded)
    return "\n".join(plain_parts or html_parts)


def test_gmail_imap(
    email_id: str, app_password: str, *, host: str = "imap.gmail.com", port: int = 993
) -> None:
    """Verify Gmail IMAP login using the user's Gmail address and App Password."""
    cleaned = normalize_app_password(app_password)
    if not email_id or not cleaned:
        raise ValueError("Gmail email address and App Password are required.")
    try:
        with imaplib.IMAP4_SSL(host, port, timeout=15) as client:
            client.login(email_id.strip(), cleaned)
            status, _ = client.select("INBOX", readonly=True)
            if status != "OK":
                raise RuntimeError("Connected to Gmail IMAP, but could not open INBOX.")
    except imaplib.IMAP4.error as exc:
        raise RuntimeError(
            "Gmail IMAP login failed. Check the Gmail address and 16-character Google App Password "
            f"({exc})."
        ) from exc
    except OSError as exc:
        raise RuntimeError(f"Could not reach {host}:{port}: {exc}") from exc


def fetch_recent_indigo_otp(
    email_id: str,
    app_password: str,
    *,
    since_utc: datetime,
    host: str = "imap.gmail.com",
    port: int = 993,
) -> str | None:
    """Return the newest IndiGo OTP code received in Gmail INBOX since `since_utc`."""
    cleaned = normalize_app_password(app_password)
    if not email_id or not cleaned:
        return None
    if since_utc.tzinfo is None:
        since_utc = since_utc.replace(tzinfo=UTC)
    cutoff = since_utc - timedelta(seconds=90)

    try:
        with imaplib.IMAP4_SSL(host, port, timeout=15) as client:
            client.login(email_id.strip(), cleaned)
            status, _ = client.select("INBOX", readonly=True)
            if status != "OK":
                return None
            status, data = client.search(None, "ALL")
            if status != "OK" or not data or not data[0]:
                return None

            msg_ids = data[0].split()[-15:]
            for msg_id in reversed(msg_ids):
                f_status, msg_data = client.fetch(msg_id, "(RFC822)")
                if f_status != "OK" or not msg_data:
                    continue
                raw_bytes = next(
                    (item[1] for item in msg_data if isinstance(item, tuple) and len(item) > 1),
                    None,
                )
                if not isinstance(raw_bytes, bytes):
                    continue
                msg = email.message_from_bytes(raw_bytes)
                raw_date = msg.get("Date")
                if raw_date:
                    try:
                        msg_dt = parsedate_to_datetime(raw_date)
                        if msg_dt.tzinfo is None:
                            msg_dt = msg_dt.replace(tzinfo=UTC)
                        else:
                            msg_dt = msg_dt.astimezone(UTC)
                        if msg_dt < cutoff:
                            break
                    except (TypeError, ValueError):
                        pass

                sender = _decode_header_value(msg.get("From")).lower()
                subject = _decode_header_value(msg.get("Subject"))
                haystack = f"{sender} {subject.lower()}"
                if not any(tok in haystack for tok in ("indigo", "6e", "otp", "verification")):
                    continue

                body = _extract_email_body(msg)
                code = extract_otp_from_email(subject, body)
                if code:
                    return code
    except (imaplib.IMAP4.error, OSError):
        return None
    return None
