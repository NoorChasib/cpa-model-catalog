import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generate, validate, webSearchModels } from "./models.ts";
import { publish } from "./server.ts";
import { sampleCatalog } from "./fixtures.ts";
import patches from "./overrides.json";

const base = sampleCatalog();
base.claude = [{ id: "claude-haiku-4-5-20251001" }];

const id = "claude-test-9";
const model = {
  id,
  name: "Test",
  release_date: "2026-12-21",
  limit: { context: 1000000, output: 128000 },
  modalities: { input: ["text", "image", "pdf"], output: ["text"] },
  reasoning_options: [{ type: "effort", values: ["high", "max"] }],
};
const source = { anthropic: { models: { [id]: model } } };
const overrides = { claude: [{ id, thinking: { dynamic_allowed: true } }] };

test("translates metadata and preserves upstream sections and effort levels", () => {
  const result = generate(base, source, overrides);
  expect(result.claude.slice(0, -1)).toEqual(base.claude);
  expect(result["codex-pro"]).toEqual(base["codex-pro"]);
  expect(result.claude.at(-1)).toEqual({
    id,
    object: "model",
    type: "claude",
    owned_by: "anthropic",
    display_name: "Test",
    created: 1797811200,
    context_length: 1000000,
    max_completion_tokens: 128000,
    supportedInputModalities: ["text", "image"],
    supportedOutputModalities: ["text"],
    thinking: { dynamic_allowed: true, levels: ["high", "max"] },
  });
});

test("official entries replace supplements, even with an override", () => {
  const official = { ...base, claude: [...base.claude, { id, display_name: "Official" }] };
  expect(generate(official, source, overrides)).toEqual(official);
});

test("ignores retired models and dated aliases, allows explicit manual additions", () => {
  const discovery = {
    anthropic: {
      models: {
        old: { ...model, status: "retired" },
        alias: { ...model, id: "claude-haiku-4-5" },
      },
    },
  };
  const patch = { id: "claude-new", display_name: "New", context_length: 1000, max_completion_tokens: 100 };
  const result = generate(base, discovery, { claude: [patch] });
  expect(result.claude.length).toBe(base.claude.length + 1);
  expect(result.claude.at(-1)).toMatchObject({ ...patch, type: "claude" });
});

test("rejects empty sources, partial catalogs, duplicate IDs and bad limits", () => {
  expect(() => generate(base, { anthropic: { models: {} } }, overrides)).toThrow();
  expect(() => validate({ ...base, gemini: [] })).toThrow();
  expect(() => validate({ ...base, claude: [...base.claude, base.claude[0]] })).toThrow();
  expect(() =>
    generate(base, { anthropic: { models: { bad: { ...model, limit: {} } } } }, overrides),
  ).toThrow();
});

test("an invalid publication leaves the persisted catalog intact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "catalog-"));
  try {
    await publish(dir, base);
    await expect(publish(dir, {})).rejects.toThrow();
    expect(JSON.parse(await readFile(join(dir, "models.json"), "utf8"))).toEqual(base);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("adds web search only for exact documented IDs", () => {
  const ids = webSearchModels("---\nfeatureMetadata:\n  supportedModels:\n    - claude-test-9\n---\n");
  const other = { ...model, id: id + "-1" };
  const result = generate(base, { anthropic: { models: { model, other } } }, overrides, ids);
  expect(result.claude.at(-2)!.native_capabilities).toEqual({ web_search: true });
  expect(result.claude.at(-1)!.native_capabilities).toBeUndefined();
  expect(() => webSearchModels("not metadata")).toThrow();
});

test("5.6 follows CPA key order and yields completely to the official entry", () => {
  // Match the field order of CPA's upstream Opus 5.5 definition.
  const fields = [
    "id",
    "native_capabilities",
    "object",
    "created",
    "owned_by",
    "type",
    "display_name",
    "description",
    "context_length",
    "max_completion_tokens",
    "thinking",
    "supportedInputModalities",
    "supportedOutputModalities",
  ];
  const thinkingFields = ["zero_allowed", "dynamic_allowed", "levels"];
  expect(patches.claude.map((m) => m.id)).toContain("claude-opus-5-6");
  expect(patches.claude.map((m) => m.id)).toContain("claude-sonnet-5-6");
  for (const { id } of patches.claude.filter((m) => m.id.endsWith("-5-6"))) {
    const discovery = { anthropic: { models: { [id]: { ...model, id, description: "Example" } } } };
    const generated = JSON.parse(JSON.stringify(generate(base, discovery, patches))).claude.at(-1);
    expect(Object.keys(generated)).toEqual(fields);
    expect(Object.keys(generated.thinking)).toEqual(thinkingFields);
    expect(generated.native_capabilities.web_search).toBe(true);
    const upstream = { ...base, claude: [...base.claude, { id, display_name: "Official" }] };
    expect(generate(upstream, discovery, patches, new Set([id]))).toEqual(upstream);
  }
});
