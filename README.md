# Portfolytics

Portfolytics is a portfolio tracker built around one rule: the ledger is the accounting
truth. You upload statements and activity exports from your brokers; holdings, cash, growth,
money-weighted return (IRR), and diversification are all derived from the resulting ledger.
Broker-reported positions are kept only as evidence to reconcile against.

Your financial data is encrypted with a key derived from your password. The database holds
ciphertext; the operator cannot read it while you are signed out. See
[`docs/PRIVACY_MODEL.md`](docs/PRIVACY_MODEL.md) for exactly what that does and does not
promise.

## Status

The code was imported from a private self-hosted predecessor and is being re-architected for
Vercel and Neon: statement upload only, per-user encryption at rest, no background worker.
[`docs/PLAN.md`](docs/PLAN.md) lists the work packages and their state. Until that plan's
first packages land, parts of the tree still describe the predecessor (a BullMQ worker, a
SnapTrade connector, Docker Compose services).

## Stack

- Next.js App Router and TypeScript
- Postgres with Prisma
- Decimal.js / Prisma Decimal for money, quantities, prices, fees, and FX
- Daily prices from Yahoo Finance, FX from Frankfurter (ECB), identifier lookups from OpenFIGI

## Checks

```bash
npm ci
npm run prisma:generate
npm run typecheck
npm test
npm run lint
npm run build
```

Agents and contributors: start with [`AGENTS.md`](AGENTS.md).
