# CPA Model Catalog

A self-hosted catalog for [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) (CPA). It helps you use new Claude and Codex models while you wait for CPA’s upstream catalog to catch up.

## Run with Docker Compose

Run these commands from the cloned repository.

```sh
docker compose up -d --wait
curl http://127.0.0.1:18317/status
```

Compose builds the TypeScript service with Bun and runs the binary as a non-root user in a distroless container. No API key is required to start.

## Connect CPA

In CPA’s **Model catalog sources**, set these URLs and save. Leave Devin at its default.

| Setting | URL for CPA running on the host |
| --- | --- |
| General catalog | `http://127.0.0.1:18317/models.json` |
| Codex catalog | `http://127.0.0.1:18317/codex_client_models.json` |

If CPA runs in Docker, put both services on the same Docker network and use `http://catalog:3000` in place of `http://127.0.0.1:18317`. Keep the service on a trusted network. Its read-only endpoints have no authentication.

## How it works

- Every two minutes, the service checks [models.dev](https://models.dev) for missing Claude models.
- Every five minutes, it checks [CPA’s catalogs](https://github.com/router-for-me/models). Official entries replace generated ones automatically. Failed checks keep the last valid data.
- With CPA management access, it can also discover Codex models confirmed for your subscription and ask CPA to reload changed catalogs immediately. Otherwise, CPA reloads on its own schedule.

A catalog entry cannot grant access to a model.

## Optional CPA management access

Set these values in a private `.env` file beside `compose.yaml`. Use a CPA address reachable from the catalog container.

```dotenv
CPA_URL=http://cpa:8317
CPA_MANAGEMENT_KEY=your-management-key
```

Protect this admin key and never commit it. Run `docker compose up -d --wait` again. Check `/status` for discovery and refresh results.

## Run without Docker

With Bun 1.5 installed, run `bun install --frozen-lockfile` and `bun run start`. The local service listens on `127.0.0.1:3000`. Run `bun check` and `bun test` to verify changes.

[MIT license](LICENSE)
