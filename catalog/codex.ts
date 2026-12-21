import type { AccountModels, Catalog, ClientCatalog, ClientTemplate, Model } from "./types.ts";

// Mirrors CPA v8's sdk/cliproxy/modelcatalog.ParseCodexClientModels.
const requiredStrings = [
  "slug",
  "display_name",
  "description",
  "base_instructions",
  "minimal_client_version",
  "visibility",
  "default_reasoning_level",
];
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

export function validateClient(input: unknown): ClientCatalog {
  const catalog = input as ClientCatalog;
  if (!Array.isArray(catalog?.models) || !catalog.models.length) throw Error("Empty Codex client catalog");
  const seen = new Set();
  for (const m of catalog.models) {
    if (
      !m ||
      !requiredStrings.every((key) => nonempty(m[key])) ||
      seen.has(m.slug.trim()) ||
      !Number.isSafeInteger(m.context_window) ||
      m.context_window < 1 ||
      !Number.isSafeInteger(m.max_context_window) ||
      m.context_window > m.max_context_window ||
      !Number.isSafeInteger(m.priority) ||
      m.priority < 0 ||
      ("supports_reasoning_effort_updates" in m &&
        typeof m.supports_reasoning_effort_updates !== "boolean") ||
      !Array.isArray(m.supported_reasoning_levels)
    )
      throw Error("Invalid Codex client template");
    seen.add(m.slug.trim());
    const levels = m.supported_reasoning_levels.map((level) => level?.effort?.trim());
    if (
      !levels.every(nonempty) ||
      new Set(levels).size !== levels.length ||
      !levels.includes(m.default_reasoning_level.trim())
    )
      throw Error("Invalid Codex effort levels");
  }
  return catalog;
}

// CPA uses the same list for multiple plans. Never treat an unknown plan as proof of access.
export function planSection(plan: string) {
  if (plan === "free") return "codex-free";
  if (plan === "plus") return "codex-plus";
  if (["go", "business", "team"].includes(plan)) return "codex-team";
  if (["pro", "promax", "prolite", "enterprise", "edu"].includes(plan)) return "codex-pro";
  return null;
}

function available(model: ClientTemplate, plan: string) {
  return (
    model.visibility === "list" &&
    Array.isArray(model.available_in_plans) &&
    model.available_in_plans.includes(plan) &&
    /^[a-z0-9][a-z0-9._-]*$/.test(model.slug) &&
    !model.allow_only_codex_cloud_agent_orchestrator &&
    !model.allow_only_chatgpt_workspace_executor
  );
}

// Retain only public model-template fields. The management response, account IDs,
// request headers, and any account-specific wrapper fields never enter the catalog.
const templateFields = [
  ...requiredStrings,
  "context_window",
  "max_context_window",
  "priority",
  "supported_reasoning_levels",
  "available_in_plans",
  "supports_search_tool",
  "input_modalities",
  "max_output_tokens",
  "supports_reasoning_effort_updates",
  "use_responses_lite",
  "model_messages",
  "tool_mode",
  "prefer_websockets",
  "support_verbosity",
  "default_verbosity",
  "apply_patch_tool_type",
  "web_search_tool_type",
  "supports_image_detail_original",
  "truncation_policy",
  "supports_parallel_tool_calls",
  "multi_agent_version",
  "multi_agent_reasoning_effort",
  "multi_agent_tools_in_code_mode",
  "code_mode_all_tools_schema",
  "include_skills_usage_instructions",
  "include_apps_usage_instructions",
  "include_plugin_usage_instructions",
  "guardian",
  "node_repl_auto_review_required",
  "node_repl_disabled",
  "requires_sandboxed_review",
  "auto_review_model_override",
  "model_specialty",
  "auto_compact_token_limit",
  "comp_hash",
  "default_reasoning_summary",
  "shell_type",
  "supported_in_api",
  "experimental_supported_tools",
  "deferred_message_user_tools",
  "supports_experimental_context",
  "default_service_tier",
  "service_tiers",
  "additional_speed_tiers",
  "supports_reasoning_summary_parameter",
  "supports_reasoning_summaries",
  "skill_catalog_layout",
  "pathless_host_skills",
  "defer_skill_tools",
  "short_skill_tool_descriptions",
];

export function accountModels(input: unknown, plan: string): ClientTemplate[] {
  const response = input as ClientCatalog;
  if (!Array.isArray(response?.models) || !response.models.length) throw Error("Missing Codex models");
  const listed = response.models.filter((m) => available(m, plan));
  if (listed.length) validateClient({ models: listed });
  return listed.map(
    (m) =>
      Object.fromEntries(
        templateFields.filter((key) => key in m).map((key) => [key, m[key]]),
      ) as ClientTemplate,
  );
}

function planEntry(template: ClientTemplate): Model {
  const levels = [],
    modes = [];
  for (const { effort } of template.supported_reasoning_levels) {
    if (["ultra", "persistent"].includes(effort)) modes.push(effort);
    else levels.push(effort);
  }
  const inputs = template.input_modalities?.filter((value) => ["text", "image", "audio"].includes(value));
  const max = template.max_output_tokens;
  return {
    id: template.slug,
    object: "model",
    owned_by: "openai",
    type: "openai",
    display_name: template.display_name,
    description: template.description,
    context_length: template.context_window,
    max_completion_tokens: max !== undefined && Number.isSafeInteger(max) && max > 0 ? max : undefined,
    thinking: { levels, ...(modes.length ? { modes } : {}) },
    supportedInputModalities: inputs?.length ? inputs : undefined,
    supportedOutputModalities: ["text"],
    native_capabilities:
      typeof template.supports_search_tool === "boolean"
        ? { web_search: template.supports_search_tool }
        : undefined,
    support_configuration_update: template.supports_reasoning_effort_updates,
  };
}

// Never infer subscription eligibility from the public client template alone.
export function mergeCodex(base: Catalog, client: ClientCatalog, accounts: AccountModels[]) {
  const general = { ...base };
  const templates = new Map(client.models.map((m) => [m.slug, m]));
  const additions: Record<string, string[]> = {};
  const plans = new Map<string, Map<string, ClientTemplate>>();
  for (const { plan, models } of accounts) {
    // Unknown plans fall through to Pro in CPA. Block additions to that shared bucket.
    const section = planSection(plan) ?? "codex-pro";
    const eligible = new Map<string, ClientTemplate>();
    for (const model of models) {
      if (!planSection(plan) || !available(model, plan)) continue;
      const existing = templates.get(model.slug);
      // Do not contradict CPA when its template explicitly restricts a model.
      if (existing && !available(existing, plan)) continue;
      eligible.set(model.slug, model);
    }
    const common = plans.get(section);
    if (!common) plans.set(section, eligible);
    else for (const slug of common.keys()) if (!eligible.has(slug)) common.delete(slug);
  }

  for (const [section, eligible] of plans) {
    const known = new Set(base[section].map((m) => m.id));
    const extra: Model[] = [];
    for (const slug of [...eligible.keys()].sort()) {
      const model = templates.get(slug) ?? eligible.get(slug);
      if (!model || model.visibility !== "list") continue;
      templates.set(slug, model);
      if (!known.has(slug)) extra.push(planEntry(model));
    }
    if (extra.length) {
      general[section] = [...base[section], ...extra];
      additions[section] = extra.map((m) => m.id);
    }
  }
  return { general, client: { ...client, models: [...templates.values()] }, additions };
}
