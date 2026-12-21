// Use the published stable version for metadata requests. Never execute npm code.
export const releaseURL = "https://registry.npmjs.org/@openai%2fcodex/latest";
export const initialVersion = "0.179.0";

export function stableVersion(value: unknown): string {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(value))
    throw Error("Expected a stable Codex version");
  return value;
}

export function parseRelease(text: string): string {
  const pkg = JSON.parse(text);
  if (pkg?.name !== "@openai/codex") throw Error("Unexpected npm package");
  return stableVersion(pkg.version);
}

export function newerVersion(working: string, published?: string): string {
  return published && Bun.semver.order(published, working) > 0 ? published : working;
}
