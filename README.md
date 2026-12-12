<p align="center">
  <img src="apps/web/public/logo.svg" alt="RevAgent" width="260" />
</p>

<p align="center">
  Revenue analytics and an AI analyst for subscription businesses that get paid through <b>Stripe</b>, <b>PayPal</b> and <b>M-Pesa</b>.
</p>

<p align="center">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white" />
  <img alt="Next.js" src="https://img.shields.io/badge/Next.js_16-000000?logo=nextdotjs&logoColor=white" />
  <img alt="Fastify" src="https://img.shields.io/badge/Fastify_5-000000?logo=fastify&logoColor=white" />
  <img alt="PostgreSQL" src="https://img.shields.io/badge/PostgreSQL_17-4169E1?logo=postgresql&logoColor=white" />
  <img alt="Stripe" src="https://img.shields.io/badge/Stripe-635BFF?logo=stripe&logoColor=white" />
  <img alt="PayPal" src="https://img.shields.io/badge/PayPal-003087?logo=paypal&logoColor=white" />
  <img alt="M-Pesa" src="https://img.shields.io/badge/M--Pesa-4CAF50" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-8e51ff" />
</p>

<p align="center">
  <img src="docs/revagent-demo.gif" alt="RevAgent dashboard, insights, forecasts and currency settings reporting in Kenya Shillings" width="880" />
</p>

RevAgent collects every payment event from Stripe, PayPal and M-Pesa into one ledger, then turns it into the numbers a subscription business runs on: monthly recurring revenue, churn, net revenue retention, cohorts and a 90-day forecast. You can ask an AI analyst about those numbers, and it can propose follow-ups such as retrying a failed card or sending an M-Pesa payment prompt. Nothing that moves money runs until a person approves it.

The demo above runs on generated data reported in Kenya Shillings.

## Features

- **One ledger for three payment rails.** Card subscriptions through Stripe, PayPal subscriptions and one-off payments, and M-Pesa STK push and paybill payments all land in the same tables.
- **Revenue metrics you can trace.** MRR, ARR, churn, NRR, ARPU, the MRR waterfall, cohorts and segment health are computed from recorded movements (`new`, `expansion`, `contraction`, `churn`, `reactivation`), so every figure adds up.
- **Forecasts with honest ranges.** A Holt trend model fitted to daily MRR gives 30, 60 and 90 day projections with 80% and 95% prediction intervals.
- **Payment risk signals.** At-risk accounts, anomalies and churn signals come from payment data: failed and past-due payments, scheduled cancellations, disputes, downgrades and M-Pesa renewals that are due.
- **AI analyst with human approval.** Claude (or OpenAI) answers from read-only ledger tools. Its one write tool proposes actions, which are validated and wait in Approvals until someone approves or rejects them.
- **Settings in the app.** Connect Stripe, PayPal and M-Pesa from the Settings page. Keys are encrypted at rest and apply without a restart. Choose the reporting currency and the exchange rate for every currency you accept.
- **M-Pesa billing.** Subscriptions renew by STK push or by a paybill payment that quotes the account reference. Unpaid subscriptions go past due and churn after a grace period.

## Architecture

<p align="center">
  <img src="apps/web/public/revagent-architecture.svg" alt="RevAgent architecture" width="900" />
</p>

| Part | Stack |
|---|---|
| `apps/web` | Next.js 16, React 19, Tailwind CSS 4, Recharts. A server-side proxy adds the API token, so it never reaches the browser |
| `apps/api` | Fastify 5, TypeScript, Drizzle ORM, PostgreSQL 17, Zod |
| Payments | Stripe SDK, PayPal REST API, Safaricom Daraja |
| AI | Anthropic Claude by default, OpenAI optional |

## From payment to decision

<p align="center">
  <img src="apps/web/public/revagent-payment-to-decision.svg" alt="From payment event to approved action" width="900" />
</p>

| | Stripe | PayPal | M-Pesa (Daraja) |
|---|---|---|---|
| Authenticity | `Stripe-Signature` checked against the raw body | RSA-SHA256 over the transmission id, time, webhook id and CRC32 of the raw body; the certificate must come from `paypal.com` | Callbacks are unsigned, so every reported success is confirmed with an STK Query first. Callback URLs carry a secret token and can be limited to an IP allowlist |
| Duplicates | Event id | Event id | Checkout request id or transaction id |
| Out of order | Older subscription states are ignored | Same | Server-side state machine |

Card details never reach RevAgent: they go through Stripe's Payment Element or PayPal's hosted card fields. Pending M-Pesa requests are reconciled every minute and time out after 15 minutes. Background jobs take a Postgres advisory lock, so several API instances can run side by side.

## Getting started

Requirements: Node.js 22.12 or newer, and PostgreSQL 15 or newer (or Docker).

```bash
cp .env.example .env
# set ADMIN_API_TOKEN and SETTINGS_ENCRYPTION_KEY (openssl rand -hex 32 for each)
docker compose up -d db
npm install
npm run db:migrate --workspace @revagent/api
npm run db:seed --workspace @revagent/api    # optional demo data, refuses to run in production
npm run dev:api
npm run dev:web                               # http://localhost:3000
```

Or run everything in containers with `docker compose up --build`. In production the dashboard asks for `DASHBOARD_USER` and `DASHBOARD_PASSWORD`, and refuses to start without them.

### Connecting payments

Open **Settings, Payment providers**, paste your keys and press **Test connection**. Each provider card shows the webhook or callback URL to add in that provider's dashboard.

- **Stripe:** publishable key, secret key and the webhook signing secret.
- **PayPal:** client id, client secret and the webhook id.
- **M-Pesa:** Daraja consumer key and secret, shortcode and passkey. RevAgent generates the secret callback URLs. For paybill renewals, run `npm run mpesa:register-c2b --workspace @revagent/api`.

`npm run plans:sync --workspace @revagent/api` creates the plan catalog's Stripe prices and PayPal plans. Values in `.env` still work and are used whenever Settings has none.

### Currencies

Under **Settings, Currencies** pick the reporting currency and add a rate for each currency you charge in. Changing the reporting currency restates the whole ledger at the current rates, and the dashboard follows (KES shows as KSh). RevAgent refuses to record a payment in a currency without a rate rather than guessing.

## Tests

```bash
npm test --workspace @revagent/api                                  # in-process Postgres (PGlite)
TEST_DATABASE_URL=postgres://user:pass@localhost:5432/postgres \
  npm test --workspace @revagent/api                                # real PostgreSQL, one throwaway database per file
```

The suite covers money and Daraja formatting, the ledger state machine, webhook signatures (real Stripe test signatures and a generated RSA key for PayPal), the full M-Pesa flow against a fake Daraja server, encrypted settings and currency restatement, analytics consistency on seeded data, and the agent loop with a scripted model. CI runs it against both databases and builds the web app.

## Project layout

```
apps/
  api/        Fastify API: ledger, providers, analytics, agent, settings, jobs
    drizzle/  SQL migrations
    test/     Vitest suites
  web/        Next.js dashboard and checkout
docs/         Demo recording
```

## Limitations

- Stripe discounts and coupons are not subtracted from MRR yet.
- Payments in other currencies are converted at the rate stored when they happened. Changing the reporting currency restates history at the current rates.
- The M-Pesa callback formats follow Safaricom's published SDKs and sandbox behaviour. Test against the Daraja sandbox before going live.
- PayPal card fields are used for one-off payments. PayPal subscriptions go through the PayPal button.
- One business per deployment. The dashboard uses HTTP Basic Auth, so put it behind your own SSO for a team.
- Risk scores, anomalies and growth opportunities are rules over payment data, not predictions. They do not use product usage.

## License

[MIT](LICENSE)
