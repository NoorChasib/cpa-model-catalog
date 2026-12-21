import type { Catalog } from "./types.ts";

// Synthetic provider entries keep tests independent of the live model catalogs.
export function sampleCatalog(): Catalog {
  const sections = [
    "claude",
    "gemini",
    "vertex",
    "aistudio",
    "gemini-cli",
    "codex-free",
    "codex-team",
    "codex-plus",
    "codex-pro",
    "copilot",
    "kimi",
    "antigravity",
    "xai",
    "meta",
    "google-ultra",
  ];
  return Object.fromEntries(sections.map((name) => [name, [{ id: name + "-example" }]]));
}
