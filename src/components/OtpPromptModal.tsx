import { FormEvent, useEffect, useState } from "react";
import { Clock, KeyRound, RefreshCw, X } from "lucide-react";
import { OtpChallenge, retriggerIndigoOtp, verifyIndigoOtp } from "../lib/api";

interface OtpPromptModalProps {
  challenge: OtpChallenge | null;
  timeoutSeconds?: number;
  onClose: () => void;
  onVerified: () => Promise<void> | void;
}

export function OtpPromptModal({
  challenge,
  timeoutSeconds = 180,
  onClose,
  onVerified,
}: OtpPromptModalProps) {
  const [otpCode, setOtpCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [remainingSeconds, setRemainingSeconds] = useState(timeoutSeconds);
  const [info, setInfo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!challenge) return;
    let initial = Math.max(120, Math.min(300, timeoutSeconds));
    if (challenge.expires_at) {
      const diff = Math.round((new Date(challenge.expires_at).getTime() - Date.now()) / 1000);
      if (!Number.isNaN(diff)) {
        initial = Math.max(0, Math.min(300, diff));
      }
    }
    setRemainingSeconds(initial);
    const timer = window.setInterval(() => {
      setRemainingSeconds((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [challenge, timeoutSeconds]);

  if (!challenge) return null;

  const mins = Math.floor(remainingSeconds / 60);
  const secs = remainingSeconds % 60;

  async function handleVerify(e: FormEvent) {
    e.preventDefault();
    if (!challenge) return;
    const trimmed = otpCode.trim();
    if (!trimmed) return;
    setSubmitting(true);
    setError(null);
    setInfo(null);
    try {
      await verifyIndigoOtp({
        account_role: challenge.account_role,
        otp_code: trimmed,
      });
      setOtpCode("");
      await onVerified();
    } catch (err) {
      setError(err instanceof Error ? err.message : "OTP verification failed.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleResend() {
    if (!challenge) return;
    setResending(true);
    setError(null);
    setInfo(null);
    try {
      const updated = await retriggerIndigoOtp(challenge.account_role);
      if (updated.status === "connected") {
        setOtpCode("");
        await onVerified();
        return;
      }
      if (updated.last_error) {
        setError(updated.last_error);
      } else {
        setInfo(`Fresh OTP requested for ${challenge.otp_email_id}.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not resend OTP.");
    } finally {
      setResending(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="indigo-otp-modal-title"
    >
      <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-50 text-amber-600">
              <KeyRound className="h-5 w-5" />
            </span>
            <div>
              <h3 id="indigo-otp-modal-title" className="text-base font-bold text-slate-900">
                Enter IndiGo Verification OTP
              </h3>
              <p className="mt-1 text-xs text-slate-500">
                Verification needed for <strong>{challenge.login_id}</strong>. Enter the OTP sent
                to <strong>{challenge.otp_email_id}</strong> to continue.
              </p>
              {challenge.message &&
                !/^Enter\s+(?:the\s+)?OTP sent to /i.test(challenge.message.trim()) && (
                  <p className="mt-1.5 rounded-lg border border-amber-200 bg-amber-50/70 px-2.5 py-1.5 text-[11px] font-medium text-amber-900">
                    {challenge.message}
                  </p>
                )}
              <span className="mt-1.5 inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800">
                <Clock className="h-3 w-3" />
                {remainingSeconds > 0
                  ? `Expires in ${mins}:${String(secs).padStart(2, "0")}`
                  : "OTP window expired — click Resend OTP"}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close OTP dialog"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleVerify} className="mt-4 space-y-4">
          <label className="block text-xs font-semibold text-slate-600">
            OTP Code
            <input
              autoFocus
              required
              minLength={4}
              maxLength={12}
              value={otpCode}
              onChange={(e) => setOtpCode(e.target.value)}
              placeholder="Enter 6-digit OTP"
              className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm tracking-widest text-slate-900 focus:border-[#5B4CE4] focus:outline-none"
            />
          </label>

          {info && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
              {info}
            </div>
          )}
          {error && (
            <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              {error}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <button
              type="button"
              disabled={submitting || resending}
              onClick={handleResend}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${resending ? "animate-spin" : ""}`} />
              {resending ? "Sending..." : "Resend OTP"}
            </button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting || resending || remainingSeconds === 0}
                className="rounded-xl bg-[#5B4CE4] px-4 py-2 text-xs font-semibold text-white hover:bg-[#4a3cd0] disabled:opacity-60"
              >
                {submitting ? "Verifying..." : "Verify & Continue"}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
