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

  async function call<T>(path: string, data?: object): Promise<T> {
    const key = (await readKey()).trim();
    if (!key) throw Error("Missing CPA key");
    const hash = Bun.CryptoHasher.hash("sha256", key, "hex");
    if (rejectedKeyHash === hash) throw Error("CPA authentication rejected");
    const response = await request(new URL(path, endpoint), {
      method: data ? "POST" : "GET",
      redirect: "error",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: data && JSON.stringify(data),
      signal: AbortSignal.timeout(40000),
    });
    if (response.status === 401 || response.status === 403) {
      rejectedKeyHash = hash;
      console.warn("CPA rejected management access. Check the key and remote access settings.");
      throw Error("CPA authentication rejected");
    }
    if (!response.ok) throw Error("CPA management request failed");
    rejectedKeyHash = undefined;
    return response.json() as Promise<T>;
  }

  const accountCache = new Map<string, { etag?: string; result: AccountModels }>();
  async function lookup(file: Credential, activeKeys: Set<string>, version: string): Promise<AccountModels> {
    const plan = file.id_token?.plan_type?.toLowerCase() ?? "";
    const account = file.id_token?.chatgpt_account_id;
    if (!planSection(plan)) return { plan, models: [] };
    if (!file.auth_index || !account) throw Error("Missing account metadata");
    const cacheKey = [file.auth_index, account, plan, version].join(":");
    activeKeys.add(cacheKey);
    const cached = accountCache.get(cacheKey);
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
        ...(cached?.etag ? { "If-None-Match": cached.etag } : {}),
      },
    });
    if (response.status_code === 304 && cached) return cached.result;
    if (response.status_code !== 200) throw Error("Codex discovery failed");
    const result = { plan, models: accountModels(JSON.parse(response.body), plan) };
    const etag = response.header?.Etag?.[0] || response.header?.ETag?.[0];
    accountCache.set(cacheKey, { etag, result });
    return result;
  }

  return {
    get authenticationRejected() {
      return rejectedKeyHash !== undefined;
    },
    async discover(version) {
      stableVersion(version);
      const { files } = await call<{ files: Credential[] }>("credentials");
      const active = files.filter((f) => f.provider === "codex" && !f.disabled && f.status !== "disabled");
      const activeKeys = new Set<string>();
      const results: AccountModels[] = [];
      for (const file of active) {
        try {
          results.push(await lookup(file, activeKeys, version));
        } catch (error) {
          if (rejectedKeyHash) throw error;
          // Empty evidence blocks only this shared tier. Do not grant the
          // failing account every model reported by its healthy peers.
          results.push({ plan: file.id_token?.plan_type?.toLowerCase() ?? "", models: [], failed: true });
        }
      }
      for (const key of accountCache.keys()) if (!activeKeys.has(key)) accountCache.delete(key);
      return results;
    },
    async refresh() {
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
