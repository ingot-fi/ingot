# Ingot operations and incident runbook

This runbook covers the zero-key Cloudflare Worker RFQ relay (`rfq-relay/`), the static website (`site/`), maker vault operations (`AaveV3MakerVault`), and pre-launch checks.

## 1. Architecture and security boundary

- `rfq-relay` (`ingot-rfq-relay`) holds zero private keys and zero user funds (`P-07`). Never upload signing keys as Worker secrets.
- Required runtime secrets (set via `wrangler secret put`, never committed):
  - `RPC_URLS`: comma-separated list of at least three independent HTTPS Ethereum JSON-RPC endpoints for 2-of-3 quorum.
  - `ADMIN_TOKEN`: high-entropy random string (`>= 32` bytes) for `POST /v1/admin/pause` and `POST /v1/admin/makers`.
- Worker tier. Run `ingot-rfq-relay` on Cloudflare Workers Paid (`1,000` subrequests per invocation). `Multicall3.aggregate3` batches read-only `eth_call` getters, and `MAX_BLOCKS_PER_TICK` caps cron `eth_getLogs` catch-up at `50` blocks per tick.
- Binding IDs live in `rfq-relay/wrangler.jsonc`. Static site routing lives in `site/wrangler.jsonc`.

## 2. Deployment and configuration

### Rotating `RPC_URLS`

Free public Ethereum RPC endpoints share Cloudflare egress IP limits and trigger `RpcQuorumError` failures under quorum reads. Use three independent API-keyed HTTPS providers before routing live traffic:

```bash
cd rfq-relay
npx wrangler secret put RPC_URLS
# https://eth-mainnet.g.alchemy.com/v2/KEY1,https://YOUR.quiknode.pro/KEY2,https://mainnet.infura.io/v3/KEY3
```

### Public testnet dry-run (Sepolia or Hoodi)

To deploy an isolated sandbox pairing unmodified `v1-core` contracts with faucet mock queues (`DeployTestnet` reverts `MainnetForbidden()` on chain ID `1`):

```bash
cd contracts
FEE_RECIPIENT=0xYourTestnetRecipient \
  forge script script/DeployTestnet.s.sol:DeployTestnet \
  --rpc-url https://ethereum-sepolia-rpc.publicnode.com \
  --broadcast
```

Live Sourcify-verified Sepolia addresses are recorded in `deployments/sepolia.json` (`QueueRFQ` `0x3601FF8Bc0A9F088B6F5268353182E3bE827630A`, blocks `12297785` to `12297786`). Deterministic dry-run addresses remain in `deployments/sepolia.dryrun.json`.

### Maker remote signer proxy

Run `scripts/signer_proxy.py` (`web3signer`, `web3signer-rest`, or stdlib SigV4 `aws-kms`) between `maker_bot.py` and the desk's KMS or HSM per [ADR-0003](adr/0003-remote-maker-signer.md). See `maker-kit/README.md` for flags and policy bounds.

## 3. Structured log events and alert thresholds

`rfq-relay` emits structured JSON logs with Workers Observability enabled (`head_sampling_rate: 0.2` for traces). Configure alerts on these events:

| Event name | Level | Trigger condition | Immediate operator action |
|---|---|---|---|
| `rpc_quorum_failed` / `rpc_quorum_error` | `warn` | `> 5` events in `5 min` | Check upstream RPC provider health and rate limits; rotate failing URL in `RPC_URLS`. |
| `maker_auto_paused` | `warn` | Any occurrence | Inspect maker vault balance, Aave liquidity, and allowance; confirm with desk before re-enabling via `POST /v1/admin/makers`. |
| `cron_sync_failed` | `error` | `>= 3` consecutive minutes | Inspect logged `RpcQuorumError` message, verify `RPC_URLS` quorum, and check D1 `cursor` lag against Ethereum head. |
| `cron_sync` with `reorgRolledBackFrom != null` | `info` | Depth `> 3` blocks | Inspect reorged `fills` and verify surviving `bids.filled_face` matches on-chain `QueueRFQ.filledFaceValue`. |
| `cron_sync` with `lidoPausedBunker: true` | `info` | Any occurrence | Confirm Lido withdrawal queue bunker/pause state on chain; keep Lido `BidBook` paused until cleared. |
| `unhandled_error` | `error` | Any occurrence | Inspect Worker trace for HTTP `500`; do not expose stack traces to clients. |

## 4. Emergency response procedures

### Pause a market order book (immediate, off-chain)

```bash
curl -X POST https://relay.ingot.fi/v1/admin/pause \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"adapter":"0x536def043e8f4C4D717e046EF9ca93E2d1330fF9","payoutToken":"0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2","action":"pause","reason":"admin","durationSec":3600}'
```

Reminder. Off-chain relay pauses stop new quotes from being served. Already-distributed signed bids remain fillable on chain until `deadline` unless cancelled on chain.

### Compromised maker hot quoting key

Execute in this order:

1. Call `AaveV3MakerVault.pause()` from the hot key or owner Safe (one-way stop; blocks `isValidSignature` and `onQueueRFQFill` immediately).
2. From the Safe owner, call `AaveV3MakerVault.setSigner(newSigner)` to rotate the quoting key and invalidate every previous signature.
3. Optional: call `AaveV3MakerVault.setMinValidNonce(newMin)` from the Safe owner to invalidate old nonces on `QueueRFQ`.
4. Pause or revoke the maker in `rfq-relay` via `POST /v1/admin/makers` with `{"address":"0xVault","status":"paused"}`.
5. Resume only after rotating the remote `SIGNER_URL` key store (`setPaused(false)` from the Safe owner).

### D1 cursor lag or manual reorg check

```sql
SELECT chain_id, last_block, last_block_hash FROM cursor;
SELECT block_number, block_hash FROM indexed_blocks ORDER BY block_number DESC LIMIT 10;
SELECT count(*) AS live_bids FROM bids WHERE status = 'live';
```

### Recycling finalized Lido claims (maker Safe)

Generate an unsigned Safe Transaction Builder JSON batch (zero keys required):

```bash
python scripts/claim_builder.py \
  --recipient 0xYourSafe \
  --vault 0xYourAaveV3MakerVault \
  --recycle-aave \
  --out safe_claim_batch.json
```

Import `safe_claim_batch.json` into Safe Transaction Builder, verify amounts and targets against Etherscan, simulate before signing, and execute with the Safe threshold.

## 5. Pre-mainnet deployment checklist

Do not run `forge script --broadcast` on chain ID `1` until every gate below is signed off:

1. External third-party human security review completed on frozen `v1-core` (`909` SLOC, [ADR-0001](adr/0001-v1-core-scope.md)).
2. Production Safe multisig provisioned for `FEE_RECIPIENT`.
3. `DeployQueueRFQ.s.sol` dry-run simulated with the production Safe `FEE_RECIPIENT` and `PROTOCOL_FEE_CBP=200` (`DEPLOY_EXTENSIONS=false`).
4. `deployments/mainnet.json` committed with live verified addresses and Sourcify/Etherscan verification completed.
5. `rfq-relay/wrangler.jsonc` `QUEUE_RFQ_ADDRESS` and KV `cfg:adapters:1` updated to live mainnet addresses.
6. Workers Paid tier active with three independent API-keyed `RPC_URLS` endpoints and `ADMIN_TOKEN` configured.
7. Domain DNSSEC verified active (`AD=True`).
