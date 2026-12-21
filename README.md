# CPA Model Catalog

Use new Claude and Codex models in [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) (CPA) before they appear in the official catalog. This self-hosted service supplies model metadata. Your provider still controls access.

## Run

From the cloned repository, start with Docker Compose. No API key is required.

```sh
docker compose up -d --wait
curl http://127.0.0.1:18317/status
```

Compose builds the Bun service and runs it as a non-root user. To update, run `git pull --ff-only` followed by `docker compose up -d --wait --force-recreate` so the running container picks up the new binary and overrides.

## Connect CPA

In **Model catalog sources**, save these URLs. Leave Devin at its default.

| Setting | URL when CPA runs on the host |
| --- | --- |
| General catalog | `http://127.0.0.1:18317/models.json` |
| Codex catalog | `http://127.0.0.1:18317/codex_client_models.json` |

**If CPA runs in Docker**, use `http://catalog:3000` as the base URL. Join CPA’s existing network with a local `compose.override.yaml`, replacing `cpa_default` with its network name.

```yaml
services:
  catalog:
    networks: [cpa]
networks:
  cpa: { external: true, name: cpa_default }
```

Run Compose again after configuration changes. Keep the endpoints on a trusted network. They are read-only and unauthenticated.

## How it works

- Checks [models.dev](https://models.dev) every two minutes for missing Claude models and [CPA’s catalogs](https://github.com/router-for-me/models) every five minutes.
- Keeps the last valid data during outages. Official entries automatically replace generated ones.
- With management access, asks CPA to query Codex using your connected accounts, checks plan eligibility, and triggers a reload when either catalog changes. Discovery tracks the stable Codex version from npm.

## Optional management access

Put these values in a private `.env` file, using an address reachable from the catalog container.

```dotenv
CPA_URL=http://cpa:8317
CPA_MANAGEMENT_KEY=your-management-key
```

CPA requires `management.allow-remote: true` for cross-container access. Restrict access to its management port and never commit the admin key. If CPA rejects it, correct the settings and wait for any lockout to expire before recreating the service.

## Run without Docker

With Bun 1.5, run `bun install --frozen-lockfile` and `bun run start`. Use `http://127.0.0.1:3000` as the base URL. Verify changes with `bun check` and `bun test`.

[MIT license](LICENSE)
