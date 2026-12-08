// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {QueueRFQ} from "../src/QueueRFQ.sol";
import {LidoWithdrawalAdapter} from "../src/adapters/LidoWithdrawalAdapter.sol";
import {AaveV3MakerVault} from "../src/maker/AaveV3MakerVault.sol";
import {TestnetAavePool, TestnetAToken, TestnetLidoQueue, TestnetToken} from "./DeployTestnet.s.sol";

interface VmDemo {
    function addr(uint256 privateKey) external pure returns (address);
    function sign(uint256 privateKey, bytes32 digest) external pure returns (uint8 v, bytes32 r, bytes32 s);
    function startBroadcast() external;
    function stopBroadcast() external;
}

/// @title RunSepoliaDemoFill
/// @notice Executes one atomic EIP-1271 + JIT Aave v3 callback fill (`100 tstETH -> 99.7334 tWETH`)
///         against the live Sourcify-verified Sepolia deployment (`deployments/sepolia.json`).
/// @dev Strictly gated to Sepolia (`chainId == 11155111`). Rotates `AaveV3MakerVault.signer` back to
///      `owner` in the final transaction so the ephemeral demo key is immediately invalidated.
contract RunSepoliaDemoFill {
    VmDemo internal constant vm = VmDemo(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 internal constant SECP256K1_N =
        0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    uint256 internal constant SECP256K1N_HALF =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    // Live Sourcify-verified Sepolia contracts (blocks 12297785 to 12297786)
    address internal constant QUEUE_RFQ = 0x3601FF8Bc0A9F088B6F5268353182E3bE827630A;
    address internal constant LIDO_ADAPTER = 0x8A4fe64B29cDD1B4BC50868D2F4f1d3CBbeBC280;
    address internal constant MAKER_VAULT = 0xbd978ccf5d7C1491757C2EC04b3B0fF58BC2EAd0;
    address internal constant MOCK_WETH = 0xcA2263B6eE6474e9D80e7df2FAEF1DfA9955Fbd7;
    address internal constant MOCK_STETH = 0xfe632940e60356EBBc4A9c1B268FE93Ec056f0a6;
    address internal constant MOCK_LIDO_QUEUE = 0x1D974C211518EE80AE10ed3D8728D506C994E147;
    address internal constant MOCK_AAVE_POOL = 0x8a02fe478c292E4Df6c5437F694BaEb7c3065B3d;
    address internal constant MOCK_AWETH = 0xF3F6e1e6322dBf2F53edB792BC59DFF62bdACBBe;

    uint256 internal constant FACE_WEI = 100 ether;
    uint32 internal constant DISCOUNT_CBP = 2466; // 24.66 bps (10% APR over 9 days)

    error SepoliaOnly();
    error DemoAssertionFailed(string check);

    struct DemoReceipt {
        uint256 requestId;
        uint256 faceValue;
        uint256 grossPayout;
        uint256 sellerPayout;
        uint256 protocolFee;
        uint256 singletonWethAfter;
        uint256 vaultAWethBefore;
        uint256 vaultAWethAfter;
        address ticketOwnerAfter;
    }

    function run() external returns (DemoReceipt memory receipt) {
        if (block.chainid != 11155111) revert SepoliaOnly();

        QueueRFQ rfq = QueueRFQ(QUEUE_RFQ);
        LidoWithdrawalAdapter adapter = LidoWithdrawalAdapter(LIDO_ADAPTER);
        AaveV3MakerVault vault = AaveV3MakerVault(MAKER_VAULT);
        TestnetToken weth = TestnetToken(MOCK_WETH);
        TestnetToken stEth = TestnetToken(MOCK_STETH);
        TestnetLidoQueue lidoQueue = TestnetLidoQueue(MOCK_LIDO_QUEUE);
        TestnetAavePool aavePool = TestnetAavePool(MOCK_AAVE_POOL);
        TestnetAToken aWeth = TestnetAToken(MOCK_AWETH);

        address owner = vault.owner();
        // Ephemeral Sepolia-only demo signer key rotated back to `owner` right after the fill.
        uint256 demoSignerPk = uint256(keccak256(abi.encodePacked("ingot.sepolia.demo.signer.v1", block.chainid, block.number)));
        address demoSigner = vm.addr(demoSignerPk);

        (uint256 expectedGross, uint256 expectedFee, uint256 expectedSeller) = rfq.quotePayout(FACE_WEI, DISCOUNT_CBP);

        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid({
            maker: MAKER_VAULT,
            recipient: owner,
            adapter: LIDO_ADAPTER,
            payoutToken: MOCK_WETH,
            discountCbp: DISCOUNT_CBP,
            maxQueuePos: lidoQueue.getLastRequestId() + 100,
            minFaceValue: 1 ether,
            maxFaceValue: 500 ether,
            maxTotalFace: 1_000 ether,
            // forge-lint: disable-next-line(block-timestamp)
            deadline: block.timestamp + 3600,
            nonce: block.number,
            requireSafe: true,
            allowClaimable: false,
            useCallback: true
        });

        bytes32 digest = rfq.hashDigest(bid);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(demoSignerPk, digest);
        uint256 sVal = uint256(s);
        if (sVal > SECP256K1N_HALF) {
            s = bytes32(SECP256K1_N - sVal);
            v = v == 27 ? 28 : 27;
        }
        bytes memory sig = abi.encodePacked(r, s, v);

        vm.startBroadcast();
        // 1. Fund AaveV3MakerVault idle liquidity inside TestnetAavePool if below 200 atWETH.
        if (aWeth.balanceOf(MAKER_VAULT) < 200 ether) {
            weth.mint(owner, 1_000 ether);
            weth.approve(MOCK_AAVE_POOL, 1_000 ether);
            aavePool.supply(MOCK_WETH, 1_000 ether, MAKER_VAULT, 0);
        }

        // 2. Configure vault allowlist, caps, and temporary EIP-1271 demo signer.
        if (!vault.adapterAllowed(LIDO_ADAPTER)) {
            vault.setAdapterAllowed(LIDO_ADAPTER, true);
        }
        if (vault.maxPerFill(MOCK_WETH) < 500 ether) {
            vault.setMaxPerFill(MOCK_WETH, 500 ether);
        }
        if (vault.maxPerPeriod(MOCK_WETH) < 2_000 ether) {
            vault.setMaxPerPeriod(MOCK_WETH, 2_000 ether);
        }
        vault.setSigner(demoSigner);

        uint256 aWethBefore = aWeth.balanceOf(MAKER_VAULT);

        // 3. Mint 100 tstETH, approve LidoWithdrawalAdapter, and execute 1-tx atomic fill.
        stEth.mint(owner, FACE_WEI);
        stEth.approve(LIDO_ADAPTER, FACE_WEI);
        (uint256 reqId, uint256 sellerOut, uint256 feeOut) =
            adapter.requestAndFillStETH(FACE_WEI, bid, sig, expectedSeller, "");

        // 4. Immediately rotate signer back to owner, invalidating the ephemeral demo key.
        vault.setSigner(owner);
        vm.stopBroadcast();

        uint256 aWethAfter = aWeth.balanceOf(MAKER_VAULT);
        uint256 singletonWethAfter = weth.balanceOf(QUEUE_RFQ);
        address ticketOwnerAfter = lidoQueue.ownerOf(reqId);

        if (sellerOut + feeOut != expectedGross || expectedGross > FACE_WEI) {
            revert DemoAssertionFailed("conservation");
        }
        if (sellerOut != expectedSeller || feeOut != expectedFee) {
            revert DemoAssertionFailed("payoutMismatch");
        }
        if (singletonWethAfter != 0 || stEth.balanceOf(QUEUE_RFQ) != 0) {
            revert DemoAssertionFailed("zeroTvl");
        }
        if (ticketOwnerAfter != owner) {
            revert DemoAssertionFailed("ticketOwner");
        }
        if (aWethBefore - aWethAfter != expectedGross) {
            revert DemoAssertionFailed("jitUnwind");
        }

        receipt = DemoReceipt({
            requestId: reqId,
            faceValue: FACE_WEI,
            grossPayout: expectedGross,
            sellerPayout: sellerOut,
            protocolFee: feeOut,
            singletonWethAfter: singletonWethAfter,
            vaultAWethBefore: aWethBefore,
            vaultAWethAfter: aWethAfter,
            ticketOwnerAfter: ticketOwnerAfter
        });
    }
}
