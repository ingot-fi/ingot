import { describe, expect, it } from "vitest";
import { getAddress, recoverAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  buildQuoteLadder,
  computeBidDigest,
  computeDomainSeparator,
  MAX_TTL_SEC,
  MIN_TTL_SEC,
  normalizeLowS,
  parseMakerConfig,
  runMakerTick,
  SECP256K1N_HALF,
  SEPOLIA_CHAIN_ID,
  SepoliaOnlyError,
  type MakerEnv,
  type SubmitBidEnvelope,
  type VaultChainState,
} from "../src/index.js";

// Deterministic throwaway test key (zero real value, Foundry default #1 style synthetic bytes).
const TEST_PK =
  "0x1111111111111111111111111111111111111111111111111111111111111111" as const;
const TEST_SIGNER = privateKeyToAccount(TEST_PK).address;
const LIVE_SEPOLIA_RFQ = "0x3601FF8Bc0A9F088B6F5268353182E3bE827630A" as const;
const LIVE_SEPOLIA_DOMAIN_SEP =
  "0x02e38fa669782ee8817d3b6f013131970adcd8fcb59c92c9fa13fcfa59bc36f0" as const;
const DEPLOYER = "0x76D499858F3e7c55888a6fdF3522FA58D5893A12" as const;
const ETH = 10n ** 18n;

function baseEnv(overrides: Partial<MakerEnv> = {}): MakerEnv {
  return {
    CHAIN_ID: "11155111",
    RELAY_URL: "https://sepolia-relay.ingot.fi",
    QUEUE_RFQ_ADDRESS: LIVE_SEPOLIA_RFQ,
    MAKER_VAULT_ADDRESS: "0xbd978ccf5d7C1491757C2EC04b3B0fF58BC2EAd0",
    LIDO_ADAPTER_ADDRESS: "0x8A4fe64B29cDD1B4BC50868D2F4f1d3CBbeBC280",
    ETHERFI_ADAPTER_ADDRESS: "0x7173aE29955809E232a3034aB8857Bd5d69EB0d0",
    LIDO_QUEUE_ADDRESS: "0x1D974C211518EE80AE10ed3D8728D506C994E147",
    ETHERFI_QUEUE_ADDRESS: "0x5b23334A4e6D3cb0E2E0C31D10F1Ae6C31c83Bc3",
    WETH_ADDRESS: "0xcA2263B6eE6474e9D80e7df2FAEF1DfA9955Fbd7",
    AWETH_ADDRESS: "0xF3F6e1e6322dBf2F53edB792BC59DFF62bdACBBe",
    PROTOCOL_FEE_CBP: "200",
    BID_TTL_SEC: "290",
    QUEUE_HEADROOM: "1000",
    SEPOLIA_MAKER_SIGNER_KEY: TEST_PK,
    SEPOLIA_RPC_URLS: "https://ethereum-sepolia-rpc.publicnode.com",
    ...overrides,
  };
}

function baseState(overrides: Partial<VaultChainState> = {}): VaultChainState {
  return {
    paused: false,
    signer: TEST_SIGNER,
    ticketRecipient: DEPLOYER,
    lidoAllowed: true,
    etherFiAllowed: false,
    maxPerFill: 500n * ETH,
    availableWei: 900n * ETH,
    lidoLastRequestId: 1n,
    etherFiNextRequestId: 1n,
    ...overrides,
  };
}

describe("sepolia-maker Worker", () => {
  it("matches live Sourcify-verified Sepolia EIP-712 domainSeparator byte-for-byte", () => {
    expect(computeDomainSeparator(LIVE_SEPOLIA_RFQ)).toBe(LIVE_SEPOLIA_DOMAIN_SEP);
  });

  it("hard-rejects Ethereum mainnet and any non-Sepolia chain ID", () => {
    expect(() => parseMakerConfig(baseEnv({ CHAIN_ID: "1" }))).toThrow(SepoliaOnlyError);
    expect(() => parseMakerConfig(baseEnv({ CHAIN_ID: "17000" }))).toThrow(SepoliaOnlyError);
  });

  it("clamps bid TTL strictly within [15, 300] s", () => {
    expect(parseMakerConfig(baseEnv({ BID_TTL_SEC: "9999" })).bidTtlSec).toBe(MAX_TTL_SEC);
    expect(parseMakerConfig(baseEnv({ BID_TTL_SEC: "1" })).bidTtlSec).toBe(MIN_TTL_SEC);
  });

  it("skips cleanly when signer key is missing, vault is paused, or vault.signer differs", async () => {
    const noKeyEnv = baseEnv();
    delete noKeyEnv.SEPOLIA_MAKER_SIGNER_KEY;
    expect(await runMakerTick(noKeyEnv, { stateOverride: baseState() })).toEqual({
      kind: "skipped",
      reason: "missing_signer_key",
    });

    expect(
      await runMakerTick(baseEnv({ SEPOLIA_MAKER_SIGNER_KEY: "not-a-key" }), {
        stateOverride: baseState(),
      }),
    ).toEqual({
      kind: "skipped",
      reason: "invalid_signer_key",
    });

    expect(
      await runMakerTick(baseEnv(), { stateOverride: baseState({ paused: true }) }),
    ).toEqual({
      kind: "skipped",
      reason: "vault_paused",
    });

    expect(
      await runMakerTick(baseEnv(), { stateOverride: baseState({ signer: DEPLOYER }) }),
    ).toEqual({
      kind: "skipped",
      reason: "signer_not_authorized_on_vault",
    });
  });

  it("omits unallowlisted adapters and underfunded tiers", () => {
    const cfg = parseMakerConfig(baseEnv());
    const lidoOnly = buildQuoteLadder(cfg, baseState({ lidoAllowed: true, etherFiAllowed: false }), 1_796_765_000);
    expect(lidoOnly.map((x) => x.spec.id)).toEqual(["lido-standard", "lido-block"]);

    const lowBal = buildQuoteLadder(
      cfg,
      baseState({ lidoAllowed: true, etherFiAllowed: true, availableWei: 50n * ETH }),
      1_796_765_000,
    );
    expect(lowBal.map((x) => x.spec.id)).toEqual(["lido-standard", "etherfi-standard"]);

    const dry = buildQuoteLadder(
      cfg,
      baseState({ lidoAllowed: true, etherFiAllowed: true, availableWei: 0n }),
      1_796_765_000,
    );
    expect(dry).toEqual([]);
  });

  it("signs valid low-s EIP-712 bids matching relay wire schema and strict EIP-55 addresses", async () => {
    const posted: SubmitBidEnvelope[] = [];
    const now = 1_796_765_000;
    const res = await runMakerTick(baseEnv(), {
      nowSec: () => now,
      stateOverride: baseState({ lidoAllowed: true, etherFiAllowed: true }),
      relayFetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as SubmitBidEnvelope;
        posted.push(body);
        return new Response(
          JSON.stringify({ bidHash: "0x" + "11".repeat(32), status: "live", expiresAt: body.bid.deadline }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      },
    });

    expect(res.kind).toBe("submitted");
    if (res.kind === "submitted") {
      expect(res.accepted).toBe(3);
      expect(res.rejected).toBe(0);
    }
    expect(posted).toHaveLength(3);

    const seenNonces = new Set<string>();
    for (const envBody of posted) {
      expect(envBody.chainId).toBe(SEPOLIA_CHAIN_ID);
      expect(envBody.bid.deadline - now).toBe(290);
      expect(envBody.bid.maker).toBe(getAddress(envBody.bid.maker));
      expect(envBody.bid.recipient).toBe(getAddress(envBody.bid.recipient));
      expect(envBody.bid.adapter).toBe(getAddress(envBody.bid.adapter));
      expect(envBody.bid.payoutToken).toBe(getAddress(envBody.bid.payoutToken));
      expect(envBody.bid.useCallback).toBe(true);
      seenNonces.add(envBody.bid.nonce);

      const sig = normalizeLowS(envBody.signature as Hex);
      const s = BigInt(`0x${sig.slice(66, 130)}`);
      const v = Number.parseInt(sig.slice(130, 132), 16);
      expect(s <= SECP256K1N_HALF).toBe(true);
      expect(v === 27 || v === 28).toBe(true);

      const digest = computeBidDigest(LIVE_SEPOLIA_RFQ, envBody.bid);
      const recovered = await recoverAddress({ hash: digest, signature: sig });
      expect(recovered.toLowerCase()).toBe(TEST_SIGNER.toLowerCase());
    }
    expect(seenNonces.size).toBe(3);
  });

  it("emits optional maple-standard and maple-block bids when Maple vars and vault state are active", () => {
    const MAPLE_ADAPTER = "0x1111111111111111111111111111111111111111" as const;
    const MAPLE_WM = "0x2222222222222222222222222222222222222222" as const;
    const MAPLE_VAULT = "0x3333333333333333333333333333333333333333" as const;
    const T_USDC = "0x4444444444444444444444444444444444444444" as const;
    const A_USDC = "0x5555555555555555555555555555555555555555" as const;
    const cfg = parseMakerConfig({
      ...baseEnv(),
      MAPLE_ADAPTER_ADDRESS: MAPLE_ADAPTER,
      MAPLE_WM_ADDRESS: MAPLE_WM,
      MAPLE_MAKER_VAULT_ADDRESS: MAPLE_VAULT,
      USDC_ADDRESS: T_USDC,
      AUSDC_ADDRESS: A_USDC,
    });
    expect(cfg.maple).not.toBeNull();
    const state = baseState({ lidoAllowed: true, etherFiAllowed: true });
    const full = buildQuoteLadder(
      cfg,
      {
        ...state,
        maple: {
          paused: false,
          signer: state.signer,
          ticketRecipient: state.ticketRecipient,
          adapterAllowed: true,
          maxPerFill: 0n,
          availableUsdc: 5_000_000n * 1_000_000n,
          lastRequestId: 12n,
        },
      },
      1_796_765_000,
    );
    expect(full.map((x) => x.spec.id)).toEqual([
      "lido-standard",
      "lido-block",
      "etherfi-standard",
      "maple-standard",
      "maple-block",
    ]);
    const mapleStd = full[3]!.bid;
    expect(mapleStd.maker).toBe(MAPLE_VAULT);
    expect(mapleStd.adapter).toBe(MAPLE_ADAPTER);
    expect(mapleStd.payoutToken).toBe(T_USDC);
    expect(mapleStd.discountCbp).toBe(1557);
    expect(mapleStd.maxQueuePos).toBe("1012");

    // Wrong signer on Maple vault skips Maple tiers cleanly while keeping WETH tiers.
    const wrongSigner = buildQuoteLadder(
      cfg,
      {
        ...state,
        maple: {
          paused: false,
          signer: "0x000000000000000000000000000000000000dEaD",
          ticketRecipient: state.ticketRecipient,
          adapterAllowed: true,
          maxPerFill: 0n,
          availableUsdc: 5_000_000n * 1_000_000n,
          lastRequestId: 12n,
        },
      },
      1_796_765_000,
    );
    expect(wrongSigner.map((x) => x.spec.id)).toEqual([
      "lido-standard",
      "lido-block",
      "etherfi-standard",
    ]);
  });
});
