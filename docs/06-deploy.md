# Production deployment

For the person who sets up and runs the production server. Nothing goes live for client stores, the Shopify App Store
or an AI platform directory before Karam approves it (DECISION_LOG D-015 covers building, not launching).

The laptop setup is in [05-setup.md](05-setup.md). Production runs on a Linux server (VPS or AWS EC2), so the commands
below are bash on that server.

## What runs

| Part | How | Notes |
|---|---|---|
| `commerce-web` | PM2, cluster mode, `WEB_INSTANCES` (default 2) | App, admin pages, MCP, app proxy, REST API. Port 3000 behind Nginx |
| `commerce-worker` | PM2, 1 process | BullMQ jobs: product sync, webhooks, AI platform checks, policies, billing. Schedules: nightly 03:00 UTC, maintenance every 15 minutes |
| PostgreSQL 15 or newer | Managed (AWS RDS) or on the server | Needs the `pg_trgm` extension |
| Redis 6.2 or newer | Managed (ElastiCache) or on the server | Required in production. `maxmemory-policy noeviction` (BullMQ needs it), password on |
| Nginx | TLS (Let's Encrypt), proxies to port 3000 | Sets `X-Real-IP` for rate limits |

Starting size: 2 vCPU, 4 GB RAM, 40 GB disk for web + worker. The local AI model (Ollama) needs its own machine with
a GPU if it is used in production; otherwise set `LLM_PROVIDER=openai` (needs Karam's approval) or `none`.

## First install

```bash
# Node.js 24 LTS, PostgreSQL client, Redis, Nginx, certbot, PM2
sudo -u postgres psql -c "CREATE ROLE commerce LOGIN PASSWORD '<strong password>';"
sudo -u postgres psql -c "CREATE DATABASE commerce OWNER commerce;"
sudo -u postgres psql -d commerce -c "CREATE EXTENSION IF NOT EXISTS pg_trgm;"

git clone <private repo> /srv/commerce && cd /srv/commerce
npm ci
cp .env.example .env && chmod 600 .env    # fill in, see below
npm run build
npm run setup                             # prisma generate + migrate deploy
npm i -g pm2
pm2 start ecosystem.config.cjs && pm2 save && pm2 startup
pm2 install pm2-logrotate
```

### .env in production

- `NODE_ENV=production`
- `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET` (Dev Dashboard → app → Settings), `SHOPIFY_APP_URL=https://<your domain>`,
  `SCOPES` = the `scopes` line of `shopify.app.production.toml`.
- `DATABASE_URL`, `REDIS_URL` (with password; `rediss://` for TLS).
- `APP_ENCRYPTION_KEYS`, `APP_HASH_SECRET`: new values for production, never the development ones. Keep them in the
  password manager, not next to the backups.
- `CLIENT_IP_HEADER=x-real-ip` (matches the Nginx config below).
- `SENTRY_DSN` (errors only; no personal data is sent: all Sentry data collection is off in `log.server.ts`).
- `BILLING_REQUIRED=true` once plans exist; `BILLING_TEST=false` for real charges.
- `GATEWAY_API_KEYS` only for our own backends.
- `SMS_PROVIDER` + its keys when an SMS account is approved. Indian numbers need a DLT-registered sender and template.

### Nginx

```nginx
server {
  listen 443 ssl http2;
  server_name commerce.example.com;
  # ssl_certificate lines from certbot
  client_max_body_size 1m;

  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;                       # read by rate limits (CLIENT_IP_HEADER)
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;   # keeps Shopify's buyer address first on app proxy calls
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 90s;
  }
}
server { listen 80; server_name commerce.example.com; return 301 https://$host$request_uri; }
```

This serves everything on one name. `/.well-known/*` must reach the app (the `location /` above does). For the
plan's separate names see "Domains" below.

### Domains

One app answers every name; `.env` says which name it gives out for what. Leave the three optional settings empty
to use one name for everything (as on Render today).

| Name (plan) | Setting | Serves |
|---|---|---|
| `miracle-ai-commerce.com` | `SHOPIFY_APP_URL` | Merchant dashboard, Shopify app proxy, webhooks, `/stores`, `/s/<slug>`, AI page |
| `api.miracle-ai-commerce.com` | `API_BASE_URL` | `/api/commerce/*`, `/api/merchant/*` |
| `mcp.miracle-ai-commerce.com` | `MCP_SERVER_URL` | `/mcp`, `/mcp/store/<shop>` and their `/.well-known/oauth-protected-resource/*` |
| `auth.miracle-ai-commerce.com` | `OAUTH_ISSUER` | `/oauth/*`, `/.well-known/oauth-authorization-server`, the buyer login callback |

- All names must be subdomains of one domain: the buyer's login cookie is set for that domain
  (`__Secure-mac_buyer; Domain=<domain>`), so the login page, the OAuth server and the API all see it. The app
  refuses to start otherwise. A public-suffix domain such as `onrender.com` cannot share cookies: use your own.
- The Shopify config needs the new callback:
  `[customer_authentication] redirect_uris = ["https://auth.<domain>/api/commerce/customer/callback"]`, and the
  app URLs on the main name.
- Nginx: [deploy/nginx/](../deploy/nginx/) sends each name only its own paths (other paths answer 404).
- `cdn.` (plan: "if needed") is not used: the app serves its own files.

### Hostinger VPS

The plan starts production on the existing Hostinger VPS. Same steps as "First install" above, with these files:

1. DNS (Hostinger or Cloudflare): `A` records for the main name, `www`, `api`, `mcp` and `auth` to the VPS address.
2. Nginx: copy `deploy/nginx/miracle-proxy.conf` to `/etc/nginx/snippets/` and `deploy/nginx/miracle-http.conf` to
   `/etc/nginx/sites-available/` (link it into `sites-enabled`), `sudo mkdir -p /var/www/certbot`,
   `sudo nginx -t && sudo systemctl reload nginx`.
3. Certificate for all names: the `certbot certonly --webroot ...` line at the top of
   `deploy/nginx/miracle-ai-commerce.conf`. Then copy that file to `sites-available`, link it, reload Nginx.
   Renewal runs by itself (`certbot.timer`); so Nginx picks up the new certificate, add
   `renew_hook = systemctl reload nginx` under `[renewalparams]` in
   `/etc/letsencrypt/renewal/miracle-ai-commerce.com.conf`.
4. `.env`: the four address settings from the table above. On a 1 vCPU server start one web process:
   `WEB_INSTANCES=1 pm2 start ecosystem.config.cjs` (PM2 reads this from the shell, not from `.env`).
5. Redis on the same server (the plan: cache and queues), `maxmemory-policy noeviction`, password on.
6. Cloudflare in front (proxied): uncomment the `real_ip` lines in the Nginx file and list Cloudflare's ranges,
   so rate limits see the buyer's address. Keep `CLIENT_IP_HEADER=x-real-ip`.
7. Shopify: `shopify.app.production.toml` with the main name's URLs and the `auth.` callback (see below), then
   `npm run deploy -- --config production`.

The plan's note on size: a 1 vCPU / 4 GB VPS is for the first stores and testing. Move PostgreSQL and Redis to
managed services or a bigger server before real traffic. Nothing has been installed on a VPS yet.

Behind Cloudflare or a load balancer instead: set `CLIENT_IP_HEADER` to the header that service overwrites
(`cf-connecting-ip` for Cloudflare), never to a header a client can send itself.

### Shopify configuration

From a developer laptop, copy the development config (same app, same `client_id`) and change only the URLs.
Do not use `npm run config:link` for this: it writes Shopify's template without our scopes, webhooks and app proxy.

```powershell
Copy-Item shopify.app.miracle-ai-commerce.toml shopify.app.production.toml
# shopify.app.production.toml: application_url = https://<your domain>,
# redirect_urls = ["https://<your domain>/auth/callback"], [build] automatically_update_urls_on_dev = false,
# [customer_authentication] redirect_uris = ["https://auth.<your domain>/api/commerce/customer/callback"] (buyer
# login; https://<your domain>/... when OAUTH_ISSUER is empty), scopes as in shopify.app.render.toml
npm run deploy -- --config production
```

`deploy` pushes scopes, webhooks, the app proxy and the chat theme extension. Protected customer data access must be
approved by Shopify for live stores, and Bulk queries must be enabled for the app (see 05-setup.md step 5). Shopify
switches bulk queries off after 31 days without one; the app then falls back to the slower paged sync and logs a
warning "Shopify refused the bulk product query".

## Test hosting on Render

For trying the app from outside the laptop (for example the AI page in ChatGPT) on the **development store only**.
It is not the production setup above: one Render web service from [render.yaml](../render.yaml), no Redis, jobs run
inside the web process (`JOBS_INLINE=true`, no retries, never more than one instance), no local AI model
(`LLM_PROVIDER=none`), free plan that sleeps after 15 idle minutes (open `/healthz` once before a test).

1. Render dashboard → New → Blueprint → this GitHub repository and the branch that holds `render.yaml`.
   Keep the service name `miracle-ai-commerce`: the URL `https://miracle-ai-commerce.onrender.com` is written in
   `render.yaml` and `shopify.app.render.toml`. If Render gives another URL, change both files.
2. Fill in the four secrets Render asks for, with the laptop's values (same database, so the same keys):
   `SHOPIFY_API_SECRET` (Dev Dashboard → app → Settings, or `npm run env -- pull --env-file <file>`),
   `DATABASE_URL`, `APP_ENCRYPTION_KEYS`, `APP_HASH_SECRET` (laptop `.env`).
3. Wait for the deploy, then `curl https://miracle-ai-commerce.onrender.com/healthz` → `{"ok":true,...}`.
4. Point the Shopify app at Render: `npm run deploy -- --config render`. This also releases the chat theme
   extension. A later `npm run dev` on the laptop moves the app URLs back to its tunnel; run this deploy again after.
5. AI page for the dev store: `https://miracle-ai-commerce.onrender.com/ai/<shop>` and `/ai/<shop>/llms.txt`.

The laptop and Render use the same Aiven database (5 connections each, 20 allowed on the free plan).

## Updates

```bash
git pull && npm ci && npm run build && npm run setup
pm2 reload ecosystem.config.cjs     # web reloads one instance at a time; worker waits up to 30 s for running jobs
curl -fsS https://<your domain>/healthz
```

Migrations must stay backwards compatible for one release (add columns first, remove them a release later), because
old and new web processes run side by side during a reload.

## Monitoring

- Uptime: `GET /healthz` every minute; alert on non-200. It returns 503 when PostgreSQL or Redis is down.
- Errors: Sentry (web and worker).
- Logs: one JSON line per event in `logs/` (`pm2 logs`), rotated by pm2-logrotate.
- Weekly: failed jobs (BullMQ keeps them 7 days), `webhook_events` with status `FAILED`, AI platform statuses on the
  merchants' dashboards.

## Backups

- Nightly `pg_dump -Fc` kept 14 days, copied off the server (encrypted). Test a restore every month.
- Redis holds only jobs and rate-limit counters: no backup needed.
- The backups hold Shopify tokens and COD addresses encrypted; they are unreadable without `APP_ENCRYPTION_KEYS`.

## Key rotation

1. `.env`: `APP_ENCRYPTION_KEYS=1:<old>,2:<new>` (keep the old key), then `pm2 reload ecosystem.config.cjs`.
2. `npm run keys:rotate` rewrites stored tokens and COD addresses with key 2.
3. When it reports 0 left, remove `1:<old>` and reload again.

`APP_HASH_SECRET` is never rotated: buyer phone and email hashes would stop matching.

## Data kept and deleted

| Data | Kept | Where it is deleted |
|---|---|---|
| Conversations and messages | `messageRetentionDays` per store (default 30, 1 to 90) | maintenance job |
| COD buyer details (encrypted) | Until the order exists, or the checkout fails or expires | checkout code + maintenance |
| Agent tool log (`agent_actions`, no personal data) | 90 days | maintenance |
| Webhook events | 30 days | maintenance |
| Inventory snapshots | 30 days | maintenance |
| Audit log | 365 days | maintenance |
| Everything for a store | Until `shop/redact` (48 hours after uninstall), at most 30 days | webhook / maintenance |
| One buyer's data | Until `customers/redact` | webhook (orders keep only status and totals) |

## Security checklist before the first live store

- [ ] Shopify OAuth and sessions through `@shopify/shopify-app-react-router`; tokens AES-256-GCM encrypted.
- [ ] Webhooks HMAC-checked; app proxy requests signature-checked; compliance webhooks answer within 5 seconds.
- [ ] Tenant isolation: all merchant data through `forMerchant()`; raw SQL filters `merchantId` itself; `npm test` passes.
- [ ] Every tool input validated (zod); buyers confirm before checkout (`buyer_confirmed`); COD needs the SMS code.
- [ ] No card data anywhere: payment happens on Shopify checkout or Shopify payment links.
- [ ] `.env` mode 600, not in git; production keys differ from development keys.
- [ ] Redis and PostgreSQL not reachable from the internet; firewall allows 22 (restricted), 80 and 443 only.
- [ ] `npm audit --omit=dev` reviewed; Node and OS security updates on.
- [ ] Rate limits checked with `npm run loadtest` on staging (below).
- [ ] Shopify App Store requirements reviewed before submitting (billing through the Billing API, GDPR webhooks,
      no store data after uninstall, performance of the theme embed).

## Load test (staging only)

```bash
npm run loadtest -- --url https://staging.example.com --concurrency 20 --seconds 60 --store demo.myshopify.com
```

It runs `GET /healthz`, MCP `tools/list` and MCP `search_products`, and prints p50, p95 and p99 per scenario.
Carts and checkouts are left out on purpose: they create real carts and draft orders at the store. Raise
`--concurrency` step by step; per-address limits (300 MCP calls a minute) will answer 429 first, which is expected.
