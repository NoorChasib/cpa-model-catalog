# CPA Model Catalog

Use new Claude and Codex models in [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) (CPA) before they appear in its [official catalogs](https://github.com/router-for-me/models).

**Configure CPA once and leave this service running.** Official entries always take precedence. No manual JSON edits or URL changes are needed.

## How updates work

If [models.dev](https://models.dev) lists `claude-opus-5-6` first, the service generates a temporary entry. Once CPA publishes that ID, the next successful sync replaces the entire entry with CPA’s definition, even if a local override exists.

```mermaid
flowchart TD
  Check("Does CPA list the model?")
  Check -->|No| Generated["Use a temporary entry"]
  Check -->|Yes| Official["Use CPA's official entry"]
  Generated --> URL(["CPA reads the same URL"])
  Official --> URL
```

- **Discovery** checks models.dev every 2 minutes and CPA’s catalogs every 5 minutes.
- **Reloads** happen every 3 hours by default in CPA v8.1.31. [Management access](#optional-management-access) triggers an immediate reload when either catalog changes.

During temporary outages, the service keeps cached catalogs. Your provider still controls model access.

## Run with Docker Compose

Run from the cloned repository. Claude discovery works without a key.

```sh
docker compose up -d --wait
curl http://127.0.0.1:18317/status
```

## Connect CPA once

Save these URLs in **Model catalog sources**. Leave Devin at its default.

| Setting | CPA on the host | CPA in Docker |
| --- | --- | --- |
| General catalog | `http://127.0.0.1:18317/models.json` | `http://catalog:3000/models.json` |
| Codex catalog | `http://127.0.0.1:18317/codex_client_models.json` | `http://catalog:3000/codex_client_models.json` |

**If CPA runs in Docker**, create a local `compose.override.yaml` to join its network. Replace `cpa_default` with CPA’s network name, then rerun `docker compose up -d --wait`.

```yaml
services:
  catalog:
    networks: [cpa]
networks:
  cpa: { external: true, name: cpa_default }
```

Keep these unauthenticated endpoints on a trusted network.

## Optional management access

Enable immediate reloads and Codex discovery with a private `.env` beside `compose.yaml`. Use a CPA address reachable from the catalog container.

```dotenv
CPA_URL=http://cpa:8317
CPA_MANAGEMENT_KEY=your-management-key
```

Cross-container access requires `management.allow-remote: true` in CPA. Restrict the management port and never commit the key. If CPA rejects the key, correct it and wait for any lockout to expire before restarting.

Every 5 minutes, the service checks the stable Codex version on npm and queries connected accounts through CPA. It adds a model only when every active account in its plan tier confirms access.

## Update the service

Model updates are automatic. Run these commands for a **software upgrade**. After changing configuration, run just the second command.

```sh
git pull --ff-only
docker compose up -d --wait --force-recreate
```

## Run without Docker

With Bun 1.5, run `bun install --frozen-lockfile` and `bun run start`. Use `http://127.0.0.1:3000` as the base URL. Verify changes with `bun check` and `bun test`.

[MIT license](LICENSE)
