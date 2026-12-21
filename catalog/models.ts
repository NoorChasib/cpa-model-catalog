import type { Catalog, Model, Overrides, ClaudeSource, ClaudeSourceModel } from "./types.ts";

const required =
  "claude gemini vertex aistudio codex-free codex-team codex-plus codex-pro copilot kimi antigravity xai meta google-ultra".split(
    " ",
  );
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const validId = (id: unknown) => typeof id === "string" && /^claude-[a-z0-9.-]+$/.test(id);

export function validate(catalog: Catalog) {
  for (const section of required) {
    if (!catalog[section]?.length) throw Error("Missing section: " + section);
  }
  for (const [section, models] of Object.entries(catalog)) {
    if (!Array.isArray(models)) throw Error("Invalid section: " + section);
    const ids = new Set();
    for (const model of models) {
      if (typeof model?.id !== "string" || !model.id.trim() || ids.has(model.id.trim()))
        throw Error("Invalid or duplicate ID in " + section);
      ids.add(model.id.trim());
    }
  }
  return catalog;
}

function convert(model: ClaudeSourceModel): Model {
  const { id, name, limit, modalities, release_date, reasoning_options } = model;
  if (!validId(id) || !name?.trim() || !positive(limit?.context) || !positive(limit.output))
    throw Error("Invalid Claude metadata");
  const created = Date.parse(release_date ?? "") / 1000;
  const levels = reasoning_options
    ?.find((o) => o.type === "effort")
    ?.values?.filter((level) => ["low", "medium", "high", "xhigh", "max"].includes(level));
  const result: Model = {
    id,
    display_name: name,
    description: model.description,
    context_length: limit.context,
    max_completion_tokens: limit.output,
    supportedInputModalities: modalities?.input?.filter((x) => ["text", "image"].includes(x)),
    supportedOutputModalities: modalities?.output?.filter((x) => x === "text"),
  };
  if (positive(created)) result.created = created;
  if (levels?.length) result.thinking = { levels };
  return result;
}

// Preserve CPA's field order for additions without rewriting upstream entries.
function claudeEntry(model: Model): Model {
  const {
    id,
    native_capabilities,
    created,
    display_name,
    description,
    context_length,
    max_completion_tokens,
    thinking,
    supportedInputModalities,
    supportedOutputModalities,
    object,
    owned_by,
    type,
    ...other
  } = model;
  return {
    id,
    native_capabilities,
    object: "model",
    created,
    owned_by: "anthropic",
    type: "claude",
    display_name,
    description,
    context_length,
    max_completion_tokens,
    thinking: thinking && {
      zero_allowed: thinking.zero_allowed,
      dynamic_allowed: thinking.dynamic_allowed,
      ...thinking,
    },
    supportedInputModalities,
    supportedOutputModalities,
    ...other,
  };
}

export function webSearchModels(markdown: string): Set<string> {
  const metadata = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(markdown);
  const meta =
    metadata && (Bun.YAML.parse(metadata[1]) as { featureMetadata?: { supportedModels?: unknown } });
  const ids = meta?.featureMetadata?.supportedModels;
  if (!Array.isArray(ids) || !ids.some(validId)) throw Error("Missing web search model list");
  return new Set(ids.filter(validId));
}

export function validateClaudeSource(source: ClaudeSource) {
  const models = Object.values(source.anthropic.models);
  if (!models.some((m) => validId(m.id))) throw Error("Missing Claude data");
  for (const model of models) {
    if (!["deprecated", "retired"].includes(model.status ?? "")) convert(model);
  }
}

export function generate(
  base: Catalog,
  source: ClaudeSource | undefined,
  overrides: Overrides,
  searchIds = new Set<string>(),
): Catalog {
  validate(base);
  const models = source ? Object.values(source.anthropic.models) : [];
  if ((source && !models.some((m) => validId(m.id))) || !Array.isArray(overrides.claude))
    throw Error("Missing Claude data");
  const official = new Set(base.claude.map((m) => m.id));
  const extra = new Map<string, Model>();
  for (const model of models) {
    if (official.has(model.id) || ["deprecated", "retired"].includes(model.status ?? "")) continue;
    // Avoid adding undated aliases for snapshots already listed by CPA.
    if (
      base.claude.some(
        (m) => m.id.startsWith(model.id + "-") && /^\d{8}$/.test(m.id.slice(model.id.length + 1)),
      )
    )
      continue;
    const entry = convert(model);
    if (searchIds.has(model.id)) entry.native_capabilities = { web_search: true };
    extra.set(model.id, entry);
  }
  const seen = new Set();
  for (const patch of overrides.claude) {
    if (!validId(patch.id) || seen.has(patch.id)) throw Error("Invalid Claude override");
    seen.add(patch.id);
    if (official.has(patch.id)) continue;
    const model = extra.get(patch.id);
    const merged = { ...model, ...patch };
    if (patch.thinking) merged.thinking = { ...model?.thinking, ...patch.thinking };
    // A capability-only patch cannot introduce a model on its own.
    if (!model && !patch.display_name && (patch.thinking || patch.native_capabilities)) continue;
    if (
      !merged.display_name?.trim() ||
      !positive(merged.context_length) ||
      !positive(merged.max_completion_tokens)
    )
      throw Error("Incomplete override: " + patch.id);
    extra.set(patch.id, merged);
  }
  const additions = [...extra.values()].sort((a, b) => a.id.localeCompare(b.id)).map(claudeEntry);
  return validate({ ...base, claude: [...base.claude, ...additions] });
}
