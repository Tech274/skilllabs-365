// Exponential-backoff retry for provider API calls.
//
// Transient cloud API failures (throttling, 5xx, socket resets) must never take
// down a whole reconcile loop: wrap each provider-aware step in `withRetry` so
// it backs off and, if it still fails, surfaces a structured result the caller
// can log and continue from.

export interface RetryOptions {
  /** Total attempts, including the first one. Default 3. */
  attempts?: number;
  /** Base delay in ms; attempt n waits base * 2^(n-1) (+ jitter). Default 400. */
  baseMs?: number;
  /** Upper bound for a single wait. Default 8000. */
  maxDelayMs?: number;
  /** Label used in log lines. */
  label?: string;
  /** Return false to stop retrying immediately (e.g. config errors). */
  retryable?: (error: unknown) => boolean;
}

/** Configuration problems never fix themselves — do not burn retries on them. */
export function isTransientError(error: unknown): boolean {
  const name = error instanceof Error ? error.name : "";
  if (name === "AwsConfigError" || name === "ProviderConfigError") return false;
  const msg = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  if (/not configured|missing credential|forbidden|unauthorized|invalid client|access denied/.test(msg)) return false;
  return true;
}

export function backoffDelay(attempt: number, baseMs = 400, maxDelayMs = 8000): number {
  const raw = baseMs * Math.pow(2, Math.max(0, attempt - 1));
  const capped = Math.min(raw, maxDelayMs);
  // Full jitter keeps parallel watchdog steps from retrying in lockstep.
  return Math.round(capped / 2 + Math.random() * (capped / 2));
}

export interface RetryResult<T> {
  ok: boolean;
  value?: T;
  error?: unknown;
  attempts: number;
}

/** Runs `fn` with exponential backoff. Throws only if `fn` throws on the last try. */
export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = options.attempts ?? 3;
  const retryable = options.retryable ?? isTransientError;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastError = e;
      if (attempt === attempts || !retryable(e)) break;
      const delay = backoffDelay(attempt, options.baseMs, options.maxDelayMs);
      console.warn(
        `[retry] ${options.label ?? "step"} attempt ${attempt}/${attempts} failed: `
        + `${e instanceof Error ? e.message : e} — retrying in ${delay}ms`,
      );
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastError;
}

/** Non-throwing variant: returns a result envelope instead of raising. */
export async function tryWithRetry<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<RetryResult<T>> {
  let used = 0;
  try {
    const value = await withRetry(async () => { used++; return await fn(); }, options);
    return { ok: true, value, attempts: used };
  } catch (error) {
    return { ok: false, error, attempts: used };
  }
}
