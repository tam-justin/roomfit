/**
 * Cloudflare Turnstile server-side check (siteverify), including hostname and action. The same code runs on
 * AWS (outside the VPC). Locally the official always-pass test secret is used, which still goes to Cloudflare's
 * real endpoint; its test responses report hostname "example.com" and an empty action, so those two checks are
 * skipped for test secrets only. Tests inject a fake verifier.
 */
export interface TurnstileResult {
  ok: boolean;
  /** Short machine reason when not ok: missing_token, invalid_token, wrong_hostname, wrong_action, unavailable. */
  reason?: string;
}

export interface TurnstileVerifier {
  verify(token: string, opts?: { remoteIp?: string }): Promise<TurnstileResult>;
}

export const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** Cloudflare's published dummy secrets (always pass / always fail / token already spent). */
export const TEST_SECRETS = new Set([
  "1x0000000000000000000000000000000AA",
  "2x0000000000000000000000000000000AA",
  "3x0000000000000000000000000000000AA",
]);

export function createCloudflareTurnstile(opts: {
  secret: string;
  expectedHostname: string;
  action: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): TurnstileVerifier {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const isTest = TEST_SECRETS.has(opts.secret);
  return {
    async verify(token, { remoteIp } = {}) {
      if (!token || token.length > 2048) return { ok: false, reason: "missing_token" };
      const form = new URLSearchParams({ secret: opts.secret, response: token });
      if (remoteIp) form.set("remoteip", remoteIp);
      let body: { success?: boolean; hostname?: string; action?: string; "error-codes"?: string[] };
      try {
        const res = await doFetch(SITEVERIFY_URL, {
          method: "POST",
          body: form,
          signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
        });
        if (!res.ok) return { ok: false, reason: "unavailable" };
        body = (await res.json()) as typeof body;
      } catch {
        return { ok: false, reason: "unavailable" };
      }
      if (!body.success) return { ok: false, reason: "invalid_token" };
      if (!isTest) {
        if (body.hostname !== opts.expectedHostname) return { ok: false, reason: "wrong_hostname" };
        if (body.action !== opts.action) return { ok: false, reason: "wrong_action" };
      }
      return { ok: true };
    },
  };
}

/** Test double: accepts any token except the ones listed (and the literal "invalid"). */
export function createFakeTurnstile(reject: string[] = ["invalid"]): TurnstileVerifier & { calls: string[]; remoteIps: (string | undefined)[] } {
  const calls: string[] = [];
  const remoteIps: (string | undefined)[] = [];
  return {
    calls,
    remoteIps,
    async verify(token, opts) {
      calls.push(token);
      remoteIps.push(opts?.remoteIp);
      if (!token) return { ok: false, reason: "missing_token" };
      return reject.includes(token) ? { ok: false, reason: "invalid_token" } : { ok: true };
    },
  };
}
