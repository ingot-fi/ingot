# Ingot Production RFQ Quote Relay (`rfq-relay`)

Zero-key, zero-custody Cloudflare Workers order-book relay implementing Audit v2 §5 (`contracts/SECURITY_AUDIT_V2.md`).

> **Security invariant (P-07):** This Worker holds **no private keys**, **no funds**, and **zero signing code paths**. A compromised relay can only censor or return a worse quote; clients always re-derive payouts client-side and pass exact `minSellerPayout` to `QueueRFQ.fillBid`.

## Architecture

- **Worker (`src/index.ts`)**: Validates requests (streamed `<= 4 KB` JSON bodies, strict EIP-55 addresses, canonical decimal `uint256` strings, unknown fields rejected), checks rate limits, verifies signatures via EIP-712 (`"Ingot"` domain) or EIP-1271 (`from = QueueRFQ`, `gas = 200_000` for `N-05`/`N-06`), and simulates top-3 quotes before returning calldata.
- **SQLite Durable Objects**:
  - `BidBook` (`src/bid-book.ts`): one instance per `{chainId}:{adapter}:{payoutToken}`. Strongly consistent matching (`discountCbp ASC`), budget updates, D1 cold-start hydration, oracle/bunker pause (`N-14`), and deadline alarms.
  - `MakerGate` (`src/maker-gate.ts`): one instance per maker address. Idempotent live-bid slot cap (deadline auto-pruned), 60 s single-use cancel-signature replay cache, and simulation `fail_score` auto-pause.
- **Multi-provider RPC quorum (`src/rpc.ts`)**: pins `eth_call` / `eth_getCode` to a common block and requires `>= 2` of 3 providers to agree (fails closed with HTTP `503` otherwise; never fabricates fallback values).
- **D1 (`migrations/0001_init.sql`)**: durable `makers`, `bids`, `fills`, `cursor`, and `indexed_blocks` tables.
- **KV (`RELAY_KV`)**: `cfg:adapters:{chainId}`, `cfg:limits`, `queues:{chainId}` (12 s fresh), `queues:{chainId}:last_good` (5 min stale-while-error), `maker:{address}` (60 s status cache, immediately overwritten on pause/revoke).
- **Cron (`src/indexer.ts`, every 1 min)**: 2-block finality log indexer (`BidFilled`, `NonceCancelled`, `MinNonceUpdated`), reorg rollback & live-bid restoration from D1, Lido bunker / `AccountingOracle` report-window pause (`N-14`), and proactive `/v1/queues` cache refresh.

## Endpoints

| Method & Path | Description |
|---|---|
| `GET /v1/health` | Liveness check (`signingEnabled: false`) |
| `POST /v1/bids` | Submit a maker-signed EIP-712 bid (`201`, `400`, `401`, `403`, `409`, `413`, `415`, `422`, `429`, `503`) |
| `DELETE /v1/bids/:hash` | Off-chain cancellation with `X-Signature` (EIP-712 `IngotRelay` `CancelBid`) + `X-Issued-At` (`±60 s`, single use) |
| `GET /v1/quote?adapter=0x…&ticketId=…[&seller=0x…]` | Best simulated fillable bid + `QueueRFQ.fillBid` calldata |
| `GET /v1/quote?adapter=0x…&stETH=…[&seller=0x…]` | 1-TX liquid Lido exit (`LidoWithdrawalAdapter.requestAndFillStETH` calldata) |
| `GET /v1/queues` | Read-only market snapshot (12 s fresh, `<= 5 min` `stale: true`, then `503` + `Retry-After`) |
| `GET /v1/makers/:address/tickets?status=claimable` | Advisory feed for the maker-side auto-claimer daemon |
| `POST /v1/admin/pause` | Operator pause/unpause (`Authorization: Bearer <ADMIN_TOKEN>`) |
| `POST /v1/admin/makers` | Admit/pause/revoke a maker (`Authorization: Bearer <ADMIN_TOKEN>`) |

## Local Verification

```powershell
npm install
npm run types        # regenerate worker-configuration.d.ts after wrangler.jsonc changes
npm run typecheck    # tsc --noEmit (strict)
npm test             # vitest run (uses real node:sqlite for D1 + DOs)
npm run deploy:dry   # bundle check without deploying
```

## Production Setup (do NOT commit secrets)

1. Provision D1 (`wrangler d1 create ingot-relay`) and KV (`wrangler kv namespace create RELAY_KV`), then replace placeholder IDs in `wrangler.jsonc` and run `npm run types`.
2. Update `QUEUE_RFQ_ADDRESS` in `wrangler.jsonc` after live contract deployment.
3. Apply migrations: `wrangler d1 migrations apply ingot-relay --remote`.
4. Set secrets (never in `wrangler.jsonc`):
   - `wrangler secret put RPC_URLS` (comma-separated 3 independent HTTPS Ethereum RPC URLs)
   - `wrangler secret put ADMIN_TOKEN` (32+ byte random bearer token)
5. Seed `cfg:adapters:1` in KV with the active EIP-55 adapter allow-list.
6. Deploy: `wrangler deploy`.
