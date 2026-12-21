import { expect, test } from "bun:test";
import { accountModels, mergeCodex, planSection, validateClient } from "./codex.ts";
import { management } from "./management.ts";

const template = {
  slug: "gpt-example",
  visibility: "list",
  available_in_plans: ["promax", "plus"],
  display_name: "Example",
  description: "Demo",
  base_instructions: "Template",
  minimal_client_version: "0.178.0",
  context_window: 100000,
  max_context_window: 200000,
  priority: 1,
  default_reasoning_level: "medium",
  supports_search_tool: true,
  supports_reasoning_effort_updates: true,
  input_modalities: ["text", "image"],
  supported_reasoning_levels: [{ effort: "medium" }, { effort: "ultra" }, { effort: "persistent" }],
};
const base = {
  "codex-pro": [{ id: "official" }],
  "codex-free": [{ id: "free" }],
  "codex-plus": [{ id: "plus" }],
};
const client = { models: [{ ...template, slug: "official" }] };
const pro = { plan: "promax", models: accountModels({ models: [template] }, "promax") };

test("a verified discovery adds a client template and only the observed CPA tier", () => {
  const result = mergeCodex(base, client, [pro]);
  expect(result.additions).toEqual({ "codex-pro": ["gpt-example"] });
  expect(result.client.models[1]).toEqual(template);
  expect(result.general["codex-free"]).toEqual(base["codex-free"]);
  expect(result.general["codex-plus"]).toEqual(base["codex-plus"]);
  expect(result.general["codex-pro"][1]).toMatchObject({
    id: "gpt-example",
    context_length: 100000,
    native_capabilities: { web_search: true },
    thinking: { levels: ["medium"], modes: ["ultra", "persistent"] },
    support_configuration_update: true,
  });
  expect(JSON.stringify(result.general)).not.toContain("base_instructions");
  expect(result.general["codex-pro"][1].max_completion_tokens).toBeUndefined();
  expect(planSection("go")).toBe("codex-team");
  expect(planSection("business")).toBe("codex-team");
  expect(planSection("new-plan")).toBeNull();
});

test("requires explicit plan and visibility, excludes restricted models and strips wrapper fields", () => {
  for (const patch of [
    { visibility: "hide" },
    { available_in_plans: null },
    { available_in_plans: ["free"] },
    { allow_only_chatgpt_workspace_executor: true },
    { allow_only_codex_cloud_agent_orchestrator: true },
  ]) {
    expect(accountModels({ models: [{ ...template, ...patch }] }, "promax")).toEqual([]);
  }
  expect(
    accountModels({ models: [{ ...template, account_id: "secret", token: "secret" }] }, "promax"),
  ).toEqual([template]);
  expect(mergeCodex(base, client, []).general).toEqual(base);
});

test("intersection across accounts prevents rolling out an unverified ID to a shared tier", () => {
  for (const plan of ["pro", "promax", "unrecognized"]) {
    const result = mergeCodex(base, client, [pro, { plan, models: [] }]);
    expect(result.general).toEqual(base);
    expect(result.client).toEqual(client);
  }
  const separate = mergeCodex(base, client, [pro, { plan: "plus", models: [] }]);
  expect(separate.general["codex-pro"]).toHaveLength(2);
});

test("CPA wins independently for the client slug and the tier entry", () => {
  const published = { models: [...client.models, { ...template, description: "Upstream" }] };
  const full = { ...base, "codex-pro": [{ id: template.slug, description: "Official" }] };
  const result = mergeCodex(full, published, [pro]);
  expect(result.client).toEqual(published);
  expect(result.general).toEqual(full);
  expect(mergeCodex(base, published, [pro]).general["codex-pro"].at(-1)!.description).toBe("Upstream");
  expect(mergeCodex(base, { models: [{ ...template, visibility: "hide" }] }, [pro]).general).toEqual(base);
});

test("rejects invalid CPA templates, duplicate slugs and invalid reasoning levels", () => {
  expect(validateClient(client)).toBe(client);
  for (const patch of [
    { base_instructions: " " },
    { max_context_window: 50000 },
    { priority: -1 },
    { default_reasoning_level: "other" },
    { supported_reasoning_levels: [{ effort: "a" }, { effort: "a" }] },
    { supports_reasoning_effort_updates: "false" },
  ]) {
    expect(() => validateClient({ models: [{ ...template, ...patch }] })).toThrow();
  }
  expect(() => validateClient({ models: [template, template] })).toThrow();
  expect(() => validateClient({ models: [] })).toThrow();
});

test("uses only CPA token substitution for discovery and scopes validators to the current account", async () => {
  let calls = 0,
    current = "a";
  const cpa = management(
    "http://cpa:8317",
    () => "test-key",
    async (url, options) => {
      expect(url.origin).toBe("http://cpa:8317");
      expect(options.headers.Authorization).toBe("Bearer test-key");
      expect(options.redirect).toBe("error");
      if (url.pathname.endsWith("/credentials")) {
        return Response.json({
          files: [
            { provider: "claude" },
            { provider: "codex", disabled: true },
            {
              provider: "codex",
              auth_index: "index",
              id_token: { plan_type: "promax", chatgpt_account_id: current },
            },
          ],
        });
      }
      if (url.pathname.endsWith("/models/refresh")) {
        return Response.json({
          ok: true,
          catalogs: { catalog: { refreshed: true }, "codex-catalog": { refreshed: true } },
        });
      }
      const body = JSON.parse(options.body!);
      const version = calls === 3 ? "0.180.0" : "0.179.0";
      expect(body.url).toBe("https://chatgpt.com/backend-api/codex/models?client_version=" + version);
      expect(body.header["User-Agent"]).toBe("codex_cli_rs/" + version);
      expect(body.header.Authorization).toBe("Bearer $TOKEN$");
      expect(body.header["ChatGPT-Account-ID"]).toBe(current);
      expect(body.auth_index).toBe("index");
      expect(options.body).not.toContain("test-key");
      calls++;
      if (calls === 2) {
        expect(body.header["If-None-Match"]).toBe("v1");
        return Response.json({ status_code: 304 });
      }
      expect(body.header["If-None-Match"]).toBeUndefined();
      return Response.json({
        status_code: 200,
        header: { Etag: ["v1"] },
        body: JSON.stringify({ models: [template] }),
      });
    },
  );
  expect(await cpa.discover("0.179.0")).toEqual([pro]);
  expect(await cpa.discover("0.179.0")).toEqual([pro]);
  current = "b";
  expect(await cpa.discover("0.179.0")).toEqual([pro]);
  expect(await cpa.discover("0.180.0")).toEqual([pro]);
  expect(calls).toBe(4);
  await cpa.refresh();
});

test("incomplete refresh and upstream errors never count as success", async () => {
  const cpa = management(
    "http://cpa",
    () => "test-key",
    async () => Response.json({ ok: true }),
  );
  await expect(cpa.refresh()).rejects.toThrow();
  await expect(cpa.discover("0.179.0")).rejects.toThrow();
});

test("a conflicting CPA plan restriction wins over account discovery", () => {
  const restricted = { models: [{ ...template, available_in_plans: ["plus"] }] };
  expect(mergeCodex(base, restricted, [pro]).general).toEqual(base);
});

test("prefix paths survive and a rejected management key is not sent again until rotation", async () => {
  for (const code of [401, 403]) {
    let calls = 0;
    let key = "rejected";
    const cpa = management(
      "https://proxy.test/cpa",
      () => key,
      async (url, options) => {
        calls++;
        expect(url.pathname).toBe("/cpa/v8/management/credentials");
        if (options.headers.Authorization === "Bearer rejected") return new Response(null, { status: code });
        return Response.json({ files: [] });
      },
    );
    await expect(cpa.discover("0.181.0")).rejects.toThrow();
    expect(cpa.authenticationRejected).toBe(true);
    for (let i = 0; i < 30; i++) {
      await expect(cpa.discover("0.179.0")).rejects.toThrow();
      await expect(cpa.refresh()).rejects.toThrow();
    }
    expect(calls).toBe(1);
    key = "rotated";
    expect(await cpa.discover("0.181.0")).toEqual([]);
    expect(calls).toBe(2);
    expect(cpa.authenticationRejected).toBe(false);
  }
});

test("one incomplete or unauthorized account blocks only the affected CPA tier", async () => {
  for (const missingId of [true, false]) {
    const cpa = management(
      "https://proxy.test/cpa/",
      () => "key",
      async (url, options) => {
        const accounts = ["promax", "plus", "plus"];
        if (url.pathname === "/cpa/v8/management/credentials")
          return Response.json({
            files: accounts.map((plan, i) => ({
              provider: "codex",
              auth_index: String(i),
              id_token: {
                plan_type: plan,
                chatgpt_account_id: missingId && i === 1 ? undefined : "account-" + i,
              },
            })),
          });
        expect(url.pathname).toBe("/cpa/v8/management/requests/api-call");
        const body = JSON.parse(options.body!);
        if (body.auth_index === "1") return Response.json({ status_code: 401 });
        return Response.json({ status_code: 200, body: JSON.stringify({ models: [template] }) });
      },
    );
    const accounts = await cpa.discover("0.181.0");
    expect(accounts.filter((account) => account.failed)).toHaveLength(1);
    expect(cpa.authenticationRejected).toBe(false);
    const result = mergeCodex(base, client, accounts);
    expect(result.additions).toEqual({ "codex-pro": ["gpt-example"] });
    expect(result.general["codex-plus"]).toEqual(base["codex-plus"]);
  }
});

test("all nine lookups start together with the key accepted by the credentials request", async () => {
  let reads = 0;
  const seen = new Set<string>();
  const release = Promise.withResolvers<void>();
  const credentials = Promise.withResolvers<void>();
  const cpa = management(
    "https://cpa.test",
    () => "fixture-" + ++reads,
    async (url, options) => {
      if (url.pathname.endsWith("/credentials")) {
        credentials.resolve();
        return Response.json({
          files: Array.from({ length: 9 }, (_, index) => ({
            provider: "codex",
            auth_index: String(index),
            id_token: { plan_type: "plus", chatgpt_account_id: "test-" + index },
          })),
        });
      }
      if (options.headers.Authorization !== "Bearer fixture-1") return new Response(null, { status: 403 });
      seen.add(JSON.parse(options.body!).auth_index);
      await release.promise;
      return Response.json({ status_code: 200, body: JSON.stringify({ models: [template] }) });
    },
  );
  const pass = cpa.discover("0.179.0");
  await credentials.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  const started = seen.size;
  release.resolve();
  const results = await pass;
  expect(started).toBe(9);
  expect(reads).toBe(1);
  expect(results).toHaveLength(9);
  expect(results.every((result) => !result.failed && result.models.length === 1)).toBe(true);
});
