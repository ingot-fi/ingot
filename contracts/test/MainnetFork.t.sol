// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {IERC20Minimal} from "../src/interfaces/IERC20Minimal.sol";
import {LidoWithdrawalAdapter, ILidoWithdrawalQueue} from "../src/adapters/LidoWithdrawalAdapter.sol";
import {EtherFiWithdrawalAdapter, IEtherFiWithdrawRequestNFT} from "../src/adapters/EtherFiWithdrawalAdapter.sol";
import {AaveV3MakerVault} from "../src/maker/AaveV3MakerVault.sol";

interface IWETH is IERC20Minimal {
    function deposit() external payable;
}

interface IStETH is IERC20Minimal {
    function submit(address _referral) external payable returns (uint256);
}

interface IWstETH is IERC20Minimal {
    function wrap(uint256 _stETHAmount) external returns (uint256);
}

interface IERC721Approve {
    function approve(address to, uint256 tokenId) external;
    function ownerOf(uint256 tokenId) external view returns (address);
    function getLastRequestId() external view returns (uint256);
    function getLastFinalizedRequestId() external view returns (uint256);
}

/// @title MainnetForkTest
/// @notice Live Ethereum Mainnet fork proofs pinned at block 26,581,401 (Dec 7, 2026):
///         1. Real Lido unstETH #143580 (1,000.00 stETH) settled JIT from real Aave v3 aWETH.
///         2. 1-TX pre-queue instant exit for 100 stETH -> Lido queue -> instant WETH.
///         3. 1-TX pre-queue instant exit for 80 wstETH -> Lido queue -> instant WETH.
///         4. Real ether.fi WithdrawRequestNFT #85060 (887.77 ETH) settled JIT from Aave v3 aWETH.
///         5. Veda-style arbitrary-payer spoof attempt against live funded AaveV3MakerVault.
contract MainnetForkTest is TestBase {
    uint256 internal constant FORK_BLOCK = 26_581_401;

    address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address internal constant AWETH = 0x4d5F47FA6A74757f35C14fD3a6Ef8E3C9BC514E8;
    address internal constant AAVE_V3_POOL = 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2;
    address internal constant STETH = 0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84;
    address internal constant WSTETH = 0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0;
    address internal constant LIDO_WQ = 0x889edC2eDab5f40e902b864aD4d7AdE8E412F9B1;
    address internal constant ETHERFI_WQ = 0x7d5706f6ef3F89B3951E23e557CDFBC3239D4E2c;

    uint256 internal constant LIVE_LIDO_NFT = 143_580;     // 1,000.00 stETH (~$1.46M)
    uint256 internal constant LIVE_ETHERFI_NFT = 85_060;   // 887.77 ETH (~$1.29M)

    QueueRFQ internal rfq;
    LidoWithdrawalAdapter internal lidoAdapter;
    EtherFiWithdrawalAdapter internal etherFiAdapter;
    AaveV3MakerVault internal makerVault;

    uint256 internal makerPk = 0xB0B01;
    uint256 internal attackerPk = 0xDEAD9;
    address internal makerOwner;
    address internal feeRecipient = address(0xFEE2026);

    function setUp() public {
        string memory rpc = vm.envOr("ETH_RPC_URL", string("https://ethereum-rpc.publicnode.com"));
        vm.createSelectFork(rpc, FORK_BLOCK);

        makerOwner = vm.addr(makerPk);
        rfq = new QueueRFQ(feeRecipient, 200); // 2.00 bps immutable protocol fee
        lidoAdapter = new LidoWithdrawalAdapter(address(rfq), LIDO_WQ, WETH, STETH, WSTETH);
        etherFiAdapter = new EtherFiWithdrawalAdapter(address(rfq), ETHERFI_WQ, WETH);
        makerVault = new AaveV3MakerVault(makerOwner, address(rfq), AAVE_V3_POOL);

        // Fund makerOwner with 1,500 ETH -> wrap -> deposit 100% into real Aave v3 Pool
        // Maker holds ZERO idle WETH; capital earns Aave v3 base APY until filled JIT.
        vm.deal(makerOwner, 1_500 ether);
        vm.startPrank(makerOwner);
        IWETH(WETH).deposit{value: 1_500 ether}();
        IWETH(WETH).approve(address(makerVault), 1_500 ether);
        makerVault.depositToAave(WETH, 1_500 ether);
        makerVault.setAdapterAllowed(address(lidoAdapter), true);
        makerVault.setAdapterAllowed(address(etherFiAdapter), true);
        vm.stopPrank();
    }

    function _sign(uint256 pk, QueueRFQ.QueueBid memory bid) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, rfq.hashDigest(bid));
        return abi.encodePacked(r, s, v);
    }

    function testFork_LidoUnstETH_143580_WithAaveV3Callback() public {
        address realOwner = IERC721Approve(LIDO_WQ).ownerOf(LIVE_LIDO_NFT);
        assertEq(IERC20Minimal(WETH).balanceOf(address(makerVault)), 0, "0 idle WETH pre-fill");
        uint256 aBalBefore = IERC20Minimal(AWETH).balanceOf(address(makerVault));
        assertTrue(aBalBefore >= 1_500 ether - 2, "aWETH deposited in Aave v3");

        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid({
            maker: address(makerVault),
            recipient: makerOwner,
            adapter: address(lidoAdapter),
            payoutToken: WETH,
            discountCbp: 1000, // 10.00 bps (beats live CoW -17.98 bps by ~8 bps!)
            maxQueuePos: 144_200,
            minFaceValue: 1 ether,
            maxFaceValue: 1_000 ether,
            maxTotalFace: 2_000 ether,
            deadline: block.timestamp + 600,
            nonce: 1,
            requireSafe: true,
            allowClaimable: false,
            useCallback: true
        });
        bytes memory sig = _sign(makerPk, bid);

        uint256 ownerWethBefore = IERC20Minimal(WETH).balanceOf(realOwner);
        vm.startPrank(realOwner);
        IERC721Approve(LIDO_WQ).approve(address(lidoAdapter), LIVE_LIDO_NFT);
        uint256 g0 = gasleft();
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, LIVE_LIDO_NFT, 998.8 ether, "");
        uint256 gasUsed = g0 - gasleft();
        vm.stopPrank();

        emit log_named_uint("Lido #143580 sellerPayout (wei)", paid);
        emit log_named_uint("Lido #143580 protocolFee (wei)", fee);
        emit log_named_uint("Lido #143580 fillBid gas (incl. Aave v3 withdraw)", gasUsed);

        assertEq(paid, 998.8 ether, "exact 998.80 WETH to real #143580 owner");
        assertEq(fee, 0.2 ether, "exact 0.20 WETH (2 bps) protocol fee");
        assertEq(IERC20Minimal(WETH).balanceOf(realOwner) - ownerWethBefore, 998.8 ether, "owner delta");
        assertEq(IERC20Minimal(WETH).balanceOf(feeRecipient), 0.2 ether, "treasury delta");
        assertEq(IERC721Approve(LIDO_WQ).ownerOf(LIVE_LIDO_NFT), makerOwner, "maker owns real unstETH #143580");
        assertEq(IERC20Minimal(WETH).balanceOf(address(rfq)), 0, "QueueRFQ holds 0 WETH");
        assertEq(IERC20Minimal(WETH).balanceOf(address(makerVault)), 0, "makerVault holds 0 idle WETH");
        assertTrue(IERC20Minimal(AWETH).balanceOf(address(makerVault)) >= 500.99 ether, "remaining 501 aWETH stays in Aave");
    }

    function testFork_Lido_OneTxPreQueue_StETH() public {
        address user = address(0x123456);
        vm.deal(user, 100 ether);
        vm.startPrank(user);
        IStETH(STETH).submit{value: 100 ether}(address(0));
        uint256 stBal = IERC20Minimal(STETH).balanceOf(user);
        IERC20Minimal(STETH).approve(address(lidoAdapter), stBal);

        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid({
            maker: address(makerVault),
            recipient: makerOwner,
            adapter: address(lidoAdapter),
            payoutToken: WETH,
            discountCbp: 1000, // 10.00 bps
            maxQueuePos: 200_000,
            minFaceValue: 1 ether,
            maxFaceValue: 1_000 ether,
            maxTotalFace: 1_000 ether,
            deadline: block.timestamp + 600,
            nonce: 2,
            requireSafe: true,
            allowClaimable: false,
            useCallback: true
        });
        bytes memory sig = _sign(makerPk, bid);

        uint256 lastBefore = IERC721Approve(LIDO_WQ).getLastRequestId();
        uint256 g0 = gasleft();
        (uint256 reqId, uint256 paid, uint256 fee) =
            lidoAdapter.requestAndFillStETH(stBal, bid, sig, 99.87 ether, "");
        uint256 gasUsed = g0 - gasleft();
        vm.stopPrank();

        emit log_named_uint("1-TX stETH minted unstETH reqId", reqId);
        emit log_named_uint("1-TX stETH sellerPayout (wei)", paid);
        emit log_named_uint("1-TX stETH protocolFee (wei)", fee);
        emit log_named_uint("1-TX stETH gas", gasUsed);

        assertEq(reqId, lastBefore + 1, "fresh mainnet Lido request minted");
        assertEq(IERC721Approve(LIDO_WQ).ownerOf(reqId), makerOwner, "maker owns fresh unstETH");
        assertEq(IERC20Minimal(WETH).balanceOf(user), paid, "user got instant WETH in 1 TX");
        assertEq(IERC20Minimal(WETH).balanceOf(address(rfq)), 0, "zero TVL in QueueRFQ");
        assertEq(IERC20Minimal(WETH).balanceOf(address(lidoAdapter)), 0, "zero WETH in adapter");
    }

    function testFork_Lido_OneTxPreQueue_WstETH() public {
        address user = address(0x654321);
        vm.deal(user, 100 ether);
        vm.startPrank(user);
        IStETH(STETH).submit{value: 100 ether}(address(0));
        uint256 stBal = IERC20Minimal(STETH).balanceOf(user);
        IERC20Minimal(STETH).approve(WSTETH, stBal);
        uint256 wstBal = IWstETH(WSTETH).wrap(stBal);
        IERC20Minimal(WSTETH).approve(address(lidoAdapter), wstBal);

        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid({
            maker: address(makerVault),
            recipient: makerOwner,
            adapter: address(lidoAdapter),
            payoutToken: WETH,
            discountCbp: 1000, // 10.00 bps
            maxQueuePos: 200_000,
            minFaceValue: 1 ether,
            maxFaceValue: 1_000 ether,
            maxTotalFace: 1_000 ether,
            deadline: block.timestamp + 600,
            nonce: 3,
            requireSafe: true,
            allowClaimable: false,
            useCallback: true
        });
        bytes memory sig = _sign(makerPk, bid);

        uint256 lastBefore = IERC721Approve(LIDO_WQ).getLastRequestId();
        uint256 g0 = gasleft();
        (uint256 reqId, uint256 paid, uint256 fee) =
            lidoAdapter.requestAndFillWstETH(wstBal, bid, sig, 99.87 ether, "");
        uint256 gasUsed = g0 - gasleft();
        vm.stopPrank();

        emit log_named_uint("1-TX wstETH minted unstETH reqId", reqId);
        emit log_named_uint("1-TX wstETH sellerPayout (wei)", paid);
        emit log_named_uint("1-TX wstETH protocolFee (wei)", fee);
        emit log_named_uint("1-TX wstETH gas", gasUsed);

        assertEq(reqId, lastBefore + 1, "fresh wstETH request minted");
        assertEq(IERC721Approve(LIDO_WQ).ownerOf(reqId), makerOwner, "maker owns wstETH exit NFT");
        assertEq(IERC20Minimal(WETH).balanceOf(user), paid, "user received instant WETH");
        assertEq(IERC20Minimal(WETH).balanceOf(address(rfq)), 0, "zero TVL");
    }

    function testFork_EtherFi_WithdrawRequestNFT_85060() public {
        address realOwner = IERC721Approve(ETHERFI_WQ).ownerOf(LIVE_ETHERFI_NFT);
        IEtherFiWithdrawRequestNFT.WithdrawRequest memory r =
            IEtherFiWithdrawRequestNFT(ETHERFI_WQ).getRequest(LIVE_ETHERFI_NFT);
        uint256 face = uint256(r.amountOfEEth) - uint256(r.feeGwei) * 1e9;
        assertTrue(face > 887 ether && r.isValid, "valid 887.77 ETH live ether.fi NFT");

        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid({
            maker: address(makerVault),
            recipient: makerOwner,
            adapter: address(etherFiAdapter),
            payoutToken: WETH,
            discountCbp: 1200, // 12.00 bps (beats live CoW -27.56 bps by 15.5 bps!)
            maxQueuePos: 86_000,
            minFaceValue: 1 ether,
            maxFaceValue: 1_000 ether,
            maxTotalFace: 1_000 ether,
            deadline: block.timestamp + 600,
            nonce: 4,
            requireSafe: true,
            allowClaimable: false,
            useCallback: true
        });
        bytes memory sig = _sign(makerPk, bid);

        (uint256 expGross, uint256 expFee, uint256 expOut) = rfq.quotePayout(face, 1200);
        assertEq(expOut + expFee, expGross, "conservation");

        vm.startPrank(realOwner);
        IERC721Approve(ETHERFI_WQ).approve(address(etherFiAdapter), LIVE_ETHERFI_NFT);
        uint256 g0 = gasleft();
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, LIVE_ETHERFI_NFT, expOut, "");
        uint256 gasUsed = g0 - gasleft();
        vm.stopPrank();

        emit log_named_uint("ether.fi #85060 faceValue (wei)", face);
        emit log_named_uint("ether.fi #85060 sellerPayout (wei)", paid);
        emit log_named_uint("ether.fi #85060 protocolFee (wei)", fee);
        emit log_named_uint("ether.fi #85060 gas", gasUsed);

        assertEq(paid, expOut, "exact ether.fi payout");
        assertEq(fee, expFee, "exact ether.fi fee");
        assertEq(IERC721Approve(ETHERFI_WQ).ownerOf(LIVE_ETHERFI_NFT), makerOwner, "maker owns ether.fi #85060");
        assertEq(IERC20Minimal(WETH).balanceOf(address(rfq)), 0, "zero TVL");
    }

    function testFork_Revert_ArbitraryPayerAgainstFundedAaveVault() public {
        address realOwner = IERC721Approve(LIDO_WQ).ownerOf(LIVE_LIDO_NFT);
        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid({
            maker: address(makerVault),
            recipient: vm.addr(attackerPk),
            adapter: address(lidoAdapter),
            payoutToken: WETH,
            discountCbp: 0,
            maxQueuePos: 144_200,
            minFaceValue: 1,
            maxFaceValue: 10_000 ether,
            maxTotalFace: 10_000 ether,
            deadline: block.timestamp + 600,
            nonce: 99,
            requireSafe: true,
            allowClaimable: true,
            useCallback: true
        });
        bytes memory forged = _sign(attackerPk, bid);

        vm.startPrank(realOwner);
        IERC721Approve(LIDO_WQ).approve(address(lidoAdapter), LIVE_LIDO_NFT);
        vm.expectRevert(QueueRFQ.InvalidSignature.selector);
        rfq.fillBid(bid, forged, LIVE_LIDO_NFT, 0, "");
        vm.stopPrank();

        assertEq(IERC721Approve(LIDO_WQ).ownerOf(LIVE_LIDO_NFT), realOwner, "NFT safe");
        assertEq(IERC20Minimal(WETH).balanceOf(address(makerVault)), 0, "Aave vault untouched");
    }

    /// @notice Whale 1-TX batch exit > 1,000 stETH Lido single-request cap (1,200 stETH -> 2 chunks).
    function testFork_Lido_WhaleBatch_1200_StETH() public {
        address whale = address(0x999888);
        vm.deal(whale, 1_200 ether);
        vm.startPrank(whale);
        IStETH(STETH).submit{value: 1_200 ether}(address(0));
        uint256 stBal = IERC20Minimal(STETH).balanceOf(whale);
        IERC20Minimal(STETH).approve(address(lidoAdapter), stBal);

        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid({
            maker: address(makerVault),
            recipient: makerOwner,
            adapter: address(lidoAdapter),
            payoutToken: WETH,
            discountCbp: 1000, // 10.00 bps
            maxQueuePos: 200_000,
            minFaceValue: 1 ether,
            maxFaceValue: 1_000 ether,
            maxTotalFace: 1_500 ether,
            deadline: block.timestamp + 600,
            nonce: 5,
            requireSafe: true,
            allowClaimable: false,
            useCallback: true
        });
        bytes memory sig = _sign(makerPk, bid);

        uint256 g0 = gasleft();
        (uint256[] memory reqIds, uint256 totalPaid, uint256 totalFee) =
            lidoAdapter.requestAndFillStETHBatch(stBal, bid, sig, 1_198.5 ether, "");
        uint256 gasUsed = g0 - gasleft();
        vm.stopPrank();

        emit log_named_uint("Whale 1,200 stETH chunks", reqIds.length);
        emit log_named_uint("Whale 1,200 stETH sellerPayout (wei)", totalPaid);
        emit log_named_uint("Whale 1,200 stETH protocolFee (wei)", totalFee);
        emit log_named_uint("Whale 1,200 stETH gas", gasUsed);

        assertEq(reqIds.length, 2, "split into 1000 + 200 stETH chunks");
        assertEq(IERC721Approve(LIDO_WQ).ownerOf(reqIds[0]), makerOwner, "maker owns chunk 0");
        assertEq(IERC721Approve(LIDO_WQ).ownerOf(reqIds[1]), makerOwner, "maker owns chunk 1");
        assertEq(IERC20Minimal(WETH).balanceOf(whale), totalPaid, "whale got instant WETH");
        assertEq(IERC20Minimal(WETH).balanceOf(address(rfq)), 0, "zero TVL in QueueRFQ");
        assertEq(IERC20Minimal(WETH).balanceOf(address(makerVault)), 0, "zero idle WETH in vault");
    }

    /// @notice N-02: on the real WithdrawalQueue, a finalized unclaimed request is valued through
    ///         `findCheckpointHints` + `getClaimableEther`, never above its nominal stETH amount.
    function testFork_Lido_FinalizedRequestValuedAtClaimableEther() public {
        uint256 lastFinalized = IERC721Approve(LIDO_WQ).getLastFinalizedRequestId();
        uint256[] memory ids = new uint256[](1);
        uint256 found;
        for (uint256 id = lastFinalized; id > lastFinalized - 400; id--) {
            ids[0] = id;
            ILidoWithdrawalQueue.WithdrawalRequestStatus memory s = ILidoWithdrawalQueue(LIDO_WQ).getWithdrawalStatus(ids)[0];
            if (s.isFinalized && !s.isClaimed) {
                found = id;
                break;
            }
        }
        assertTrue(found != 0, "a finalized, unclaimed request exists near the queue head");
        ids[0] = found;
        ILidoWithdrawalQueue q = ILidoWithdrawalQueue(LIDO_WQ);
        uint256 expected = q.getClaimableEther(ids, q.findCheckpointHints(ids, 1, q.getLastCheckpointIndex()))[0];
        uint256 nominal = q.getWithdrawalStatus(ids)[0].amountOfStETH;
        uint256 face = lidoAdapter.getClaimInfo(found).faceValue;
        emit log_named_uint("finalized request id", found);
        emit log_named_uint("nominal stETH", nominal);
        emit log_named_uint("claimable ether (adapter face)", face);
        assertTrue(expected != 0 && expected <= nominal, "claimable ether is positive and <= nominal");
        assertEq(face, expected, "adapter face == Lido getClaimableEther");
    }
}
