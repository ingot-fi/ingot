// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {ClaimInfo} from "../src/interfaces/IQueueAdapter.sol";
import {AaveV3MakerVault} from "../src/maker/AaveV3MakerVault.sol";
import {EtherFiWithdrawalAdapter, IEtherFiWithdrawRequestNFT} from "../src/adapters/EtherFiWithdrawalAdapter.sol";
import {LidoWithdrawalAdapter, ILidoWithdrawalQueue} from "../src/adapters/LidoWithdrawalAdapter.sol";
import {ERC7540QueueAdapter} from "../src/adapters/ERC7540CloneFactory.sol";

contract EdgeMockERC20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amt) external {
        balanceOf[to] += amt;
    }

    function approve(address spender, uint256 amt) external returns (bool) {
        allowance[msg.sender][spender] = amt;
        return true;
    }

    function transfer(address to, uint256 amt) external returns (bool) {
        balanceOf[msg.sender] -= amt;
        balanceOf[to] += amt;
        return true;
    }

    function transferFrom(address from, address to, uint256 amt) external returns (bool) {
        if (msg.sender != from) {
            uint256 a = allowance[from][msg.sender];
            if (a != type(uint256).max) allowance[from][msg.sender] = a - amt;
        }
        balanceOf[from] -= amt;
        balanceOf[to] += amt;
        return true;
    }
}

contract EdgeMockAavePool {
    function supply(address asset, uint256 amount, address, uint16) external {
        EdgeMockERC20(asset).transferFrom(msg.sender, address(this), amount);
    }

    function withdraw(address asset, uint256 amount, address to) external returns (uint256) {
        EdgeMockERC20(asset).transfer(to, amount);
        return amount;
    }
}

contract EdgeMockAdapter {
    address public ticketOwner;
    address public token;

    constructor(address _owner, address _token) {
        ticketOwner = _owner;
        token = _token;
    }

    function getClaimInfo(uint256 id) external view returns (ClaimInfo memory) {
        return ClaimInfo(ticketOwner, token, 100 ether, id, true, false, false);
    }
}

contract EdgeBombToken {
    function paused() external pure {
        assembly {
            // Return 64 bytes (wrong length, larger than 32-byte bounded copy)
            return(0x00, 0x40)
        }
    }

    function pausedUntil() external pure returns (uint256) {
        return 0;
    }
}

contract EdgeMockEtherFiLP {
    address public immutable eETH;

    constructor(address _eETH) {
        eETH = _eETH;
    }

    function amountForShare(uint256 s) external pure returns (uint256) {
        return s;
    }

    function paused() external pure returns (uint256) {
        return 0;
    }

    function pausedUntil() external pure returns (uint256) {
        return 0;
    }
}

contract EdgeMockEtherFiNFT {
    address public immutable liquidityPool;

    constructor(address _lp) {
        liquidityPool = _lp;
    }

    function getRequest(uint256) external pure returns (IEtherFiWithdrawRequestNFT.WithdrawRequest memory) {
        return IEtherFiWithdrawRequestNFT.WithdrawRequest({
            amountOfEEth: 10 ether,
            shareOfEEth: 10 ether,
            isValid: true,
            feeGwei: 0
        });
    }

    function getClaimableAmount(uint256) external pure returns (uint256) {
        return 10 ether;
    }

    function isFinalized(uint256) external pure returns (bool) {
        return false;
    }

    function ownerOf(uint256) external pure returns (address) {
        return address(0xBEEF);
    }

    function paused() external pure returns (uint256) {
        return 0;
    }

    function pausedUntil() external pure returns (uint256) {
        return 0;
    }
}

contract EdgeMockLidoZeroCp {
    function getWithdrawalStatus(uint256[] calldata)
        external
        pure
        returns (ILidoWithdrawalQueue.WithdrawalRequestStatus[] memory out)
    {
        out = new ILidoWithdrawalQueue.WithdrawalRequestStatus[](1);
        out[0] = ILidoWithdrawalQueue.WithdrawalRequestStatus({
            amountOfStETH: 25 ether,
            amountOfShares: 20 ether,
            owner: address(0xCAFE),
            timestamp: 1000,
            isFinalized: true,
            isClaimed: false
        });
    }

    function getLastCheckpointIndex() external pure returns (uint256) {
        return 0;
    }

    function findCheckpointHints(uint256[] calldata, uint256, uint256) external pure returns (uint256[] memory) {
        revert("should not call hints when lastCp == 0");
    }

    function ownerOf(uint256) external pure returns (address) {
        return address(0xCAFE);
    }

    function isBunkerModeActive() external pure returns (bool) {
        return false;
    }

    function isPaused() external pure returns (bool) {
        return false;
    }
}

contract EdgeMockERC7540Vault is EdgeMockERC20 {
    EdgeMockERC20 public immutable underlying;
    mapping(address => uint256) public pending;
    mapping(address => uint256) public claimable;
    uint256 public bonusPushOnRedeem;

    constructor(EdgeMockERC20 _underlying) {
        underlying = _underlying;
    }

    function asset() external view returns (address) {
        return address(underlying);
    }

    function setBonusPush(uint256 amt) external {
        bonusPushOnRedeem = amt;
    }

    function setState(address controller, uint256 p, uint256 c) external {
        pending[controller] = p;
        claimable[controller] = c;
    }

    function requestRedeem(uint256 shares, address controller, address owner) external returns (uint256) {
        balanceOf[owner] -= shares;
        pending[controller] += shares;
        return 1;
    }

    function pendingRedeemRequest(uint256, address controller) external view returns (uint256) {
        return pending[controller];
    }

    function claimableRedeemRequest(uint256, address controller) external view returns (uint256) {
        return claimable[controller];
    }

    function convertToAssets(uint256 shares) external pure returns (uint256) {
        return shares;
    }

    function maxWithdraw(address controller) external view returns (uint256) {
        return claimable[controller];
    }

    function maxRedeem(address controller) external view returns (uint256) {
        return claimable[controller];
    }

    function redeem(uint256 shares, address receiver, address controller) external returns (uint256 assets) {
        claimable[controller] -= shares;
        assets = shares;
        underlying.mint(receiver, assets);
        if (bonusPushOnRedeem != 0) {
            // Simulate a vault pushing extra settled assets directly to the clone during redeem()
            underlying.mint(controller, bonusPushOnRedeem);
            bonusPushOnRedeem = 0;
        }
    }
}

contract EdgeCaseTweaksTest is TestBase {
    address internal constant RFQ = address(0x1111);
    address internal constant RECIPIENT = address(0x2222);

    function _setupVault() internal returns (AaveV3MakerVault vault, EdgeMockERC20 weth, EdgeMockAdapter adapter) {
        weth = new EdgeMockERC20();
        EdgeMockAavePool pool = new EdgeMockAavePool();
        adapter = new EdgeMockAdapter(RECIPIENT, address(weth));
        vault = new AaveV3MakerVault(address(this), RFQ, address(pool));
        vault.setAdapterAllowed(address(adapter), true);
        vault.setTicketRecipient(RECIPIENT);
        weth.mint(address(vault), 2000 ether);
    }

    function test_vault_setMaxPerPeriod_midWindowRaise_doesNotOverCreditRefill() external {
        vm.warp(1_000_000);
        (AaveV3MakerVault vault, EdgeMockERC20 weth, EdgeMockAdapter adapter) = _setupVault();

        vault.setMaxPerPeriod(address(weth), 100 ether);
        vm.prank(RFQ);
        vault.onQueueRFQFill(address(weth), 100 ether, address(adapter), 1, "");
        assertEq(vault.capUsed(address(weth)), 100 ether, "full cap used");

        // Half a CAP_PERIOD passes: under old cap (100 ether), exactly 50 ether refills -> used = 50 ether.
        vm.warp(1_000_000 + 12 hours);
        vault.setMaxPerPeriod(address(weth), 1000 ether);
        assertEq(vault.capUsed(address(weth)), 50 ether, "settled used stays 50 ether");
        assertEq(vault.capUpdatedAt(address(weth)), 1_000_000 + 12 hours, "timestamp updated on cap change");

        // Without settling, refill would have been 500 ether (used=0) and 951 ether would pass.
        vm.prank(RFQ);
        vm.expectRevert(AaveV3MakerVault.PeriodCapExceeded.selector);
        vault.onQueueRFQFill(address(weth), 951 ether, address(adapter), 2, "");

        // Remaining capacity is exactly 1000 - 50 = 950 ether.
        vm.prank(RFQ);
        vault.onQueueRFQFill(address(weth), 950 ether, address(adapter), 2, "");
        assertEq(vault.capUsed(address(weth)), 1000 ether, "exact remaining cap consumed");
    }

    function test_vault_setMaxPerPeriod_lowerBelowUsed_revertsCleanly() external {
        vm.warp(2_000_000);
        (AaveV3MakerVault vault, EdgeMockERC20 weth, EdgeMockAdapter adapter) = _setupVault();

        vault.setMaxPerPeriod(address(weth), 100 ether);
        vm.prank(RFQ);
        vault.onQueueRFQFill(address(weth), 80 ether, address(adapter), 1, "");

        // Lower period cap below currently used 80 ether.
        vault.setMaxPerPeriod(address(weth), 50 ether);
        assertEq(vault.capUsed(address(weth)), 80 ether, "used preserved");

        // Must revert with PeriodCapExceeded, not Panic(0x11) arithmetic underflow.
        vm.prank(RFQ);
        vm.expectRevert(AaveV3MakerVault.PeriodCapExceeded.selector);
        vault.onQueueRFQFill(address(weth), 1, address(adapter), 2, "");

        // After 12h at 50/day, refill is 25 -> used = 55 > 50, still reverts.
        vm.warp(2_000_000 + 12 hours);
        vm.prank(RFQ);
        vm.expectRevert(AaveV3MakerVault.PeriodCapExceeded.selector);
        vault.onQueueRFQFill(address(weth), 1, address(adapter), 2, "");

        // After 18h total at 50/day, refill is 37.5 -> used = 42.5, leaving 7.5 ether headroom.
        vm.warp(2_000_000 + 18 hours);
        vm.prank(RFQ);
        vault.onQueueRFQFill(address(weth), 7 ether, address(adapter), 2, "");
        assertEq(vault.capUsed(address(weth)), 49.5 ether, "used updated after drain");
    }

    function test_vault_setMaxPerPeriod_toggleViaZero_cannotBypassSettledBucket() external {
        vm.warp(3_000_000);
        (AaveV3MakerVault vault, EdgeMockERC20 weth, EdgeMockAdapter adapter) = _setupVault();

        vault.setMaxPerPeriod(address(weth), 100 ether);
        vm.prank(RFQ);
        vault.onQueueRFQFill(address(weth), 100 ether, address(adapter), 1, "");

        // Wait 12h (50 ether refilled at 100/day), toggle to 0 then immediately raise to 1000.
        vm.warp(3_000_000 + 12 hours);
        vault.setMaxPerPeriod(address(weth), 0);
        assertEq(vault.capUsed(address(weth)), 50 ether, "disabling settles bucket instead of wiping");

        vault.setMaxPerPeriod(address(weth), 1000 ether);
        vm.prank(RFQ);
        vm.expectRevert(AaveV3MakerVault.PeriodCapExceeded.selector);
        vault.onQueueRFQFill(address(weth), 951 ether, address(adapter), 2, "");

        vm.prank(RFQ);
        vault.onQueueRFQFill(address(weth), 950 ether, address(adapter), 2, "");
        assertEq(vault.capUsed(address(weth)), 1000 ether, "toggle via zero keeps exact settled cap");
    }

    function test_etherFi_paused_rejectsOversizedReturnData() external {
        EdgeBombToken bomb = new EdgeBombToken();
        EdgeMockEtherFiLP lp = new EdgeMockEtherFiLP(address(bomb));
        EdgeMockEtherFiNFT nft = new EdgeMockEtherFiNFT(address(lp));
        EtherFiWithdrawalAdapter adapter = new EtherFiWithdrawalAdapter(RFQ, address(nft), address(0x3333));

        ClaimInfo memory info = adapter.getClaimInfo(1);
        assertTrue(!info.isSafe, "64-byte paused() reply must fail closed");
    }

    function test_lido_finalizedWithZeroCheckpoint_skipsHints() external {
        EdgeMockLidoZeroCp q = new EdgeMockLidoZeroCp();
        LidoWithdrawalAdapter adapter =
            new LidoWithdrawalAdapter(RFQ, address(q), address(0x3333), address(0x4444), address(0x5555));

        ClaimInfo memory info = adapter.getClaimInfo(1);
        assertEq(info.faceValue, 25 ether, "nominal amount returned when lastCp == 0");
        assertTrue(info.isClaimable, "finalized ticket marked claimable");
        assertTrue(info.isSafe, "healthy queue marked safe");
    }

    function test_erc7540_postExecClaimBalanceSweep() external {
        EdgeMockERC20 usdc = new EdgeMockERC20();
        EdgeMockERC7540Vault vault = new EdgeMockERC7540Vault(usdc);
        ERC7540QueueAdapter adapter = new ERC7540QueueAdapter(RFQ, address(vault));

        vault.mint(address(this), 100e6);
        vault.approve(address(adapter), 100e6);
        (uint256 ticketId, address clone) = adapter.requestRedeemTicket(100e6);

        vault.setState(clone, 0, 100e6);
        vault.setBonusPush(5e6);

        uint256 out = adapter.claim(ticketId, RECIPIENT);
        assertEq(out, 105e6, "claim sweeps post-execClaim assets pushed to clone");
        assertEq(usdc.balanceOf(RECIPIENT), 105e6, "recipient got redeem plus swept bonus");
        assertEq(usdc.balanceOf(clone), 0, "clone balance drained");
    }

    function test_erc7540_foreignPendingShares_vsPartialSettlement() external {
        EdgeMockERC20 usdc = new EdgeMockERC20();
        EdgeMockERC7540Vault vault = new EdgeMockERC7540Vault(usdc);
        ERC7540QueueAdapter adapter = new ERC7540QueueAdapter(RFQ, address(vault));

        vault.mint(address(this), 100e6);
        vault.approve(address(adapter), 100e6);
        (uint256 ticketId, address clone) = adapter.requestRedeemTicket(100e6);

        // N-09: own 100 shares are all claimable; attacker adds 50 foreign pending shares.
        vault.setState(clone, 50e6, 100e6);
        ClaimInfo memory info = adapter.getClaimInfo(ticketId);
        assertTrue(info.isSafe, "foreign pending must not mark settled ticket unsafe");
        assertEq(info.faceValue, 100e6, "foreign pending excluded from faceValue");

        // R-17: partial settlement (40 claimable, 60 still pending) + 60 cash stranded in clone.
        vault.setState(clone, 60e6, 40e6);
        usdc.mint(clone, 60e6);
        ClaimInfo memory partialInfo = adapter.getClaimInfo(ticketId);
        assertTrue(!partialInfo.isSafe, "partial settlement with own pending stays unsafe");
        assertEq(partialInfo.faceValue, 160e6, "all own pending plus claimable plus stranded priced");
    }
}
