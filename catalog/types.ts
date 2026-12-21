export type Model = {
  id: string;
  display_name?: string;
  object?: string;
  owned_by?: string;
  type?: string;
  description?: string;
  created?: number;
  context_length?: number;
  max_completion_tokens?: number;
  native_capabilities?: { web_search?: boolean; [name: string]: unknown };
  thinking?: { zero_allowed?: boolean; dynamic_allowed?: boolean; levels?: string[]; modes?: string[] };
  supportedInputModalities?: string[];
  supportedOutputModalities?: string[];
  [field: string]: unknown;
};

export type Catalog = Record<string, Model[]>;
export type Overrides = { claude: Model[] };

export interface ClaudeSourceModel {
  id: string;
  status?: string;
  name?: string;
  description?: string;
  release_date?: string;
  limit?: { context?: number; output?: number };
  modalities?: { input?: string[]; output?: string[] };
  reasoning_options?: { type: string; values: string[] }[];
}
export type ClaudeSource = { anthropic: { models: Record<string, ClaudeSourceModel> } };

export interface ClientTemplate {
  slug: string;
  display_name: string;
  description: string;
  base_instructions: string;
  minimal_client_version: string;
  visibility: string;
  default_reasoning_level: string;
  context_window: number;
  max_context_window: number;
  priority: number;
  supported_reasoning_levels: { effort: string; description?: string }[];
  available_in_plans?: string[] | null;
  supports_reasoning_effort_updates?: boolean;
  supports_search_tool?: boolean;
  input_modalities?: string[];
  max_output_tokens?: number;
  [field: string]: unknown;
}

export type ClientCatalog = { models: ClientTemplate[] };
export type AccountModels = { plan: string; models: ClientTemplate[]; failed?: boolean; staleUntil?: number };
export interface CPA {
  readonly authenticationRejected?: boolean;
  discover(version: string): Promise<AccountModels[]>;
  refresh(): Promise<void>;
}

export type PublicRequest = (
  url: string,
  options: {
    headers: Record<string, string>;
    redirect: "error";
    signal: AbortSignal;
  },
) => Promise<Response>;
