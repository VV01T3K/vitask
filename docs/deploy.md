# Deploying vitask

Two ways to run it, with the same Worker:

1. [Cloudflare](#cloudflare): no servers to run.
2. [Docker Compose](#docker-compose): everything on one machine of your own.

**Choose the hostname before anyone signs up.** Passkeys are bound to the hostname of `BETTER_AUTH_URL`
(`vitask.example.com`, not `example.com`). Moving to another hostname makes every existing passkey unusable, and the
accounts with them. Passkeys need a domain name and https; an IP address does not work.

The optional settings (model, budgets, limits) are listed in [architecture.md](architecture.md#configuration).

Before other people use it, make a free [Turnstile widget](https://dash.cloudflare.com/?to=/:account/turnstile) (mode
"Managed") for your hostname and set its `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`. The coach then uses AI only for
visitors who pass its check, which makes it much harder for bots to use up the day's budget. This works on Cloudflare and with Docker Compose.

## Cloudflare

[Alchemy](https://alchemy.run) creates everything `apps/worker/alchemy.run.ts` describes: the Worker with the web app,
the Durable Object namespace, the D1 database with its migrations, and the two signing secrets.

```bash
bun install
cp apps/worker/.env.example apps/worker/.env.production  # set GROQ_API_KEY and BETTER_AUTH_URL
bun run deploy
```

`BETTER_AUTH_URL` is the public https address. Its hostname becomes the Worker's custom domain, so its zone has to be in
the Cloudflare account; an address on `workers.dev` is left to Cloudflare.

**Keep `apps/worker/.alchemy/`.** Alchemy's state is in it: what it created, and the generated secrets. Without it the next
deploy makes new secrets, which signs everyone out and disconnects every anonymous visitor from their workspace. Deploy
from one machine, or switch `Alchemy.localState()` in `alchemy.run.ts` to a shared state store first.

This has not been run against a Cloudflare account yet. What is tested is the same stack on `alchemy dev`.

## Docker Compose

`compose.yaml` runs the app in [workerd](https://github.com/cloudflare/workerd), the runtime Cloudflare Workers is built
on, with Caddy in front for TLS.

```bash
cp .env.example .env    # the domain, GROQ_API_KEY and two random secrets
docker compose up -d --build
```

Point the domain's DNS at the machine and open ports 80 and 443; Caddy gets a Let's Encrypt certificate on first
request. To try it locally, set `VITASK_DOMAIN=localhost`, `HTTPS_PORT=8443` and
`BETTER_AUTH_URL=https://localhost:8443`: Caddy then uses its own local CA, which the browser will warn about.

After pulling changes, the same `docker compose up -d --build` builds the new version and restarts into it. The coach
picks up whatever it was doing.

What to know:

- **The `app-data` volume is the database.** Back it up. `docker compose down -v` deletes every workspace and account.
- **One machine only.** Run one container per volume.
- **Experimental parts.** workerd still has D1 and static assets behind its `--experimental` flag. The image is pinned by
  digest (`deploy/Dockerfile`): run the tests below before moving to a newer one.
- **Outgoing requests reach public addresses only.** That is workerd's default, so a model server on the local network
  would need its own network setting.

To check a running stack:

```bash
curl https://vitask.example.com/api/health            # {"ok":true,"protocol":3}
bun run test:integration:container                    # builds the image, runs it on its own volume
E2E_BASE_URL=https://localhost:8443 bun run test:e2e  # the browser test against a stack
```
