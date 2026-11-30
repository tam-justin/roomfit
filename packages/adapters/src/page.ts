/**
 * Plain HTTPS GET of an allowlisted shop page (product lookups read IKEA's page title with code before asking a
 * model). https only, to an allowlisted host with no credentials or port; redirects are followed by hand and only
 * to the same host; the body is cut at `maxBytes`; the whole fetch (redirects and body) shares one timeout.
 * Never throws: any failure is null. Runs outside the VPC on AWS (the jobWorker Lambda), which has internet.
 */
export interface FetchedPage {
  /** The URL after redirects. */
  finalUrl: string;
  status: number;
  /** The body as text, at most `maxBytes` of it. */
  html: string;
}

export type PageFetcher = (url: string, opts: { timeoutMs: number }) => Promise<FetchedPage | null>;

export const PAGE_MAX_BYTES = 3 * 1024 * 1024;
export const PAGE_MAX_REDIRECTS = 5;
/** A common desktop browser's User-Agent (no personal data). */
export const PAGE_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** The only hosts the runtime's fetcher may reach (stores whose title carries the size), whatever the product allowlist says. */
export const PAGE_FETCH_HOSTS: readonly string[] = ["www.ikea.com"];

/** A fetcher that never fetches (no providers configured, tests, the e2e test server). */
export const noPageFetch: PageFetcher = async () => null;

export function createPageFetcher(opts: { allowedHosts: string[]; fetch?: typeof fetch; maxBytes?: number }): PageFetcher {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const maxBytes = opts.maxBytes ?? PAGE_MAX_BYTES;
  const allowed = new Set(opts.allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean));
  const safe = (u: URL, host: string) => u.protocol === "https:" && !u.username && !u.password && !u.port && u.hostname === host;

  return async (raw, { timeoutMs }) => {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    const host = url.hostname;
    if (!allowed.has(host) || !safe(url, host)) return null;
    const signal = AbortSignal.timeout(Math.max(1, timeoutMs));
    try {
      for (let hop = 0; hop <= PAGE_MAX_REDIRECTS; hop++) {
        const res = await doFetch(url, {
          redirect: "manual",
          signal,
          headers: { "user-agent": PAGE_USER_AGENT, accept: "text/html,application/xhtml+xml", "accept-language": "en-US,en;q=0.9" },
        });
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel().catch(() => {});
          const location = res.headers.get("location");
          if (!location) return null;
          const next = new URL(location, url);
          if (!safe(next, host)) return null;
          url = next;
          continue;
        }
        return { finalUrl: url.href, status: res.status, html: await readCapped(res, maxBytes) };
      }
      return null;
    } catch {
      return null;
    }
  };
}

/** The body as text, stopping (and cancelling the rest) after `maxBytes`. */
async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let html = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const take = Math.min(value.byteLength, maxBytes - bytes);
    html += decoder.decode(value.subarray(0, take), { stream: true });
    bytes += take;
    if (bytes >= maxBytes) {
      await reader.cancel().catch(() => {});
      break;
    }
  }
  return html + decoder.decode();
}
