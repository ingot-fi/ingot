// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {IERC20Minimal} from "../src/interfaces/IERC20Minimal.sol";
import {ClaimInfo} from "../src/interfaces/IQueueAdapter.sol";
import {LidoWithdrawalAdapter} from "../src/adapters/LidoWithdrawalAdapter.sol";
import {AaveV3MakerVault} from "../src/maker/AaveV3MakerVault.sol";
import {MockERC20, MockQueueAdapter} from "./QueueRFQ.t.sol";
import {R2SCallbackMaker, R2SWorstCaseMaker, R2S_INVALID} from "./AuditV2ReviewSingleton.t.sol";

interface IR2SWETH is IERC20Minimal {
    function deposit() external payable;
}

interface IR2SUnstETH {
    function ownerOf(uint256 tokenId) external view returns (address);
    function approve(address to, uint256 tokenId) external;
    function transferFrom(address from, address to, uint256 tokenId) external;
}

/// @title AuditV2ReviewSingletonForkTest
/// @notice R-10 against the real protocols, read-only on a mainnet fork at the block MainnetFork.t.sol pins:
///         how much of the callback stipend the real Aave v3 just-in-time withdraw needs, and what a hostile
///         maker can cost the holder of a real Lido unstETH ticket.
/// @dev Demonstrations of open findings live in AuditV2ReviewSingletonPoC.t.sol, not here: every test in this
///      contract is meant to keep passing.
contract AuditV2ReviewSingletonForkTest is TestBase {
    uint256 internal constant FORK_BLOCK = 26_581_401;

    address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address internal constant AWETH = 0x4d5F47FA6A74757f35C14fD3a6Ef8E3C9BC514E8;
    address internal constant AAVE_V3_POOL = 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2;
    address internal constant STETH = 0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84;
    address internal constant WSTETH = 0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0;
    address internal constant LIDO_WQ = 0x889edC2eDab5f40e902b864aD4d7AdE8E412F9B1;
    uint256 internal constant LIVE_LIDO_NFT = 143_580; // 1,000 stETH, unfinalized at the fork block

    QueueRFQ internal rfq;
    LidoWithdrawalAdapter internal lidoAdapter;
    AaveV3MakerVault internal makerVault;

    uint256 internal makerPk = 0xB0B01;
    address internal makerOwner;
    address internal feeRecipient = address(0xFEE2026);
    address internal realOwner;
    uint256 internal forkTs;

    function setUp() public {
        string memory rpc = vm.envOr("ETH_RPC_URL", string("https://ethereum-rpc.publicnode.com"));
        vm.createSelectFork(rpc, FORK_BLOCK);
        forkTs = block.timestamp;

        makerOwner = vm.addr(makerPk);
        rfq = new QueueRFQ(feeRecipient, 200);
        lidoAdapter = new LidoWithdrawalAdapter(address(rfq), LIDO_WQ, WETH, STETH, WSTETH);
        makerVault = new AaveV3MakerVault(makerOwner, address(rfq), AAVE_V3_POOL);

        vm.deal(makerOwner, 2_600 ether);
        vm.startPrank(makerOwner);
        IR2SWETH(WETH).deposit{value: 2_500 ether}();
        IR2SWETH(WETH).approve(address(makerVault), 1_500 ether);
        makerVault.depositToAave(WETH, 1_500 ether);
        makerVault.setAdapterAllowed(address(lidoAdapter), true);
        vm.stopPrank();

        realOwner = IR2SUnstETH(LIDO_WQ).ownerOf(LIVE_LIDO_NFT);
    }

    function _sign(uint256 pk, QueueRFQ.QueueBid memory bid) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, rfq.hashDigest(bid));
        return abi.encodePacked(r, s, v);
    }

    function _bid(address maker_, address recipient_, uint256 deadline, bool useCallback)
        internal
        view
        returns (QueueRFQ.QueueBid memory)
    {
        return QueueRFQ.QueueBid({
            maker: maker_,
            recipient: recipient_,
            adapter: address(lidoAdapter),
            payoutToken: WETH,
            discountCbp: 1000,
            maxQueuePos: 144_200,
            minFaceValue: 1 ether,
            maxFaceValue: 1_000 ether,
            maxTotalFace: 2_000 ether,
            deadline: deadline,
            nonce: 1,
            requireSafe: true,
            allowClaimable: false,
            useCallback: useCallback
        });
    }

    /// @dev The stipend the singleton under test really forwards, read from inside the callback of a fill that
    ///      had gas to spare (`QueueRFQ.CALLBACK_GAS` is private). The headroom assertions below compare against
    ///      this, not against a copy of the constant, so they fail if the stipend in src/ is ever lowered
    ///      towards what the real callback needs.
    function _observedStipend() internal returns (uint256 stipend) {
        MockERC20 tok = new MockERC20("PROBE", 18);
        MockQueueAdapter ad = new MockQueueAdapter(address(rfq));
        R2SCallbackMaker probe = new R2SCallbackMaker(address(rfq)); // mode 0: honest, records gasleft() at entry
        tok.mint(address(probe), 100 ether);
        address taker = address(0x7A4E12);
        ad.setClaim(1, ClaimInfo(taker, address(tok), 100 ether, 1, true, false, false));
        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid(
            address(probe), address(probe), address(ad), address(tok), 1000, type(uint256).max, 1 ether, 1_000 ether,
            1_000 ether, forkTs + 2 days, 1, true, true, true
        );
        vm.prank(taker);
        rfq.fillBid{gas: 10_000_000}(bid, "", 1, 0, "");
        stipend = probe.gasAtEntry();
        assertTrue(stipend != 0, "probe callback ran");
    }

    /// @dev Smallest gas that must reach `AaveV3MakerVault.onQueueRFQFill` for the real Aave v3 withdraw of
    ///      999 WETH to complete, found by calling the callback as the singleton with rising gas. A failed
    ///      attempt reverts, so the first success is the minimum (to the 1,000-gas step).
    function _minimumCallbackGas(uint256 upTo) internal returns (uint256 minGas) {
        // The callback pays only once the ticket sits at `ticketRecipient`; put it there the direct way
        vm.prank(realOwner);
        IR2SUnstETH(LIDO_WQ).transferFrom(realOwner, makerOwner, LIVE_LIDO_NFT);

        for (uint256 g = 100_000; g <= upTo; g += 1_000) {
            vm.prank(address(rfq));
            try makerVault.onQueueRFQFill{gas: g}(WETH, 999 ether, address(lidoAdapter), LIVE_LIDO_NFT, "") {
                minGas = g;
                break;
            } catch {}
        }
        assertTrue(minGas != 0, "the real Aave v3 callback fits the stipend");
        assertEq(IERC20Minimal(WETH).balanceOf(address(makerVault)), 999 ether, "999 WETH pulled out of Aave");
        assertEq(IERC20Minimal(WETH).allowance(address(makerVault), address(rfq)), 999 ether, "and approved");
    }

    /// @notice Design question: is the callback stipend enough for the real Aave v3 withdraw? Reserve already
    ///         touched in this block (the cheapest case, and the one MainnetFork.t.sol exercises). The callback
    ///         is called directly, with every contract it touches cold: an upper bound on what a fill needs.
    function testFork_R10_RealAaveCallback_MinimumGas_SameBlock() public {
        uint256 stipend = _observedStipend();
        uint256 minGas = _minimumCallbackGas(stipend);
        emit log_named_uint("callback stipend observed through the singleton", stipend);
        emit log_named_uint("minimum gas for the real Aave v3 callback (reserve fresh)", minGas);
        emit log_named_uint("margin under the stipend", stipend - minGas);
        assertTrue(minGas * 3 < stipend, "at least 3x headroom");
    }

    /// @notice The same one day later, so Aave has to accrue interest and update its indexes inside the callback
    ///         (what a real fill sees).
    function testFork_R10_RealAaveCallback_MinimumGas_StaleReserve() public {
        vm.warp(forkTs + 1 days);
        uint256 stipend = _observedStipend();
        uint256 minGas = _minimumCallbackGas(stipend);
        emit log_named_uint("callback stipend observed through the singleton", stipend);
        emit log_named_uint("minimum gas for the real Aave v3 callback (reserve 1 day stale)", minGas);
        emit log_named_uint("margin under the stipend", stipend - minGas);
        assertTrue(minGas * 3 < stipend, "at least 3x headroom");
    }

    /// @dev One real fill of unstETH #143580 through the singleton, one day after the fork block (stale reserve).
    function _realFillStaleReserve(string memory label) internal {
        uint256 later = forkTs + 1 days;
        vm.warp(later);
        QueueRFQ.QueueBid memory bid = _bid(address(makerVault), makerOwner, later + 600, true);
        bytes memory sig = _sign(makerPk, bid);
        uint256 ownerBefore = IERC20Minimal(WETH).balanceOf(realOwner);

        vm.startPrank(realOwner);
        IR2SUnstETH(LIDO_WQ).approve(address(lidoAdapter), LIVE_LIDO_NFT);
        uint256 g0 = gasleft();
        (uint256 paid, uint256 fee) = rfq.fillBid(bid, sig, LIVE_LIDO_NFT, 998.8 ether, "");
        uint256 used = g0 - gasleft();
        vm.stopPrank();

        emit log_named_uint(label, used);
        assertEq(paid, 998.8 ether, "sellerPayout");
        assertEq(fee, 0.2 ether, "fee");
        assertEq(IERC20Minimal(WETH).balanceOf(realOwner) - ownerBefore, 998.8 ether, "owner received");
        assertEq(IERC20Minimal(WETH).balanceOf(feeRecipient), 0.2 ether, "fee received");
        assertEq(IR2SUnstETH(LIDO_WQ).ownerOf(LIVE_LIDO_NFT), makerOwner, "ticket at the maker");
        assertEq(IERC20Minimal(WETH).balanceOf(address(makerVault)), 0, "vault holds no idle WETH");
        assertEq(IERC20Minimal(WETH).allowance(address(makerVault), address(rfq)), 0, "allowance consumed");
    }

    /// @notice End to end through the singleton with a stale reserve: the capped callback still settles the
    ///         real 1,000 stETH ticket to the wei.
    function testFork_R10_RealFill_StaleReserve_FitsTheStipend() public {
        _realFillStaleReserve("fillBid gas, real Lido ticket + real Aave callback, stale reserve");
    }

    /// @notice The same with the vault configured the way N-04 intends (per-fill cap and period cap set). The
    ///         first capped fill writes two fresh storage slots inside the callback, which makes this the most
    ///         expensive honest callback measured: it needs about 253,000 gas, against 208,000 without caps.
    /// @dev Added by the verifier.
    function testFork_R10_RealFill_StaleReserve_VaultCapsSet_FitsTheStipend() public {
        vm.startPrank(makerOwner);
        makerVault.setMaxPerFill(WETH, 1_000 ether);
        makerVault.setMaxPerPeriod(WETH, 5_000 ether);
        vm.stopPrank();
        _realFillStaleReserve("fillBid gas, real Lido ticket + real Aave callback, stale reserve, vault caps set");
        assertEq(makerVault.capUsed(WETH), 999 ether, "the fill was counted against the period cap");
    }

    /// @notice What a hostile maker can cost the holder of a real unstETH ticket: the stipends plus the real
    ///         adapter path (Lido status read and NFT transfer), not the taker's 10M limit.
    function testFork_R10_HostileMakerOnRealLidoTicket_TakerLossBounded() public {
        R2SCallbackMaker invalidMaker = new R2SCallbackMaker(address(rfq));
        invalidMaker.set(R2S_INVALID, 0);
        R2SWorstCaseMaker worst = new R2SWorstCaseMaker();
        QueueRFQ.QueueBid memory bid = _bid(address(invalidMaker), address(invalidMaker), forkTs + 600, true);
        QueueRFQ.QueueBid memory worstBid = _bid(address(worst), address(worst), forkTs + 600, true);

        vm.prank(realOwner);
        IR2SUnstETH(LIDO_WQ).approve(address(lidoAdapter), LIVE_LIDO_NFT);

        vm.prank(realOwner);
        uint256 g0 = gasleft();
        try rfq.fillBid{gas: 10_000_000}(bid, "", LIVE_LIDO_NFT, 0, "") {
            assertTrue(false, "fill must fail");
        } catch (bytes memory err) {
            assertEq(err.length, 0, "INVALID: no revert data");
        }
        uint256 burned = g0 - gasleft();
        emit log_named_uint("real Lido ticket, INVALID callback, 10M limit", burned);
        assertTrue(burned < 1_400_000, "stipend + real adapter path");

        vm.prank(realOwner);
        g0 = gasleft();
        try rfq.fillBid{gas: 10_000_000}(worstBid, "", LIVE_LIDO_NFT, 0, "") {
            assertTrue(false, "fill must fail");
        } catch (bytes memory err) {
            assertEq(err.length, 0, "INVALID: no revert data");
        }
        burned = g0 - gasleft();
        emit log_named_uint("real Lido ticket, 200k isValidSignature burn + INVALID callback, 10M limit", burned);
        assertTrue(burned < 1_600_000, "both stipends + real adapter path");

        assertEq(IR2SUnstETH(LIDO_WQ).ownerOf(LIVE_LIDO_NFT), realOwner, "ticket never left its owner");
    }
}
