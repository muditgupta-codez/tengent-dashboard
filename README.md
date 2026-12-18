# Tengent Dashboard

Multi-user dashboard for AWAKE protocol on Anubis Chain (6714) — accounts, wallet
import, live on-chain state, and one-tap automation actions.

## Architecture

- **Express** server (`server.js`) serving server-rendered pages + JSON API.
- **PostgreSQL** (separate Coolify database resource) via `pg`. Schema is created
  on boot: `users`, `sessions`, `wallets`, `wallet_payments`, `watch_settings`,
  `watch_runs`.
- **Multiple wallets per account**: the first wallet is free; each additional
  wallet requires a verified **59 DAI** payment on Anubis Chain to
  `0x54Ac347c0ec8E53B84Fa1f13B975897373DF65A1` from a linked wallet, submitted
  by transaction hash to `POST /api/wallet/payments`. Each unique payment adds
  one wallet slot (enforced by `wallet_payments.tx_hash UNIQUE`). Wallet
  addresses remain globally unique so the same address cannot be linked twice.
  The dashboard has a wallet selector and per-wallet watchers/actions.
- **Wallet import** supports:
  - `kind: "seed"` — a 12/15/18/21/24-word BIP-39 seed phrase. The server
    validates it once, derives the standard first EVM account
    (`m/44'/60'/0'/0/0`, BIP-39 passphrases not supported), and stores only the
    derived 32-byte signing key encrypted with **AES-256-GCM**
    (`WALLET_MASTER_KEY`); the seed phrase itself is never stored or returned.
    Actions sign locally with the derived key on the server.
  - `kind: "watch"` — an address only; dashboard works, actions are refused.
  - Private-key import is not offered.
- **Live state** is read from the Anubis RPCs (with fallbacks) using the verified
  contract addresses and ABIs from the bot project: DAI balance, active/pending/
  queued Power, daily quota via the lens, and LGNS / AiLGNS burn parameters.
- **Actions** (`/api/actions/participate`, `/api/actions/burn`) preflight checks
  on-chain, approve the exact amount if needed, send, and wait for a receipt.
- **Background watchers** (`src/watcher.js`) — one in-process poller for all
  wallets (`GET/PUT /api/watch` configures it per wallet with `walletId` and
  `kind: "dai"` or `"lgns"`). The dashboard shows one watcher card with a
  **DAI / LGNS tab toggle**; each tab has its own enable toggle, per-cycle amount,
  status, hint and recent run history.
  - **DAI**: when at least one account enables it, the poller reads the live
    lens daily quota and `depositsOpen`; each account fires `participate(amount)`
    at most once per 12-hour supply window (windows start at **04:00 and 16:00
    UTC**), atomically claiming `watch_settings.last_fired_cycle` before
    sending.
  - **LGNS**: the `LgnsBurnGate` opens at **03:59 UTC daily**
    (`EpochClock.dayStart() + 43,140s`, where day boundaries are at 16:00 UTC),
    and its 200,000 LGNS daily cap is consumed within the first block or two.
    The lens `burnBudgetRemainingToday()` reads 0 at that opening, so the
    watcher does not use it as a trigger. Instead, once per gate cycle it
    preflights, approves if needed, and pre-signs `burnForPower(amount)` ahead
    of the opening, then polls block timestamps and broadcasts as soon as the
    03:58:59 UTC block is observed so the transaction lands in the 03:59:00 UTC
    block. Each account claims `watch_settings.lgns_last_fired_cycle` before
    preparing. The LGNS cycle key is the preceding 16:00 UTC EpochClock day
    boundary, so each account fires at most once per daily gate opening (not
    again at 04:00 UTC).
  - DAI quota still receives supply twice a day, at 04:00 and 16:00 UTC. The
    DAI cycle key stored in `last_fired_cycle` is the ISO timestamp of the
    current 04:00/16:00 boundary, so an enabled DAI watcher can trigger at both
    daily supply windows as soon as its configured amount fits the live
    remaining supply.
  - For both watchers, preflight-only failures release the claim (no burn tx
    was broadcast); failures after a send-stage transaction keep the claim so
    nothing is double-sent. For LGNS, the pre-signed burn stays in memory until
    the 03:59 UTC broadcast, and its daily claim is released if preparation
    fails or the broadcast window is missed. Only accounts with a signing wallet
    can enable them. Runs are written to `watch_runs` with
    `kind = 'dai' | 'lgns'` and shown in the matching tab.
  - Both watchers for the same wallet run sequentially to avoid nonce
    collisions; different wallets run concurrently. While an LGNS burn is
    being prepared/pre-signed or awaiting its 03:59 UTC broadcast, DAI ticks
    skip that wallet so they cannot consume its nonce.

## Environment

| Variable | Meaning |
| --- | --- |
| `DATABASE_URL` | Postgres connection string (Coolify internal DB URL). |
| `WALLET_MASTER_KEY` | 64 hex chars (32 bytes) — AES-256-GCM key for stored signing keys. Required in production. Losing it makes stored keys unrecoverable. |
| `PORT` | HTTP port (default `3000`). |
| `ANUBIS_RPC_URL` | Optional RPC override; defaults to `https://rpc2.anubispace.org` + fallbacks. |
| `POWER_LEDGER_CONTRACT`, `POWER_LENS_CONTRACT`, `DAI_TOKEN`, `LGNS_TOKEN`, `AILGNS_TOKEN` | Optional address overrides (mainnet defaults built in). |
| `BURN_SLIPPAGE_BPS` | AiLGNS `minPower` tolerance (default `500` = 5%). |
| `BURN_DEADLINE_SECONDS` | AiLGNS deadline (default `600`). |
| `WATCH_WORKER` | Set to `false` to disable the in-process background watcher. |
| `WATCH_POLL_SECONDS` | Quota/budget poll interval while watchers are enabled (default `2`). |
| `WATCH_CONCURRENCY` | Accounts fired in parallel per tick (default `4`). |
| `WATCH_RETRY_DELAY_SECONDS` | Delay after a preflight-only failure before retrying (default `20`). |
| `WATCH_MAX_ATTEMPTS` | Max preflight attempts per account per cycle (default `15`). |
| `LGNS_GATE_PREPARE_LEAD_SECONDS` | How early before 03:59 UTC to preflight/pre-sign LGNS burns (default `30`). |
| `LGNS_GATE_FAST_POLL_LEAD_SECONDS` | How early before 03:59 UTC to start polling block timestamps (default `4`). |
| `LGNS_GATE_FAST_POLL_MS` | Block timestamp poll interval around the LGNS gate opening (default `100`). |
| `LGNS_GATE_GAS_LIMIT` | Explicit gas limit for the pre-signed LGNS burn (default `400000`; required so signing does not simulate the still-closed gate). |
| `LGNS_GATE_GAS_PRICE_GWEI` | Optional fixed gas price for the pre-signed LGNS burn; defaults to the live network gas price. Note: observed successful burns at the 03:59 UTC opening paid 200,000–790,000 gwei in a full block. |

## Run locally

```bash
npm install
DATABASE_URL=postgres://user:pass@localhost:5432/tengent \
WALLET_MASTER_KEY=$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))') \
npm start
```

Deployed on Coolify from this repository (Dockerfile build, port 3000) with a
separate managed Postgres database.
