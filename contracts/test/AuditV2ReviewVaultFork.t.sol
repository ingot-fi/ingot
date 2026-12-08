// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {IERC20Minimal} from "../src/interfaces/IERC20Minimal.sol";
import {LidoWithdrawalAdapter, ILidoWithdrawalQueue} from "../src/adapters/LidoWithdrawalAdapter.sol";
import {AaveV3MakerVault} from "../src/maker/AaveV3MakerVault.sol";
import {IWETH, IStETH, IERC721Approve} from "./MainnetFork.t.sol";

/// @title AuditV2ReviewVaultForkTest
/// @notice R-08 against the real Aave v3 pool and the real Lido WithdrawalQueue at the block
///         `MainnetFork.t.sol` pins: the bucket bounds a JIT-funded vault, the cap error reaches the taker
///         through the Lido 1-TX wrapper, and the callback fits the 1,000,000 gas QueueRFQ forwards (R-10).
contract AuditV2ReviewVaultForkTest is TestBase {
    uint256 internal constant FORK_BLOCK = 26_581_401;
    /// @dev Timestamp of FORK_BLOCK. A literal, because via-IR may re-evaluate `block.timestamp` after a warp.
    uint256 internal constant FORK_TS = 1_796_683_307;
    uint256 internal constant CALLBACK_GAS = 1_000_000;

    address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address internal constant AAVE_V3_POOL = 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2;
    address internal constant STETH = 0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84;
    address internal constant WSTETH = 0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0;
    address internal constant LIDO_WQ = 0x889edC2eDab5f40e902b864aD4d7AdE8E412F9B1;
    uint256 internal constant LIVE_LIDO_NFT = 143_580; // 1,000.00 stETH, not finalized at the fork block

    QueueRFQ internal rfq;
    LidoWithdrawalAdapter internal lidoAdapter;
    AaveV3MakerVault internal makerVault;

    uint256 internal makerPk = 0xB0B01;
    address internal makerOwner;
    address internal user = address(0x123456);
    address internal feeRecipient = address(0xFEE2026);

    function setUp() public {
        string memory rpc = vm.envOr("ETH_RPC_URL", string("https://ethereum-rpc.publicnode.com"));
        vm.createSelectFork(rpc, FORK_BLOCK);

        makerOwner = vm.addr(makerPk);
        rfq = new QueueRFQ(feeRecipient, 200);
        lidoAdapter = new LidoWithdrawalAdapter(address(rfq), LIDO_WQ, WETH, STETH, WSTETH);
        makerVault = new AaveV3MakerVault(makerOwner, address(rfq), AAVE_V3_POOL);

        vm.deal(makerOwner, 1_500 ether);
        vm.startPrank(makerOwner);
        IWETH(WETH).deposit{value: 1_500 ether}();
        IWETH(WETH).approve(address(makerVault), 1_500 ether);
        makerVault.depositToAave(WETH, 1_500 ether);
        makerVault.setAdapterAllowed(address(lidoAdapter), true);
        vm.stopPrank();
    }

    function _bid(uint256 deadline) internal view returns (QueueRFQ.QueueBid memory) {
        return QueueRFQ.QueueBid({
            maker: address(makerVault),
            recipient: makerOwner,
            adapter: address(lidoAdapter),
            payoutToken: WETH,
            discountCbp: 1000,
            maxQueuePos: 200_000,
            minFaceValue: 1 ether,
            maxFaceValue: 1_000 ether,
            maxTotalFace: 5_000 ether,
            deadline: deadline,
            nonce: 1,
            requireSafe: true,
            allowClaimable: true,
            useCallback: true
        });
    }

    function _sign(QueueRFQ.QueueBid memory bid) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(makerPk, rfq.hashDigest(bid));
        return abi.encodePacked(r, s, v);
    }

    /// @notice 150 WETH bucket, three 100-stETH 1-TX exits: the first fills, the second is refused in the same
    ///         block with `PeriodCapExceeded` surfacing through the wrapper, and fills 12 hours later once
    ///         exactly 75 WETH has refilled.
    function testFork_Fix_R08_BucketBoundsJITFundedVaultOnRealAaveAndLido() public {
        uint256 cap = 150 ether;
        vm.prank(makerOwner);
        makerVault.setMaxPerPeriod(WETH, cap);

        QueueRFQ.QueueBid memory bid = _bid(FORK_TS + 2 days);
        bytes memory sig = _sign(bid);

        vm.deal(user, 400 ether);
        vm.startPrank(user);
        IStETH(STETH).submit{value: 400 ether}(address(0));
        IERC20Minimal(STETH).approve(address(lidoAdapter), type(uint256).max);

        (uint256 id1, uint256 paid1, uint256 fee1) = lidoAdapter.requestAndFillStETH(100 ether, bid, sig, 0, "");
        uint256 gross1 = paid1 + fee1;
        assertTrue(gross1 > 99.89 ether && gross1 <= 99.9 ether, "about 99.9 WETH for 100 stETH at 10 bps");
        assertEq(makerVault.capUsed(WETH), gross1, "bucket charged the gross payout");
        assertEq(makerVault.capUpdatedAt(WETH), FORK_TS, "stamped with the fork block's timestamp");

        vm.expectRevert(AaveV3MakerVault.PeriodCapExceeded.selector);
        lidoAdapter.requestAndFillStETH(100 ether, bid, sig, 0, "");
        assertEq(makerVault.capUsed(WETH), gross1, "refused fill leaves the bucket untouched");

        vm.warp(FORK_TS + 43_200);
        (uint256 id2, uint256 paid2, uint256 fee2) = lidoAdapter.requestAndFillStETH(100 ether, bid, sig, 0, "");
        uint256 gross2 = paid2 + fee2;
        assertEq(makerVault.capUsed(WETH), gross1 - 75 ether + gross2, "12 h refilled exactly 75 WETH");
        assertEq(makerVault.capUpdatedAt(WETH), FORK_TS + 43_200, "restamped");

        vm.expectRevert(AaveV3MakerVault.PeriodCapExceeded.selector);
        lidoAdapter.requestAndFillStETH(100 ether, bid, sig, 0, "");
        vm.stopPrank();

        assertEq(IERC20Minimal(WETH).balanceOf(user), paid1 + paid2, "user was paid for two exits only");
        assertEq(IERC20Minimal(WETH).balanceOf(feeRecipient), fee1 + fee2, "fees for two exits only");
        assertEq(IERC20Minimal(WETH).balanceOf(address(makerVault)), 0, "no idle WETH left in the vault");
        assertEq(IERC20Minimal(WETH).allowance(address(makerVault), address(rfq)), 0, "no allowance left behind");
        assertEq(IERC721Approve(LIDO_WQ).ownerOf(id1), makerOwner, "maker owns the first unstETH");
        assertEq(IERC721Approve(LIDO_WQ).ownerOf(id2), makerOwner, "maker owns the second unstETH");
        assertTrue(gross1 + gross2 <= cap + 75 ether, "two fills 12 h apart stay inside cap * (1 + 1/2)");
    }

    /// @notice The vault callback with the bucket enabled, cold, on a pending ticket: real Lido status read,
    ///         bucket update, real Aave v3 withdraw, approve. It must fit the stipend QueueRFQ forwards.
    function testFork_Measure_CallbackGasPendingTicket() public {
        vm.prank(makerOwner);
        makerVault.setMaxPerPeriod(WETH, 2_000 ether);
        address realOwner = IERC721Approve(LIDO_WQ).ownerOf(LIVE_LIDO_NFT);
        vm.prank(realOwner);
        ILidoWithdrawalQueue(LIDO_WQ).transferFrom(realOwner, makerOwner, LIVE_LIDO_NFT);

        vm.prank(address(rfq));
        uint256 g0 = gasleft();
        makerVault.onQueueRFQFill{gas: CALLBACK_GAS}(WETH, 999 ether, address(lidoAdapter), LIVE_LIDO_NFT, "");
        uint256 used = g0 - gasleft();
        emit log_named_uint("onQueueRFQFill gas, pending Lido ticket, cold Aave withdraw, bucket on", used);
        assertTrue(used < CALLBACK_GAS / 2, "less than half of the 1,000,000 gas stipend");
        assertEq(makerVault.capUsed(WETH), 999 ether, "bucket charged");
        assertEq(IERC20Minimal(WETH).balanceOf(address(makerVault)), 999 ether, "withdrawn just in time");
        assertEq(IERC20Minimal(WETH).allowance(address(makerVault), address(rfq)), 999 ether, "approved exactly");
    }

    /// @notice Same on a finalized, unclaimed ticket, where the adapter also searches Lido's checkpoints.
    function testFork_Measure_CallbackGasFinalizedTicket() public {
        vm.prank(makerOwner);
        makerVault.setMaxPerPeriod(WETH, 2_000 ether);

        uint256 lastFinalized = IERC721Approve(LIDO_WQ).getLastFinalizedRequestId();
        uint256[] memory ids = new uint256[](1);
        uint256 found;
        for (uint256 id = lastFinalized; id > lastFinalized - 400; id--) {
            ids[0] = id;
            ILidoWithdrawalQueue.WithdrawalRequestStatus memory s =
                ILidoWithdrawalQueue(LIDO_WQ).getWithdrawalStatus(ids)[0];
            if (s.isFinalized && !s.isClaimed) {
                found = id;
                break;
            }
        }
        assertTrue(found != 0, "a finalized, unclaimed request exists near the queue head");
        address realOwner = IERC721Approve(LIDO_WQ).ownerOf(found);
        vm.prank(realOwner);
        ILidoWithdrawalQueue(LIDO_WQ).transferFrom(realOwner, makerOwner, found);

        vm.prank(address(rfq));
        uint256 g0 = gasleft();
        makerVault.onQueueRFQFill{gas: CALLBACK_GAS}(WETH, 500 ether, address(lidoAdapter), found, "");
        uint256 used = g0 - gasleft();
        emit log_named_uint("finalized request id", found);
        emit log_named_uint("onQueueRFQFill gas, finalized Lido ticket, cold Aave withdraw, bucket on", used);
        assertTrue(used < CALLBACK_GAS / 2, "less than half of the 1,000,000 gas stipend");
        assertEq(makerVault.capUsed(WETH), 500 ether, "bucket charged");
    }
}
