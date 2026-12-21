import { accountModels, planSection } from "./codex.ts";
import type { AccountModels, CPA } from "./types.ts";
import { stableVersion } from "./version.ts";

interface Credential {
  provider: string;
  auth_index?: string;
  id_token?: { plan_type?: string; chatgpt_account_id?: string };
  disabled?: boolean;
  status?: string;
}

interface UpstreamResponse {
  status_code: number;
  body: string;
  header?: Record<string, string[]>;
}
type RefreshResponse = { ok: boolean; catalogs?: Record<string, { refreshed: boolean }> };
type ManagementRequest = (
  url: URL,
  options: {
    method: "GET" | "POST";
    headers: Record<string, string>;
    body?: string;
    redirect: "error";
    signal: AbortSignal;
  },
) => Promise<Response>;

export function management(
  url: string,
  readKey: () => Promise<string> | string,
  request: ManagementRequest = fetch,
  now: () => number = Date.now,
): CPA {
  const endpoint = new URL(url);
  if (
    !["http:", "https:"].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw Error("Invalid CPA URL");
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, "") + "/v8/management/";
  // CPA counts consecutive failures even when attempts are spaced far apart.
  // Retry a rejected key only after rotation or a deliberate service restart.
  let rejectedKeyHash: string | undefined;

  // Read the key once per pass so every lookup uses the credential accepted
  // by the initial credentials request, even during a key-file rotation.
  type Call = <T>(path: string, data?: object) => Promise<T>;
  async function session(signal: AbortSignal): Promise<Call> {
    signal.throwIfAborted();
    const key = (await readKey()).trim();
    if (!key) throw Error("Missing CPA key");
    const hash = Bun.CryptoHasher.hash("sha256", key, "hex");
    if (rejectedKeyHash === hash) throw Error("CPA authentication rejected");
    return async function call<T>(path: string, data?: object): Promise<T> {
      signal.throwIfAborted();
      const response = await request(new URL(path, endpoint), {
        method: data ? "POST" : "GET",
        redirect: "error",
        headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
        body: data && JSON.stringify(data),
        signal,
      });
      if (response.status === 401 || response.status === 403) {
        rejectedKeyHash = hash;
        console.warn("CPA rejected management access. Check the key and remote access settings.");
        throw Error("CPA authentication rejected");
      }
      if (!response.ok) throw Error("CPA management request failed");
      if (rejectedKeyHash !== hash) rejectedKeyHash = undefined;
      return response.json() as Promise<T>;
    };
  }

  // Keep one confirmed result per identity and tier across version changes.
  // HTTP validators, unlike evidence of plan eligibility, belong to a specific version.
  const accountCache = new Map<
    string,
    { version: string; etag?: string; result: AccountModels; expires: number }
  >();
  async function lookup(
    file: Credential,
    activeKeys: Set<string>,
    version: string,
    call: Call,
  ): Promise<AccountModels> {
    const plan = file.id_token?.plan_type?.toLowerCase() ?? "";
    const account = file.id_token?.chatgpt_account_id;
    if (!planSection(plan)) return { plan, models: [] };
    const unavailable: AccountModels = { plan, models: [], failed: true };
    if (!file.auth_index || !account) return unavailable;
    const cacheKey = JSON.stringify([file.auth_index, account, plan]);
    activeKeys.add(cacheKey);
    const cached = accountCache.get(cacheKey);
    const validator = cached?.version === version ? cached.etag : undefined;
    try {
      const response = await call<UpstreamResponse>("requests/api-call", {
        auth_index: file.auth_index,
        method: "GET",
        url: "https://chatgpt.com/backend-api/codex/models?client_version=" + version,
        header: {
          Authorization: "Bearer $TOKEN$",
          "ChatGPT-Account-ID": account,
          "User-Agent": "codex_cli_rs/" + version,
          originator: "codex_cli_rs",
          Accept: "application/json",
          ...(validator ? { "If-None-Match": validator } : {}),
        },
      });
      const expires = now() + 3 * 60 * 60 * 1000;
      if (response.status_code === 304 && validator && cached) {
        cached.expires = expires;
        return cached.result;
      }
      if (response.status_code === 401 || response.status_code === 403) {
        accountCache.delete(cacheKey);
        return unavailable;
      }
      if (response.status_code !== 200) throw Error("Codex discovery failed");
      const result = { plan, models: accountModels(JSON.parse(response.body), plan) };
      const etag = response.header?.Etag?.[0] || response.header?.ETag?.[0];
      accountCache.set(cacheKey, { version, etag, result, expires });
      return result;
    } catch (error) {
      if (rejectedKeyHash) throw error;
      if (cached && now() < cached.expires)
        return { ...cached.result, failed: true, staleUntil: cached.expires };
      accountCache.delete(cacheKey);
      return unavailable;
    }
  }

  return {
    get authenticationRejected() {
      return rejectedKeyHash !== undefined;
    },
    async discover(version) {
      stableVersion(version);
      // Bound the entire pass, including credentials and slow accounts.
      const call = await session(AbortSignal.timeout(20000));
      const { files } = await call<{ files: Credential[] }>("credentials");
      const active = files.filter((f) => f.provider === "codex" && !f.disabled && f.status !== "disabled");
      const activeKeys = new Set<string>();
      // All accounts share a deadline. A slow lookup must not prevent the
      // remaining accounts from starting before it expires.
      const results = await Promise.all(active.map((file) => lookup(file, activeKeys, version, call)));
      for (const key of accountCache.keys()) if (!activeKeys.has(key)) accountCache.delete(key);
      return results;
    },
    async refresh() {
      const call = await session(AbortSignal.timeout(40000));
      const result = await call<RefreshResponse>("models/refresh", {});
      if (
        result.ok !== true ||
        !result.catalogs?.catalog?.refreshed ||
        !result.catalogs?.["codex-catalog"]?.refreshed
      )
        throw Error("Catalog refresh incomplete");
    },
  };
}
