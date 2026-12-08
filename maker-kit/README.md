# Ingot maker kit

Containerized quoting bot (`scripts/maker_bot.py`) and policy-enforcing remote EIP-712 signer proxy (`scripts/signer_proxy.py`).

## Security rule (ADR-0003 and Audit v2 section 5.5)

Plaintext private keys are blocked on Ethereum mainnet (`chainId == 1`). Live quoting requires an external HTTP signer configured via `SIGNER_URL` (with `SIGNER_AUTH_TOKEN` bearer authentication).

## 1. Zero-risk shadow mode (default)

```bash
docker compose -f maker-kit/docker-compose.yml up --build
```

Shadow mode reads live Lido, Aave v3, and spot-exit data, runs all circuit breakers (`LIDO_BUNKER_ACTIVE`, `LIDO_QUEUE_PAUSED`, Aave WETH utilization, `wstETH` depeg), and logs modelled quotes without signing or posting to any relay.

## 2. Remote signer proxy (`scripts/signer_proxy.py`)

`signer_proxy.py` holds zero private keys. Before forwarding any signature request it:

- Verifies `Authorization: Bearer <SIGNER_AUTH_TOKEN>` in constant time (`hmac.compare_digest`).
- Independently recomputes the canonical EIP-712 digest for `QueueBid` (`Ingot` v1) and `CancelBid` (`IngotRelay` v1) and rejects tampered `digest` fields (no blind signing).
- Enforces pinned `chainId`, `verifyingContract`, `maker`, optional `recipient`, adapter and token allowlists, discount bounds (`min` and `max` cbp), single-ticket and total face caps, TTL ceiling, `requireSafe == true`, and `allowClaimable == false`.
- Enforces EIP-2 low-S (`s <= secp256k1n / 2`) and checks that the recovered address equals `--signer-address`.

### Option A. AWS KMS (`ECC_SECG_P256K1`)

Uses Python stdlib AWS SigV4 (no `boto3` dependency). Create an asymmetric `SIGN_VERIFY` key with spec `ECC_SECG_P256K1`, restrict IAM `kms:Sign` to this service role, and run:

```bash
export AWS_ACCESS_KEY_ID=...
export AWS_SECRET_ACCESS_KEY=...
export SIGNER_AUTH_TOKEN=$(openssl rand -hex 32)

python scripts/signer_proxy.py \
  --backend aws-kms \
  --kms-key-id arn:aws:kms:us-east-1:123456789012:key/your-key-id \
  --aws-region us-east-1 \
  --signer-address 0xYourKmsDerivedAddress \
  --chain-id 1 \
  --rfq 0xDC2D00E7afe13017F712E0fC4c3A7fE53566b7dd \
  --allowed-maker 0xYourAaveV3MakerVault \
  --allowed-recipient 0xYourSafe \
  --allowed-adapters 0x536def043e8f4C4D717e046EF9ca93E2d1330fF9 \
  --allowed-payout-tokens 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2 \
  --min-discount-cbp 10 \
  --max-discount-cbp 25000 \
  --max-face-eth 1000 \
  --max-total-face-eth 5000 \
  --max-ttl-sec 300
```

### Option B. ConsenSys Web3Signer (JSON-RPC or REST)

JSON-RPC (`eth_signTypedData_v4`, also compatible with Clef and MPC JSON-RPC gateways):

```bash
python scripts/signer_proxy.py \
  --backend web3signer \
  --upstream-url https://web3signer.internal:9000 \
  --signer-address 0xYourKeyAddress \
  --chain-id 1 \
  --rfq 0xDC2D00E7afe13017F712E0fC4c3A7fE53566b7dd \
  --allowed-maker 0xYourAaveV3MakerVault
```

ETH1 REST (`/api/v1/eth1/sign/{identifier}`):

```bash
python scripts/signer_proxy.py \
  --backend web3signer-rest \
  --upstream-url https://web3signer.internal:9000 \
  --web3signer-id 0xYourSecp256k1PublicKey \
  --signer-address 0xYourKeyAddress \
  --chain-id 1 \
  --rfq 0xDC2D00E7afe13017F712E0fC4c3A7fE53566b7dd \
  --allowed-maker 0xYourAaveV3MakerVault
```

By default `web3signer-rest` sends the 66-byte EIP-712 preimage (`0x1901 || domainSeparator || structHash`) so Web3Signer applies its standard Keccak-256 hash. Pass `--web3signer-raw-digest` to send the 32-byte digest with `applyHash: false`.

### Option C. Turnkey or custom HSM HTTP service

Point `SIGNER_URL` directly at your HTTPS endpoint accepting `POST` JSON:

```json
{
  "chainId": 1,
  "verifyingContract": "0x...",
  "domain": { "name": "Ingot", "version": "1", "chainId": 1, "verifyingContract": "0x..." },
  "types": { "...": [] },
  "primaryType": "QueueBid",
  "message": { "...": "..." },
  "digest": "0x<32-byte-keccak>"
}
```

Respond with `200 OK` and `{"signature": "0x<65-byte-r-s-v>"}` using low-S (`v` in `27` or `28`).

## 3. Running with the optional Compose signer profile

In production, put TLS in front of `signer-proxy` (`https://`) or run it on loopback (`127.0.0.1:8546`, required by `maker_bot.py` when not using HTTPS):

```bash
docker compose -f maker-kit/docker-compose.yml --profile signer up --build
```
