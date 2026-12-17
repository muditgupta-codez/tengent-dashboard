# Tengent Dashboard

Multi-user dashboard for AWAKE protocol on Anubis Chain (6714) — accounts, wallet
import, live on-chain state, and one-tap automation actions.

## Architecture

- **Express** server (`server.js`) serving server-rendered pages + JSON API.
- **PostgreSQL** (separate Coolify database resource) via `pg`. Schema is created
  on boot: `users`, `sessions`, `wallets`.
- **One wallet per user** is enforced twice: the API refuses a second import and
  the `wallets` table has `UNIQUE (user_id)` (plus `UNIQUE (address)` so the same
  wallet cannot be linked by two accounts).
- **Wallet import** supports:
  - `kind: "key"` — a 32-byte private key, stored encrypted with **AES-256-GCM**
    (`WALLET_MASTER_KEY`). It is never returned by the API. Actions sign locally
    with this key on the server.
  - `kind: "watch"` — an address only; dashboard works, actions are refused.
  - Seed phrases / mnemonics are not accepted — a single-account key limits the
    blast radius.
- **Live state** is read from the Anubis RPCs (with fallbacks) using the verified
  contract addresses and ABIs from the bot project: DAI balance, active/pending/
  queued Power, daily quota via the lens, and LGNS / AiLGNS burn parameters.
- **Actions** (`/api/actions/participate`, `/api/actions/burn`) preflight checks
  on-chain, approve the exact amount if needed, send, and wait for a receipt.

## Environment

| Variable | Meaning |
| --- | --- |
| `DATABASE_URL` | Postgres connection string (Coolify internal DB URL). |
| `WALLET_MASTER_KEY` | 64 hex chars (32 bytes) — AES-256-GCM key for imported private keys. Required in production. Losing it makes stored keys unrecoverable. |
| `PORT` | HTTP port (default `3000`). |
| `ANUBIS_RPC_URL` | Optional RPC override; defaults to `https://rpc2.anubispace.org` + fallbacks. |
| `POWER_LEDGER_CONTRACT`, `POWER_LENS_CONTRACT`, `DAI_TOKEN`, `LGNS_TOKEN`, `AILGNS_TOKEN` | Optional address overrides (mainnet defaults built in). |
| `BURN_SLIPPAGE_BPS` | AiLGNS `minPower` tolerance (default `500` = 5%). |
| `BURN_DEADLINE_SECONDS` | AiLGNS deadline (default `600`). |

## Run locally

```bash
npm install
DATABASE_URL=postgres://user:pass@localhost:5432/tengent \
WALLET_MASTER_KEY=$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))') \
npm start
```

Deployed on Coolify from this repository (Dockerfile build, port 3000) with a
separate managed Postgres database.
