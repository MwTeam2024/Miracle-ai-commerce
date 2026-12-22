# Local setup (Windows, PowerShell)

For a developer on the team running the app on their own Windows laptop against a Shopify development store.
All commands run in PowerShell in the app folder (`Miracle AI Commerce`, the repository root). No WSL.

Already on the company laptop (checked 2026-12-21): Node.js 26, PostgreSQL 19 (service `postgresql-x64-19`),
Shopify CLI, Ollama. Not installed: Redis (optional for development).

## 1. Packages

```powershell
npm ci
```

`package-lock.json` is committed, so everyone gets the same versions.

## 2. Database

Create a user and a database as the `postgres` superuser (its password is the one chosen when PostgreSQL was
installed). The commands are safe to run again: "already exists" errors are fine, and the `ALTER` lines then reset
the password and the owner.

```powershell
$psql = "C:\Program Files\PostgreSQL\19\bin\psql.exe"
$env:PGPASSWORD = [Net.NetworkCredential]::new("", (Read-Host "postgres password" -AsSecureString)).Password
& $psql -U postgres -c "CREATE ROLE commerce LOGIN CREATEDB;"
& $psql -U postgres -c "ALTER ROLE commerce LOGIN CREATEDB PASSWORD 'pick-a-password';"
& $psql -U postgres -c "CREATE DATABASE commerce OWNER commerce;"
& $psql -U postgres -c "ALTER DATABASE commerce OWNER TO commerce;"
& $psql -U postgres -d commerce -c "CREATE EXTENSION IF NOT EXISTS pg_trgm;"
Remove-Item Env:PGPASSWORD

# Check with the same URL as DATABASE_URL in .env: must print "commerce"
& $psql "postgresql://commerce:pick-a-password@localhost:5432/commerce" -c "select current_user;"
```

`CREATEDB` is only needed for `npx prisma migrate dev` (it makes a temporary shadow database when you change the schema).
Prisma error `P1000: Authentication failed` means the user or password in `DATABASE_URL` does not match: run the
`ALTER ROLE` line again with the password from `.env`. Characters like `@ : / # %` in the password must be
URL-encoded in `DATABASE_URL` (for example `@` → `%40`).

### Hosted database (Aiven) instead of the laptop

The team's Aiven PostgreSQL service (free plan) holds the database `miracle-ai-commerce`. Host, port, user and
password: Aiven console → the service → Connection information (password: eye icon).

```
DATABASE_URL="postgresql://avnadmin:<password>@<host>:<port>/miracle-ai-commerce?sslmode=require&connection_limit=5"
```

- `sslmode=require`: Aiven accepts only TLS connections.
- `connection_limit=5`: the free plan allows 20 connections in total. Without it Prisma opens about twice as many
  connections as the laptop has CPU cores, per process (app, worker, Prisma Studio).
- The free plan has 1 GB of storage and is switched off after a period without use: switch it on again in the
  Aiven console. Not for production.
- `npm run db:migrate` creates the tables in an empty database. To move existing data instead (for example from the
  laptop database), copy it into the empty database; the script creates the database if it is missing, stops if it
  already has tables, and compares the row counts of every table at the end:

```powershell
npm run db:copy -- -SourceEnv "C:\path\to\other\.env"     # reads DATABASE_URL there (source) and in .env here (target)
```

## 3. Settings (.env)

```powershell
Copy-Item .env.example .env
npm run key:new          # prints 1:<key> → APP_ENCRYPTION_KEYS
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"   # → APP_HASH_SECRET
```

Edit `.env`:

- `DATABASE_URL=postgresql://commerce:pick-a-password@localhost:5432/commerce`
- `APP_ENCRYPTION_KEYS` and `APP_HASH_SECRET` from the commands above. Keep a copy in the team password manager:
  without them, stored Shopify tokens cannot be read and buyer hashes stop matching. Never change `APP_HASH_SECRET`.
- Leave `REDIS_URL` empty for now (step 8).
- `LLM_PROVIDER=ollama` (default, local model `miracle-e2b`). `none` = rule-based replies only.
  `openai` needs `OPENAI_API_KEY` and sends buyer messages to OpenAI: only with Karam's approval.
- `SMS_PROVIDER=none` until an SMS account exists. COD then works only in the store's "test" mode on development stores: the code is shown in the app admin
  (Carts and orders), never to the AI, and you type it in the chat yourself.

`shopify app dev` sets `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_APP_URL` and `SCOPES` itself.

## 4. Tables

```powershell
npx prisma generate
npm run db:migrate
```

After changing `prisma/schema.prisma`: `npx prisma migrate dev --name what-changed`.

## 5. Shopify app (once)

The app "Miracle AI Commerce" already exists (created 2026-12-21) and `shopify.app.miracle-ai-commerce.toml` is
linked to it. That file is the only app config: it holds the scopes, webhooks and app proxy. On a new laptop, select it:

```powershell
npm run config:use -- miracle-ai-commerce
```

Do not run `npm run config:link` in this project: it replaces the config file with Shopify's template (other scopes,
no webhooks, no app proxy). If that happened, restore the file from git before `npm run dev`.

Then, in the Dev Dashboard (Apps → Miracle AI Commerce → Settings → Access requests → Protected customer data →
Manage), request access to customer data for orders with the fields name, email, phone and address, with these reasons:

- Orders: attribution of orders placed through the AI chat, order status for buyers.
- Name, phone, address: Cash on Delivery orders are created as draft orders with the buyer's delivery details.
- Email, phone: buyers look up their own order; stored only as one-way hashes.

Development stores can use protected data before Shopify reviews it. Without this access, `shopify app dev` cannot
register the `orders/*` and `refunds/create` webhooks: finish this step first.

On the same Access requests page, next to **Bulk queries**, click **Enable bulk queries** (granted at once, no review).
The full product sync is one bulk query. Without it Shopify answers `Access denied for bulkOperationRunQuery`; the app
then reads products page by page instead, which is slower on big stores. Shopify switches bulk queries off again when
the app has not run one for 31 days: enable them again if the log shows "Shopify refused the bulk product query".

## 6. Run

```powershell
npm run dev
```

Pick the development store (`miracle-agentic-commerce`) and press `p` to open the app. If the app was installed with
older scopes, Shopify asks to approve the new ones: accept. Installing it:

1. creates the merchant and settings rows,
2. starts the full product sync (bulk operation),
3. reads the store policies and billing status,
4. runs the AI platform checks 3 minutes later.

The Overview page shows the progress. Without Redis these jobs run inside the dev server.

## 7. Store chat on the storefront

Online Store → Themes → Customize → App embeds → switch on **AI shopping chat** → Save.
The AI platforms page in the app has a button that opens this screen directly.

For Cash on Delivery on the dev store: Settings page → COD on, confirmation code **Test** (the code is shown in the
chat; never on a live store).

## 8. Redis and the worker (optional in development)

Without `REDIS_URL` the dev server runs jobs itself, without retries, and rate limits are per process. To test like
production, install Memurai Developer (Redis-compatible, Windows), then:

```powershell
# .env: REDIS_URL=redis://127.0.0.1:6379
npm run worker      # second PowerShell window, next to npm run dev
```

## 9. Local model

```powershell
ollama list         # must show miracle-e2b
ollama serve        # if Ollama is not running already
```

The agent runs in guided mode with Ollama: the model reads the message, the code runs the commerce steps.

## 10. Checks

```powershell
npm test            # unit tests (no database or network needed)
npm run typecheck   # TypeScript
npm run lint        # ESLint (warnings for `any` types are expected)
```

## 11. Team-only commands

```powershell
# Billing plans (prices are Karam's decision): copy the example, set prices, then load it
Copy-Item prisma\plans.example.json prisma\plans.json
npm run plans:seed -- prisma\plans.json

# Status of our own directory listings (ChatGPT app, Claude connector), when OpenAI or Anthropic answers
npm run submission -- list
npm run submission -- set chatgpt SUBMITTED "app directory" "reference"
```

## 12. Test in ChatGPT (our MCP server as a plugin)

Checked against OpenAI's help article "Connecting custom MCP servers in ChatGPT" on 2026-12-21: custom MCP servers
are for ChatGPT **Business and Enterprise/Edu**, on the web only (an admin or owner adds them). Free, Go, Plus and Pro
are not listed.

1. `npm run dev` and copy the tunnel URL from the line "Using URL: https://….trycloudflare.com". It changes on every
   run: edit the plugin URL each time (or use a fixed URL once the app is hosted).
2. chatgpt.com/plugins → **+** → **Add custom MCP server**. Name "Miracle AI Commerce", URL
   `https://<tunnel>/mcp/store/miracle-agentic-commerce.myshopify.com` (one store) or `https://<tunnel>/mcp` (all
   connected stores), no authentication, tick "I understand and want to continue", **Create as a plugin**. ChatGPT
   lists our 17 tools.
3. In a chat, type `@` and pick the plugin **in every message** that should use it, for example
   `@Miracle AI Commerce mujhe 100 ke andar t-shirt dikhao`. Search tools run without asking (readOnlyHint);
   ChatGPT may ask before cart and checkout tools.
4. The checkout link opens the store's own checkout. On the password-protected dev store, enter the store password in
   that browser first.

Without `@`, ChatGPT uses its own shopping search. Its organic shopping results come from Shopify Catalog (Agentic
Storefronts) and its crawler: only a live store without a password, with the ChatGPT channel switched on in Shopify
admin when Shopify offers it. Listing our plugin in the ChatGPT directory needs OpenAI identity verification, a fixed
public domain and OpenAI's review.

## 13. Test in ChatGPT without a plugin (any plan, also Free)

The AI page `https://<tunnel>/ai/miracle-agentic-commerce.myshopify.com` lists every product shown to AI with prices
and a Buy link per variant (the app's AI platforms page shows the link). Paste it into ChatGPT with the question:

> Read https://<tunnel>/ai/miracle-agentic-commerce.myshopify.com and find me a t-shirt under 100. I want to order it.

ChatGPT reads the page with its web tool and answers from it. As the page tells it, it asks for the size, quantity and
delivery details in the chat and gives a Buy link with them after `#`. The link opens the store's own checkout with the
details filled in; the buyer picks a payment method (Cash on Delivery if the store offers it) and places the order.
Opening a Buy link never orders anything. A development store sits behind a password: open the store and enter its
password in the same browser first, or the link lands on the password page.

With Cash on Delivery on (Settings) every Buy link opens our short Cash on Delivery page instead, with the details
filled in when ChatGPT added them (no checkout page and no store password needed; "pay online" leads to the checkout).
ChatGPT does not always follow the page's guide and may give a plain Buy link: the buyer then types the details there.
"Send code" sends the 6-digit code (test mode: no SMS, the code is under Carts and orders → Test confirmation codes),
and "Place order" with that code creates the order in Shopify. Organic ChatGPT results without the link
are not possible for a development store for the same reason.

## Manual test checklist on the dev store

- [ ] Install → products appear on the Products page; edit a product in Shopify → the change shows within a minute.
- [ ] Chat on the storefront: "mujhe 2000 ke andar kala joota chahiye" → products; add to cart; checkout link opens
      Shopify checkout; a test order shows on the Carts and orders page.
- [ ] COD (test mode): checkout with an Indian address → code in the app admin (Carts and orders), not in the chat → type it
  in the chat → order placed as a Shopify order.
- [ ] COD confirmation from the store's own checkout (Settings → Confirm COD orders from your checkout; needs
  `write_orders`): place a Cash on Delivery order on the storefront checkout → Carts and orders shows it within a minute
  (or the 15-minute sweep) with a test link → open it → Confirm → the Shopify order gets the tag "COD: confirmed".
- [ ] MCP: `POST <app url>/mcp/store/<shop>.myshopify.com` with `tools/list` and `search_products` (docs/04-api.md).
- [ ] Settings → AI shopping off → chat and MCP refuse; on again → they work.
- [ ] Uninstall → chat and MCP stop at once. Reinstall within 48 hours → the store's data is still there. Shopify sends
      `shop/redact` 48 hours after uninstall and everything is deleted then (after 30 days at the latest if it never comes).
