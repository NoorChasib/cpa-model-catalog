import { rename } from "node:fs/promises";
import { validate, webSearchModels, validateClaudeSource } from "./models.ts";
import { validateClient } from "./codex.ts";
import { parseRelease, releaseURL, stableVersion } from "./version.ts";
import type {
  AccountModels,
  Catalog,
  ClaudeSource,
  ClientCatalog,
  Overrides,
  PublicRequest,
} from "./types.ts";

export const minute = 60_000;
const upstream = "https://raw.githubusercontent.com/router-for-me/models/refs/heads/main/";

export async function atomicWrite(path: string, body: string) {
  await Bun.write(path + ".tmp", body);
  await rename(path + ".tmp", path);
}

export const digest = (text: string) => Bun.CryptoHasher.hash("sha256", text, "hex");
export const iso = (time?: number) => (time == null ? null : new Date(time).toISOString());

interface Payload<T> {
  data: T;
  etag?: string | null;
  modified?: string | null;
}
type Cache<T> = Payload<T> & { hash: string; saved: number };
interface SourceSpec<T> {
  minutes: number;
  memoryOnly?: boolean;
  load(old?: Cache<T>): Promise<Payload<T>>;
  validateData(data: T): void;
}

// Bind HTTP validators to the payload they describe, including after restarts.
function remote<T>(
  url: string,
  minutes: number,
  parse: (text: string) => T,
  validateData: (data: T) => void,
  request: PublicRequest,
): SourceSpec<T> {
  return {
    minutes,
    validateData,
    async load(old) {
      const headers: Record<string, string> = {};
      if (old?.etag) headers["If-None-Match"] = old.etag;
      else if (old?.modified) headers["If-Modified-Since"] = old.modified;
      const response = await request(url, { headers, redirect: "error", signal: AbortSignal.timeout(25000) });
      if (response.status === 304 && old) return old;
      if (response.status !== 200) throw Error("Source HTTP " + response.status);
      return {
        data: parse(await response.text()),
        etag: response.headers.get("etag"),
        modified: response.headers.get("last-modified"),
      };
    },
  };
}

function searchIds(ids: string[]) {
  if (!Array.isArray(ids) || !ids.length || !ids.every((id) => typeof id === "string"))
    throw Error("Invalid search model list");
}

export interface Sources {
  upstream: Source<Catalog>;
  codex: Source<ClientCatalog>;
  anthropic: Source<ClaudeSource>;
  webSearch: Source<string[]>;
  overrides: Source<Overrides>;
  codexVersion?: Source<string>;
  accounts?: Source<AccountModels[]>;
}

export function sources(
  dir: string,
  request: PublicRequest,
  overridesPath: string,
  discover?: (latest?: string) => Promise<AccountModels[]>,
): Sources {
  const all = {
    upstream: new Source(
      dir,
      "upstream",
      remote<Catalog>(upstream + "models.json", 5, JSON.parse, validate, request),
    ),
    codex: new Source(
      dir,
      "codex",
      remote<ClientCatalog>(upstream + "codex_client_models.json", 5, JSON.parse, validateClient, request),
    ),
    anthropic: new Source(
      dir,
      "anthropic",
      remote<ClaudeSource>(
        "https://models.dev/api.json",
        2,
        (text) => {
          const { anthropic } = JSON.parse(text);
          return { anthropic: { models: anthropic.models } };
        },
        validateClaudeSource,
        request,
      ),
    ),
    webSearch: new Source(
      dir,
      "webSearch",
      remote(
        "https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool.md",
        360,
        (text) => [...webSearchModels(text)].sort(),
        searchIds,
        request,
      ),
    ),
    overrides: new Source<Overrides>(dir, "overrides", {
      minutes: 1,
      async load() {
        return { data: await Bun.file(overridesPath).json() };
      },
      validateData(data) {
        if (!Array.isArray(data?.claude)) throw Error("Invalid overrides");
      },
    }),
  };
  if (!discover) return { ...all };
  const codexVersion = new Source(
    dir,
    "codexVersion",
    remote(releaseURL, 5, parseRelease, stableVersion, request),
  );
  const accounts = new Source<AccountModels[]>(dir, "accounts", {
    minutes: 5,
    memoryOnly: true,
    async load(old) {
      const data = await discover(codexVersion.cache?.data);
      if (old && data.length === old.data.length && data.every((entry, i) => entry === old.data[i]))
        return old;
      return { data };
    },
    validateData(data) {
      if (!Array.isArray(data)) throw Error("Invalid account evidence");
    },
  });
  return { ...all, codexVersion, accounts };
}

export class Source<T> {
  readonly path: string;
  readonly name: string;
  readonly spec: SourceSpec<T>;
  next = 0;
  state = "waiting";
  lastSuccess?: number;
  checked?: number;
  cache?: Cache<T>;

  constructor(dir: string, name: string, spec: SourceSpec<T>) {
    this.path = dir + "/source-" + name + ".json";
    this.name = name;
    this.spec = spec;
  }

  async restore() {
    if (this.spec.memoryOnly || !(await Bun.file(this.path).exists())) return;
    try {
      const cache: Cache<T> = await Bun.file(this.path).json();
      this.spec.validateData(cache.data);
      if (digest(JSON.stringify(cache.data)) !== cache.hash) throw Error("Invalid cache");
      this.cache = cache;
      this.lastSuccess = cache.saved;
    } catch {
      console.warn("Ignoring invalid source cache:", this.name);
    }
  }

  async check(now: number) {
    if (now < this.next) return false;
    this.checked = now;
    try {
      const result = await this.spec.load(this.cache);
      const same = result === this.cache;
      let changed = false;
      if (!same) {
        this.spec.validateData(result.data);
        const next = { ...result, hash: digest(JSON.stringify(result.data)), saved: now };
        changed = next.hash !== this.cache?.hash;
        if (
          !this.spec.memoryOnly &&
          (changed || next.etag !== this.cache?.etag || next.modified !== this.cache?.modified)
        )
          await atomicWrite(this.path, JSON.stringify(next));
        this.cache = next;
      }
      this.lastSuccess = now;
      this.state = same ? "not_modified" : changed ? "updated" : "unchanged";
      this.next = now + this.spec.minutes * minute;
      return changed;
    } catch {
      if (this.state !== "error") console.warn("Source update failed:", this.name);
      this.state = "error";
      this.next = now + minute;
      return false;
    }
  }

  status() {
    return {
      state: this.state,
      intervalMinutes: this.spec.minutes,
      lastCheck: iso(this.checked),
      lastSuccess: iso(this.lastSuccess),
      nextCheck: iso(this.next),
    };
  }
}
