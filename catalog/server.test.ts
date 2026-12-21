import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatalogService } from "./server.ts";
import { management } from "./management.ts";
import { minute } from "./sources.ts";
import { sampleCatalog } from "./fixtures.ts";

import type { CPA, AccountModels, Catalog, ClaudeSource, ClientCatalog, PublicRequest } from "./types.ts";
import { initialVersion, parseRelease, stableVersion } from "./version.ts";
const dirs: string[] = [];
const start = Date.UTC(2026, 11, 1);
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const claude = { id: "claude-test", name: "Test", limit: { context: 1000, output: 100 } };
const template = {
  slug: "gpt-example",
  display_name: "Example",
  description: "Template",
  base_instructions: "Example",
  visibility: "list",
  minimal_client_version: "0.179.0",
  context_window: 100,
  max_context_window: 200,
  priority: 1,
  default_reasoning_level: "high",
  supported_reasoning_levels: [{ effort: "high" }],
  available_in_plans: ["plus"],
};

interface Replies {
  "models.json": Catalog;
  "codex_client_models.json": ClientCatalog;
  "api.json": ClaudeSource & { otherProvider?: unknown };
  "web-search-tool.md": string | null;
  latest: { name: string; version: string } | null;
}

async function fixture(customCPA?: CPA) {
  const dir = await mkdtemp(join(tmpdir(), "catalog-"));
  dirs.push(dir);
  const overridesPath = dir + "/overrides.json";
  await Bun.write(overridesPath, '{"claude":[]}');
  const upstream = sampleCatalog();
  const replies: Replies = {
    latest: { name: "@openai/codex", version: initialVersion },
    "models.json": upstream,
    "codex_client_models.json": { models: [template] },
    "api.json": { anthropic: { models: { [claude.id]: claude } } },
    "web-search-tool.md": "---\nfeatureMetadata:\n  supportedModels:\n    - claude-test\n---\n",
  };
  const env = {
    refreshes: 0,
    retries: 0,
    accounts: [] as AccountModels[] | null,
    calls: [] as { key: string; tag?: string }[],
    versions: [] as string[],
    rejected: "",
    replies,
    dir,
    overridesPath,
    app: new CatalogService({ dir, overridesPath }),
    async restart() {
      this.app = new CatalogService({ dir, overridesPath, cpa: customCPA ?? cpa, request });
      await this.app.restore();
    },
    tick(offset: number) {
      return this.app.tick(start + offset * minute);
    },
    get(file: string, options?: RequestInit) {
      return this.app.respond(new Request("http://test/" + file, options));
    },
    general() {
      return this.get("models.json").json() as Promise<Catalog>;
    },
  };
  const request: PublicRequest = async (url, options) => {
    const key = url.split("/").at(-1) as keyof Replies;
    const value = replies[key];
    const etag = '"' + Bun.hash(JSON.stringify(value)).toString() + '"';
    const tag = options.headers["If-None-Match"];
    env.calls.push({ key, tag });
    if (value === null) return new Response(null, { status: 503 });
    if (tag === etag) return new Response(null, { status: 304 });
    return new Response(typeof value === "string" ? value : JSON.stringify(value), { headers: { etag } });
  };
  const cpa = {
    async refresh() {
      env.refreshes++;
      if (env.retries > 0) {
        env.retries--;
        throw Error("unreachable");
      }
    },
    async discover(version: string) {
      env.versions.push(version);
      if (env.rejected === version) throw Error("version rejected");
      if (!env.accounts) throw Error("account unavailable");
      return env.accounts;
    },
  };
  await env.restart();
  return env;
}

test("conditional polling follows per-source intervals, avoids republishing and survives restart", async () => {
  const e = await fixture();
  expect(e.get("models.json").status).toBe(503);
  await e.tick(0);
  expect(e.refreshes).toBe(1);
  expect(e.calls).toHaveLength(5);
  const modified = (await stat(e.dir + "/models.json")).mtimeMs;
  e.calls.length = 0;
  await e.tick(1);
  expect(e.calls).toHaveLength(0);
  await e.tick(2);
  expect(e.calls.map((c) => c.key)).toEqual(["api.json"]);
  expect(e.calls[0].tag).toBeTruthy();
  await e.tick(4);
  await e.tick(5);
  expect(e.calls.map((c) => c.key)).toEqual([
    "api.json",
    "api.json",
    "models.json",
    "codex_client_models.json",
    "latest",
  ]);
  expect(e.app.status().sources.upstream.state).toBe("not_modified");
  expect(e.refreshes).toBe(1);
  await e.restart();
  e.calls.length = 0;
  await e.tick(6);
  expect(e.calls.every((c) => !!c.tag)).toBe(true);
  expect(e.refreshes).toBe(1);
  expect((await stat(e.dir + "/models.json")).mtimeMs).toBe(modified);
});

test("new model checks search support immediately, upstream takes over and irrelevant metadata causes no reload", async () => {
  const e = await fixture();
  await e.tick(0);
  e.replies["api.json"].otherProvider = { changed: true };
  await e.tick(2);
  expect(e.refreshes).toBe(1);
  const id = "claude-new";
  e.replies["api.json"].anthropic.models[id] = { ...claude, id };
  e.replies["web-search-tool.md"] += "Example";
  e.replies["web-search-tool.md"] = e.replies["web-search-tool.md"]!.replace(
    "claude-test",
    "claude-test\n    - claude-new",
  );
  await e.tick(4);
  expect(e.refreshes).toBe(2);
  expect((await e.general()).claude.at(-1)?.native_capabilities?.web_search).toBe(true);
  const official = { id, display_name: "Official" };
  e.replies["models.json"].claude.push(official);
  await e.tick(5);
  expect((await e.general()).claude.filter((m) => m.id === id)).toEqual([official]);
  expect(e.refreshes).toBe(3);
});

test("a failed source retains its last good data while other sources advance", async () => {
  const e = await fixture();
  await e.tick(0);
  e.replies["api.json"] = { anthropic: { models: { invalid: { id: "claude-bad" } } } };
  e.replies["models.json"].gemini.push({ id: "new" });
  e.replies["codex_client_models.json"] = { models: [] };
  e.replies["web-search-tool.md"] = null;
  await e.tick(360);
  const current = await e.general();
  expect(current.gemini.at(-1)?.id).toBe("new");
  expect(current.claude.at(-1)?.native_capabilities?.web_search).toBe(true);
  expect(((await e.get("codex_client_models.json").json()) as ClientCatalog).models).toEqual([template]);
  expect(((await e.get("health").json()) as { degraded: boolean }).degraded).toBe(true);
  await e.restart();
  for (const key of Object.keys(e.replies)) Reflect.set(e.replies, key, null);
  await e.tick(361);
  expect(await e.general()).toEqual(current);
  expect(e.refreshes).toBe(2);
});

test("failed refresh is retried after one minute even across a restart", async () => {
  const e = await fixture();
  e.retries = 2;
  await e.tick(0);
  expect(e.app.pending).toBe(true);
  await e.tick(0.5);
  expect(e.refreshes).toBe(1);
  await e.tick(1);
  expect(e.refreshes).toBe(2);
  await e.restart();
  await e.tick(2);
  expect(e.refreshes).toBe(3);
  expect(e.app.pending).toBe(false);
  await e.tick(3);
  expect(e.refreshes).toBe(3);
});

test("client-only changes, discovery, transient failures and revoked accounts", async () => {
  const e = await fixture();
  await e.tick(0);
  e.replies["codex_client_models.json"].models[0] = { ...template, description: "Updated" };
  await e.tick(5);
  expect(e.refreshes).toBe(2);
  e.accounts = [{ plan: "plus", models: [{ ...template, slug: "gpt-new" }] }];
  await e.tick(10);
  expect(e.app.status().additions["codex-plus"]).toEqual(["gpt-new"]);
  expect(((await e.get("codex_client_models.json").json()) as ClientCatalog).models.at(-1)?.slug).toBe(
    "gpt-new",
  );
  expect(e.refreshes).toBe(3);
  expect((await readdir(e.dir)).includes("source-accounts.json")).toBe(false);
  e.accounts = null;
  await e.tick(15);
  expect(e.refreshes).toBe(3);
  await e.tick(190);
  expect(e.app.status().additions.client).toEqual([]);
  expect(e.refreshes).toBe(4);
  e.accounts = [{ plan: "plus", models: [template] }];
  await e.tick(191);
  expect(e.app.status().additions["codex-plus"]).toEqual(["gpt-example"]);
  e.accounts = [];
  await e.tick(196);
  expect(e.app.status().additions["codex-plus"]).toBeUndefined();
});

test("private state and writes are inaccessible, clients can revalidate both catalogs", async () => {
  const e = await fixture();
  await e.tick(0);
  for (const path of ["models.json", "codex_client_models.json"]) {
    const etag = e.get(path).headers.get("etag");
    expect(e.get(path, { headers: { "If-None-Match": "W/" + etag } }).status).toBe(304);
    expect(await e.get(path, { method: "HEAD" }).text()).toBe("");
  }
  expect(e.get("source-codex.json").status).toBe(404);
  expect(e.get("models.json", { method: "POST" }).status).toBe(405);
  expect(await e.get("status").text()).not.toContain("base_instructions");
});

test("cold start serves the general catalog and manual overrides during a discovery outage", async () => {
  const e = await fixture();
  Reflect.set(e.replies, "codex_client_models.json", null);
  Reflect.set(e.replies, "api.json", null);
  await Bun.write(
    e.overridesPath,
    JSON.stringify({
      claude: [
        {
          id: "claude-manual",
          display_name: "Manual",
          context_length: 123,
          max_completion_tokens: 12,
        },
      ],
    }),
  );
  await e.tick(0);
  expect(e.get("models.json").status).toBe(200);
  expect((await e.general()).claude.at(-1)?.id).toBe("claude-manual");
  expect(e.get("codex_client_models.json").status).toBe(503);
  expect(e.refreshes).toBe(0);
  e.replies["codex_client_models.json"] = { models: [template] };
  await e.tick(1);
  expect(e.get("codex_client_models.json").status).toBe(200);
  expect(e.refreshes).toBe(1);
});

test("adopts a new stable Codex version on its first poll, persists it, and ignores stale versions", async () => {
  const e = await fixture();
  e.accounts = [{ plan: "plus", models: [template] }];
  await e.tick(0);
  const before = e.app.status().lastCatalogChange;
  e.replies.latest = { name: "@openai/codex", version: "0.180.0" };
  await e.tick(5);
  expect(e.versions).toEqual([initialVersion, "0.180.0"]);
  expect(e.app.status().codexVersion).toEqual({ active: "0.180.0", latest: "0.180.0", fallback: false });
  expect(e.app.status().lastCatalogChange).toBe(before);
  expect(e.refreshes).toBe(1);
  await e.restart();
  e.replies.latest = null;
  await e.tick(6);
  expect(e.versions.at(-1)).toBe("0.180.0");
  expect(e.app.status().codexVersion?.fallback).toBe(true);
  e.replies.latest = { name: "@openai/codex", version: "0.99.0" };
  await e.tick(7);
  expect(e.versions.at(-1)).toBe("0.180.0");
  expect(e.app.status().codexVersion?.active).toBe("0.180.0");
  expect(e.refreshes).toBe(1);
});

test("rejected client version falls back immediately, then upgrades and publishes a new model on retry", async () => {
  const e = await fixture();
  e.accounts = [{ plan: "plus", models: [template] }];
  await e.tick(0);
  e.replies.latest = { name: "@openai/codex", version: "1.0.0" };
  e.rejected = "1.0.0";
  await e.tick(5);
  expect(e.versions).toEqual([initialVersion, "1.0.0", initialVersion]);
  expect(e.app.status().codexVersion).toEqual({ active: initialVersion, latest: "1.0.0", fallback: true });
  expect(e.refreshes).toBe(1);
  e.accounts = [{ plan: "plus", models: [template, { ...template, slug: "gpt-new-version" }] }];
  e.rejected = "";
  await e.tick(10);
  expect(e.app.status().codexVersion?.active).toBe("1.0.0");
  expect(e.app.status().codexVersion?.fallback).toBe(false);
  expect(e.app.status().additions.client).toEqual(["gpt-new-version"]);
  expect(e.refreshes).toBe(2);
});

test("invalid metadata cannot supply a client version and a recovered registry triggers discovery", async () => {
  const e = await fixture();
  e.accounts = [{ plan: "plus", models: [template] }];
  e.replies.latest = { name: "other", version: "3.0.0" };
  await e.tick(0);
  expect(e.versions).toEqual([initialVersion]);
  expect(e.app.status().sources.codexVersion.state).toBe("error");
  e.replies.latest = { name: "@openai/codex", version: "0.181.1" };
  await e.tick(1);
  expect(e.versions).toEqual([initialVersion, "0.181.1"]);
  expect(e.refreshes).toBe(1);
  for (const invalid of [
    "0.182.0-alpha.1",
    "v0.190.0",
    "0.190.01",
    "0.190.0\r\nInjected",
    "1.2",
    "999999999999.0.0",
    undefined,
    5,
  ]) {
    expect(() => stableVersion(invalid)).toThrow();
  }
  expect(() => parseRelease('{"version":"9.0.0"}')).toThrow();
});

test("no CPA credentials means no version or account lookup", async () => {
  const e = await fixture();
  const seen: string[] = [];
  const app = new CatalogService({
    dir: e.dir,
    overridesPath: e.overridesPath,
    request: async (url) => {
      seen.push(url);
      return new Response(null, { status: 503 });
    },
  });
  await app.restore();
  await app.tick(start);
  expect(seen.some((url) => url.includes("npmjs.org"))).toBe(false);
  expect(app.status().codexVersion).toBeNull();
});

test("management rejection suppresses version fallback and refresh while public checks continue", async () => {
  let calls = 0;
  let key = "old";
  const cpa = management(
    "https://example.test",
    () => key,
    async (url, options) => {
      calls++;
      if (options.headers.Authorization === "Bearer old") return new Response(null, { status: 401 });
      if (url.pathname.endsWith("/credentials")) return Response.json({ files: [] });
      return Response.json({
        ok: true,
        catalogs: { catalog: { refreshed: true }, "codex-catalog": { refreshed: true } },
      });
    },
  );
  const e = await fixture(cpa);
  e.replies.latest = { name: "@openai/codex", version: "0.199.0" };
  for (let i = 0; i <= 30; i++) await e.tick(i);
  expect(calls).toBe(1);
  expect(e.app.status().cpa).toMatchObject({ authenticationRejected: true, refreshPending: true });
  expect(e.app.status().codexVersion?.fallback).toBe(false);
  expect(e.app.status().ready).toBe(true);
  expect(e.app.status().sources.anthropic.state).toBe("not_modified");
  key = "new";
  await e.tick(31);
  expect(calls).toBe(3);
  expect(e.app.status().cpa).toMatchObject({ authenticationRejected: false, refreshPending: false });
});

test("an account failure is reported as degraded without exposing the account", async () => {
  const e = await fixture();
  e.accounts = [{ plan: "promax", models: [], failed: true }];
  await e.tick(0);
  expect(e.app.status().cpa.failedAccounts).toBe(1);
  expect(await e.get("health").json()).toMatchObject({ degraded: true });
  expect(await e.get("status").text()).not.toContain("promax");
});

test("public catalogs are served while account discovery is still waiting", async () => {
  const result = Promise.withResolvers<AccountModels[]>();
  let reloads = 0;
  const e = await fixture({
    discover: () => result.promise,
    async refresh() {
      reloads++;
    },
  });
  const pending = e.tick(0);
  try {
    const deadline = Date.now() + 2000;
    while (!e.app.status().codexReady && Date.now() < deadline) await Bun.sleep(10);
    expect(e.get("models.json").status).toBe(200);
    expect(e.get("codex_client_models.json").status).toBe(200);
    expect(reloads).toBe(0);
  } finally {
    result.resolve([{ plan: "plus", models: [{ ...template, slug: "gpt-new" }] }]);
    await pending;
  }
  expect(e.app.status().additions.client).toEqual(["gpt-new"]);
  expect(reloads).toBe(1);
});

test("temporary errors keep the last confirmed models per account through version changes", async () => {
  let now = start,
    reloads = 0,
    result = 200,
    credentialsDown = false;
  const cpa = management(
    "https://cpa.test",
    () => "fixture",
    async (url, options) => {
      if (url.pathname.endsWith("/credentials")) {
        if (credentialsDown) return new Response(null, { status: 503 });
        return Response.json({
          files: ["one", "two"].map((id) => ({
            provider: "codex",
            auth_index: id,
            id_token: { plan_type: "plus", chatgpt_account_id: id },
          })),
        });
      }
      if (url.pathname.endsWith("/models/refresh")) {
        reloads++;
        return Response.json({
          ok: true,
          catalogs: { catalog: { refreshed: true }, "codex-catalog": { refreshed: true } },
        });
      }
      const req = JSON.parse(options.body!);
      if (req.auth_index === "two" && result !== 200) return Response.json({ status_code: result });
      return Response.json({
        status_code: 200,
        header: { Etag: ["model-list"] },
        body: JSON.stringify({ models: [{ ...template, slug: "gpt-available" }] }),
      });
    },
    () => now,
  );
  const e = await fixture(cpa);
  async function tick(offset: number) {
    now = start + offset * minute;
    await e.tick(offset);
  }
  await tick(0);
  expect(e.app.status().additions.client).toEqual(["gpt-available"]);
  result = 503;
  e.replies.latest = { name: "@openai/codex", version: "0.187.0" };
  await tick(5);
  expect(e.app.status().codexVersion?.active).toBe("0.187.0");
  expect(e.app.status().cpa.failedAccounts).toBe(1);
  expect(e.app.status().additions["codex-plus"]).toEqual(["gpt-available"]);
  expect(e.app.status().additions.client).toEqual(["gpt-available"]);
  expect(reloads).toBe(1);
  result = 200;
  await tick(10);
  expect(e.app.status().cpa.failedAccounts).toBe(0);
  expect(reloads).toBe(1);
  result = 429;
  await tick(15);
  await tick(189);
  expect(e.app.status().additions.client).toEqual(["gpt-available"]);
  credentialsDown = true;
  await tick(190);
  expect(e.app.status().additions.client).toEqual([]);
  expect(reloads).toBe(2);
  credentialsDown = false;
  result = 200;
  await tick(195);
  expect(e.app.status().additions.client).toEqual(["gpt-available"]);
  result = 401;
  await tick(200);
  expect(e.app.status().additions.client).toEqual([]);
  expect(e.app.status().cpa.authenticationRejected).toBe(false);
});

test("a hung Plus account cannot starve a later Pro account on cold start or after expiry", async () => {
  let now = start;
  let reloads = 0;
  let firstStarted = Promise.withResolvers<void>();
  let deadline = Promise.withResolvers<void>();
  let expired = false;
  const attempts: string[] = [];
  const cpa = management(
    "https://cpa.test",
    () => "fixture",
    async (url, options) => {
      if (url.pathname.endsWith("/credentials")) {
        return Response.json({
          files: ["a", "b", "c", "d"].map((id) => ({
            provider: "codex",
            auth_index: id,
            id_token: { plan_type: id === "d" ? "pro" : "plus", chatgpt_account_id: id },
          })),
        });
      }
      if (url.pathname.endsWith("/models/refresh")) {
        reloads++;
        return Response.json({
          ok: true,
          catalogs: { catalog: { refreshed: true }, "codex-catalog": { refreshed: true } },
        });
      }
      const id = JSON.parse(options.body!).auth_index;
      if (expired) throw new DOMException("Deadline expired", "TimeoutError");
      attempts.push(id);
      if (id === "a") {
        firstStarted.resolve();
        await deadline.promise;
        throw new DOMException("Lookup timed out", "TimeoutError");
      }
      const plan = id === "d" ? "pro" : "plus";
      const model = { ...template, slug: "gpt-" + plan, available_in_plans: [plan] };
      return Response.json({ status_code: 200, body: JSON.stringify({ models: [model] }) });
    },
    () => now,
  );
  const e = await fixture(cpa);
  for (const offset of [0, 181]) {
    now = start + offset * minute;
    attempts.length = 0;
    firstStarted = Promise.withResolvers<void>();
    deadline = Promise.withResolvers<void>();
    expired = false;
    const pass = e.tick(offset);
    await firstStarted.promise;
    // Let ready requests start before expiring the shared deadline.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expired = true;
    deadline.resolve();
    await pass;
    expect(attempts.sort()).toEqual(["a", "b", "c", "d"]);
    expect(e.app.status().cpa.failedAccounts).toBe(1);
    expect(e.app.status().additions["codex-pro"]).toEqual(["gpt-pro"]);
    expect(e.app.status().additions["codex-plus"]).toBeUndefined();
    expect(e.app.status().additions.client).toEqual(["gpt-pro"]);
    expect(reloads).toBe(1);
  }
});
