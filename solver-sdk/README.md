# `@ingot-fi/solver-sdk`

Drop-in, zero-trust TypeScript SDK for **CoW Protocol solvers** and **DEX aggregators** (KyberSwap, ParaSwap, 1inch) to source instant exit liquidity from Ingot (`ingot.fi`) backed JIT by Aave v3.

## Zero-Trust Guarantees

The SDK contains **no private keys** and **no signing code**. Every quote returned by `rfq-relay` is independently re-verified client-side before any interaction is emitted:

1. Recomputes the EIP-712 `bidHash` (`"Ingot"` domain) and checks exact match.
2. Recomputes exact `BigInt` floor-gross / ceil-fee `quotePayout` (`seller + fee == gross <= face`).
3. Enforces allow-listed target (`QueueRFQ` for tickets; registered adapter for 1-TX liquid exits).
4. Checks `call.data` byte-for-byte against locally ABI-encoded calldata (`fillBid`, `requestAndFillStETH`, or `requestAndFill`).
5. Applies explicit rounding slack (e.g. `4 wei` for rebasing `stETH`) and rejects quotes below the minimum remaining TTL (`12 s` default).

## Quick Example (CoW Protocol Solver)

```ts
import { IngotRelayClient, IngotSolverAdapter } from "@ingot-fi/solver-sdk";

const client = new IngotRelayClient({
  relayUrl: "https://api.ingot.fi",
  queueRfq: "0x9Abc87b4C809b1168061cF702A9101c39c3c3Cb8",
});

const solver = new IngotSolverAdapter(client, [
  {
    id: "lido-steth-weth",
    kind: "lido-steth",
    sellToken: "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84",
    buyToken: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    adapter: "0x8A209466a22d6C43c1305B5391D91De6F719Ffd4",
    estimatedGas: 725_000n,
    roundingSlackWei: 4n,
  },
]);

const candidate = await solver.solveCowOrder(order, {
  benchmarkBuyAmount: bestCurveOut,
  requireBeatBenchmark: true,
});
// candidate.interactions -> ready for GPv2Settlement.settle(...)
```

## Scripts

```powershell
npm install
npm run typecheck
npm test
npm run build
```
