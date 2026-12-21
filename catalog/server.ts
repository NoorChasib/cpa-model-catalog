import { mkdir } from "node:fs/promises";
import { generate, validate } from "./models.ts";
import { mergeCodex, validateClient, planSection } from "./codex.ts";
import { management } from "./management.ts";
import { atomicWrite, digest, iso, minute, type Sources, sources } from "./sources.ts";

import type { Catalog, CPA, PublicRequest } from "./types.ts";
import { initialVersion, stableVersion, newerVersion } from "./version.ts";

interface ServiceOptions {
  dir: string;
  overridesPath: string;
  cpa?: CPA | null;
  request?: PublicRequest;
}

const generalFile = "models.json";
const clientFile = "codex_client_models.json";
const maxSize = 8 * 1024 * 1024; // CPA's catalog reader limit

function document<T>(value: T, validateData: (value: T) => void) {
  validateData(value);
  const text = JSON.stringify(value, null, 2) + "\n";
  if (Buffer.byteLength(text) > maxSize) throw Error("Catalog exceeds CPA limit");
  return { text, etag: '"' + digest(text) + '"' };
}

export async function publish(dir: string, catalog: Catalog) {
  const { text } = document(catalog, validate);
  await mkdir(dir, { recursive: true });
  await atomicWrite(dir + "/" + generalFile, text);
  return text;
}

export class CatalogService {
  readonly dir: string;
  readonly cpa?: CPA | null;
  readonly sources: Sources;
  outputs: Record<string, ReturnType<typeof document>> = {};
  additions: Record<string, string[]> = {};
  counts: Record<string, { upstream: number; generated: number }> = {};
  dirty = true;
  retryAt = 0;
  receipt: { version?: string | null; time?: number } = {};
  changed?: number;
  buildFailed = false;
  workingVersion = initialVersion;
  versionFallback = false;
  staleExpiry = Infinity;

  constructor({ dir, overridesPath, cpa, request = fetch }: ServiceOptions) {
    this.dir = dir;
    this.cpa = cpa;
    this.sources = sources(
      dir,
      request,
      overridesPath,
      cpa ? (latest) => this.discover(cpa, latest) : undefined,
    );
  }

  private async discover(cpa: CPA, latest?: string) {
    const version = newerVersion(this.workingVersion, latest);
    this.versionFallback = false;
    if (version === this.workingVersion) return cpa.discover(version);
    try {
      const data = await cpa.discover(version);
      // Only promote a release after a real account lookup succeeds.
      if (
        data.some((entry) => entry.failed) &&
        !data.some((entry) => !entry.failed && planSection(entry.plan))
      )
        throw Error("Codex discovery failed for the new client version");
      if (data.some((entry) => !entry.failed && planSection(entry.plan))) {
        await atomicWrite(this.dir + "/codex-version", version);
        this.workingVersion = version;
      }
      return data;
    } catch (error) {
      if (cpa.authenticationRejected) throw error;
      this.versionFallback = true;
      console.warn("Codex discovery failed with the new release. Retaining the previous version.");
      return cpa.discover(this.workingVersion);
    }
  }

  async restore() {
    await mkdir(this.dir, { recursive: true });
    const versionFile = Bun.file(this.dir + "/codex-version");
    if (this.cpa && (await versionFile.exists())) {
      try {
        this.workingVersion = newerVersion(initialVersion, stableVersion(await versionFile.text()));
      } catch {
        console.warn("Ignoring invalid cached Codex version");
      }
    }
    await Promise.all(Object.values(this.sources).map((source) => source.restore()));
    for (const [file, check] of [
      [generalFile, validate],
      [clientFile, validateClient],
    ] as const) {
      const path = this.dir + "/" + file;
      if (!(await Bun.file(path).exists())) continue;
      try {
        const value = await Bun.file(path).json();
        this.outputs[file] = document(value, check);
      } catch {
        console.warn("Ignoring invalid cached output:", file);
      }
    }
    const state = Bun.file(this.dir + "/publication.json");
    if (await state.exists()) {
      try {
        const saved = await state.json();
        this.receipt = saved.receipt ?? {};
        this.changed = saved.changed;
        this.additions = saved.additions ?? {};
      } catch {
        console.warn("Ignoring invalid publication state");
      }
    }
  }

  get revision() {
    if (!this.outputs[generalFile] || !this.outputs[clientFile]) return null;
    return this.outputs[generalFile].etag + this.outputs[clientFile].etag;
  }

  get pending() {
    return !!this.cpa && !!this.revision && this.revision !== this.receipt.version;
  }

  async saveState() {
    await atomicWrite(
      this.dir + "/publication.json",
      JSON.stringify({
        changed: this.changed,
        additions: this.additions,
        receipt: this.receipt,
      }),
    );
  }

  async rebuild(now: number) {
    const { upstream, anthropic, codex, webSearch, overrides, accounts } = this.sources;
    const base = upstream.cache?.data;
    const client = codex.cache?.data;
    if (!base && !client) return;
    const claude =
      base &&
      generate(
        base,
        anthropic.cache?.data,
        overrides.cache?.data ?? { claude: [] },
        new Set(webSearch.cache?.data),
      );
    const evidence =
      accounts?.cache?.data.map((account) => {
        if (account.staleUntil !== undefined && account.staleUntil <= now) return { ...account, models: [] };
        return account;
      }) ?? [];
    this.staleExpiry = Math.min(
      ...evidence.map((entry) => (entry.staleUntil && entry.staleUntil > now ? entry.staleUntil : Infinity)),
    );
    // A fresh installation can serve either public catalog independently.
    // A new subscription model always needs both halves to pass validation.
    const merged =
      claude && client ? mergeCodex(claude, client, evidence) : { general: claude, client, additions: {} };
    const next = { ...this.outputs };
    if (merged.general) next[generalFile] = document(merged.general, validate);
    if (merged.client) next[clientFile] = document(merged.client, validateClient);
    const additions = {
      claude: claude ? claude.claude.slice(base.claude.length).map((m) => m.id) : [],
      ...merged.additions,
      client:
        client && merged.client ? merged.client.models.slice(client.models.length).map((m) => m.slug) : [],
    };
    const changes = Object.keys(next).filter((file) => next[file].etag !== this.outputs[file]?.etag);
    for (const file of changes) await atomicWrite(this.dir + "/" + file, next[file].text);
    // Both documents are validated and on disk before either becomes visible to HTTP clients.
    const changedSummary = JSON.stringify(this.additions) !== JSON.stringify(additions);
    this.counts = {
      claude: { upstream: base?.claude.length ?? 0, generated: additions.claude.length },
      codex: { upstream: client?.models.length ?? 0, generated: additions.client.length },
    };
    this.additions = additions;
    this.outputs = next;
    if (changes.length) {
      this.changed = now;
      this.retryAt = 0;
      console.log("Published", changes.join(", "));
    }
    if (changes.length || changedSummary) await this.saveState();
    this.dirty = false;
    this.buildFailed = false;
  }

  private async publishChanges(now: number) {
    if (!this.dirty) return;
    try {
      await this.rebuild(now);
    } catch {
      this.buildFailed = true;
      console.warn("Catalog generation failed. Keeping the last valid publication.");
    }
  }

  private async checkAccounts(now: number) {
    const { accounts, codexVersion } = this.sources;
    if (!accounts || !codexVersion) return false;
    if (await codexVersion.check(now)) accounts.next = 0;
    return accounts.check(now);
  }

  async tick(now = Date.now()) {
    const { anthropic, webSearch, accounts } = this.sources;
    const previous = anthropic.cache?.data.anthropic.models;
    const publicChecks = Promise.all([
      this.sources.upstream.check(now),
      this.sources.codex.check(now),
      anthropic.check(now),
      this.sources.overrides.check(now),
    ]);
    const discovery = this.checkAccounts(now);
    const checks = await publicChecks;
    const current = anthropic.cache?.data.anthropic.models;
    if (current && current !== previous && Object.keys(current).some((id) => !previous?.[id]))
      webSearch.next = 0;
    if ((await webSearch.check(now)) || checks.some(Boolean)) this.dirty = true;

    // Serve public data on a cold start even if account discovery is stalled.
    // Wait for both paths before deciding whether CPA needs a notification.
    if (!this.outputs[generalFile] && accounts && !accounts.cache) await this.publishChanges(now);
    if ((await discovery) || now >= this.staleExpiry) this.dirty = true;
    if (
      accounts?.state === "error" &&
      accounts.cache &&
      now - (accounts.lastSuccess ?? 0) >= 3 * 60 * minute
    ) {
      accounts.cache = undefined;
      this.dirty = true;
    }
    await this.publishChanges(now);
    if (this.cpa && !this.cpa.authenticationRejected && this.pending && now >= this.retryAt) {
      try {
        await this.cpa.refresh();
        this.receipt = { version: this.revision, time: now };
        await this.saveState();
      } catch {
        this.retryAt = now + minute;
        if (!this.cpa.authenticationRejected) console.warn("CPA refresh failed. Retrying in one minute.");
      }
    }
  }

  status() {
    return {
      ready: !!this.outputs[generalFile],
      codexReady: !!this.outputs[clientFile],
      codexVersion: this.cpa
        ? {
            active: this.workingVersion,
            latest: this.sources.codexVersion?.cache?.data ?? null,
            fallback: this.versionFallback || this.sources.codexVersion?.state === "error",
          }
        : null,
      lastCatalogChange: iso(this.changed),
      generationFailed: !!this.buildFailed,
      sources: Object.fromEntries(
        Object.entries(this.sources).map(([key, source]) => [key, source.status()]),
      ),
      counts: this.counts,
      additions: this.additions,
      cpa: {
        enabled: !!this.cpa,
        authenticationRejected: !!this.cpa?.authenticationRejected,
        failedAccounts: this.sources.accounts?.cache?.data.filter((account) => account.failed).length ?? 0,
        refreshPending: this.pending,
        lastRefresh: iso(this.receipt.time),
      },
    };
  }

  respond(req: Request) {
    if (!["GET", "HEAD"].includes(req.method))
      return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
    const path = new URL(req.url).pathname;
    if (path === "/health" || path === "/status") {
      const status = this.status();
      const data =
        path === "/status"
          ? status
          : {
              ready: status.ready,
              codexReady: status.codexReady,
              refreshPending: this.pending,
              lastSuccess: status.sources.upstream.lastSuccess,
              degraded:
                status.generationFailed ||
                status.cpa.authenticationRejected ||
                status.cpa.failedAccounts > 0 ||
                !!status.codexVersion?.fallback ||
                Object.values(status.sources).some((s) => s.state === "error"),
            };
      return Response.json(data, {
        status: status.ready ? 200 : 503,
        headers: { "Cache-Control": "no-store" },
      });
    }
    if (path !== "/" + generalFile && path !== "/" + clientFile)
      return new Response("Not found", { status: 404 });
    const doc = this.outputs[path.slice(1)];
    if (!doc) return new Response("Catalog unavailable", { status: 503 });
    const headers = { "Content-Type": "application/json", "Cache-Control": "no-cache", ETag: doc.etag };
    const match = req.headers
      .get("If-None-Match")
      ?.split(",")
      .some((tag) => tag.trim() === "*" || tag.trim().replace(/^W\//, "") === doc.etag);
    if (match) return new Response(null, { status: 304, headers });
    return new Response(req.method === "HEAD" ? null : doc.text, { headers });
  }
}

async function main() {
  const port = Number(Bun.env.PORT || 3000);
  if (Bun.argv.includes("--healthcheck")) {
    const response = await fetch("http://127.0.0.1:" + port + "/health", {
      signal: AbortSignal.timeout(3000),
    });
    process.exit(response.ok ? 0 : 1);
  }
  const { CPA_URL, CPA_MANAGEMENT_KEY_FILE, CPA_MANAGEMENT_KEY } = Bun.env;
  if (!!CPA_URL !== !!(CPA_MANAGEMENT_KEY_FILE || CPA_MANAGEMENT_KEY))
    throw Error("Configure both CPA_URL and the CPA management key");
  const cpa = CPA_URL
    ? management(CPA_URL, () =>
        CPA_MANAGEMENT_KEY_FILE ? Bun.file(CPA_MANAGEMENT_KEY_FILE).text() : (CPA_MANAGEMENT_KEY ?? ""),
      )
    : null;
  const app = new CatalogService({
    dir: Bun.env.DATA_DIR || "./data",
    overridesPath: Bun.env.OVERRIDES_PATH || "./catalog/overrides.json",
    cpa,
  });
  await app.restore();
  Bun.serve({ port, hostname: Bun.env.CATALOG_HOST || "127.0.0.1", fetch: (req) => app.respond(req) });
  async function run() {
    try {
      await app.tick();
    } catch {
      console.error("Catalog update failed");
    }
    const next = Math.min(
      ...Object.values(app.sources).map((source) => source.next),
      app.staleExpiry,
      app.pending && !app.cpa?.authenticationRejected && app.retryAt ? app.retryAt : Infinity,
    );
    setTimeout(run, Math.max(1000, next - Date.now()));
  }
  await run();
}

if (import.meta.main) await main();
