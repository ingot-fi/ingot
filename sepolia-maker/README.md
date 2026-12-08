# Ingot Sepolia sandbox maker Worker

Isolated 24/7 Cloudflare Worker (`ingot-sepolia-maker`) that signs short-lived (`290 s` TTL) EIP-712 `QueueBid` objects for the live Sepolia `AaveV3MakerVault` (`0xbd978ccf5d7C1491757C2EC04b3B0fF58BC2EAd0`) every `2` minutes and posts them to `ingot-rfq-relay-sepolia` (`https://sepolia-relay.ingot.fi`) over a Cloudflare Service Binding.

## Isolation boundary

- Kept strictly outside `rfq-relay/` so the quote relay holds zero private keys and zero signing code paths (`P-07`).
- Hard-fails (`SepoliaOnlyError`) if `CHAIN_ID` is anything other than `11155111`.
- Uses a dedicated, unfunded (`0 ETH`) Sepolia-only quoting key stored as Worker secret `SEPOLIA_MAKER_SIGNER_KEY` and authorized via `AaveV3MakerVault.setSigner()`. It holds no custody rights and cannot withdraw funds.
- `workers_dev` is disabled (`false`). No public HTTP route is exposed.

## Local checks

```bash
npm ci
npm run typecheck
npm test
npm run deploy:dry
```

## Secrets

Set once before enabling quoting:

```bash
npx wrangler secret put SEPOLIA_RPC_URLS
npx wrangler secret put SEPOLIA_MAKER_SIGNER_KEY
```

Then authorize the derived public address on Sepolia `AaveV3MakerVault`:

```bash
cast send 0xbd978ccf5d7C1491757C2EC04b3B0fF58BC2EAd0 "setSigner(address)" <SIGNER_ADDRESS> \
  --rpc-url https://ethereum-sepolia-rpc.publicnode.com --account sepolia-deployer
```
