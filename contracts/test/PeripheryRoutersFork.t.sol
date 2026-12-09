// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TestBase} from "./TestBase.sol";
import {QueueRFQ} from "../src/QueueRFQ.sol";
import {IERC20Minimal} from "../src/interfaces/IERC20Minimal.sol";
import {LidoWithdrawalAdapter} from "../src/adapters/LidoWithdrawalAdapter.sol";
import {EtherFiWithdrawalAdapter} from "../src/adapters/EtherFiWithdrawalAdapter.sol";
import {MapleSyrupAdapter} from "../src/adapters/MapleSyrupAdapter.sol";
import {AaveV3MakerVault} from "../src/maker/AaveV3MakerVault.sol";
import {WeETHExitRouter} from "../src/periphery/WeETHExitRouter.sol";
import {MultiBidRouter} from "../src/periphery/MultiBidRouter.sol";

interface IForkWETH is IERC20Minimal {
    function deposit() external payable;
}

interface IForkStETH is IERC20Minimal {
    function submit(address _referral) external payable returns (uint256);
}

interface IForkEtherFiLP {
    function deposit() external payable returns (uint256);
}

interface IForkWeETH is IERC20Minimal {
    function wrap(uint256 _eETHAmount) external returns (uint256);
    function getEETHByWeETH(uint256 _weETHAmount) external view returns (uint256);
}

interface IForkOwnerOf {
    function ownerOf(uint256 tokenId) external view returns (address);
}

interface IForkERC20NoReturn {
    function transfer(address to, uint256 amount) external;
    function approve(address spender, uint256 amount) external;
}

/// @title PeripheryRoutersForkTest
/// @notice Pinned Ethereum mainnet fork proofs (block 26,583,426) for stateless periphery routers
///         calling frozen v1-core `QueueRFQ.fillBidTo` and real Aave v3 `AaveV3MakerVault`s.
contract PeripheryRoutersForkTest is TestBase {
    uint256 internal constant FORK_BLOCK = 26_583_426;

    address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address internal constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address internal constant AAVE_V3_POOL = 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2;

    address internal constant STETH = 0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84;
    address internal constant WSTETH = 0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0;
    address internal constant LIDO_WQ = 0x889edC2eDab5f40e902b864aD4d7AdE8E412F9B1;

    address internal constant EETH = 0x35fA164735182de50811E8e2E824cFb9B6118ac2;
    address internal constant WEETH = 0xCd5fE23C85820F7B72D0926FC9b05b43E359b7ee;
    address internal constant ETHERFI_LP = 0x308861A430be4cce5502d0A12724771Fc6DaF216;
    address internal constant ETHERFI_WQ = 0x7d5706f6ef3F89B3951E23e557CDFBC3239D4E2c;

    address internal constant SYRUP_USDC = 0x80ac24aA929eaF5013f6436cdA2a7ba190f5Cc0b;
    address internal constant SYRUP_USDC_WHALE = 0x000000000004444c5dc75cB358380D2e3dE08A90;
    address internal constant USDC_WHALE = 0x37305B1cD40574E4C5Ce33f8e8306Be057fD7341;

    QueueRFQ internal rfq;
    LidoWithdrawalAdapter internal lidoAdapter;
    EtherFiWithdrawalAdapter internal efAdapter;
    MapleSyrupAdapter internal mapleAdapter;
    WeETHExitRouter internal weRouter;
    MultiBidRouter internal multiRouter;

    uint256 internal constant MAKER_A_PK = 0xA101;
    uint256 internal constant MAKER_B_PK = 0xB202;
    address internal makerA;
    address internal makerB;
    AaveV3MakerVault internal vaultA;
    AaveV3MakerVault internal vaultB;
    address internal feeRecipient = address(0xFEE2026);

    function setUp() public {
        string memory rpc = vm.envOr("ETH_RPC_URL", string("https://ethereum-rpc.publicnode.com"));
        vm.createSelectFork(rpc, FORK_BLOCK);

        makerA = vm.addr(MAKER_A_PK);
        makerB = vm.addr(MAKER_B_PK);
        rfq = new QueueRFQ(feeRecipient, 200);
        lidoAdapter = new LidoWithdrawalAdapter(address(rfq), LIDO_WQ, WETH, STETH, WSTETH);
        efAdapter = new EtherFiWithdrawalAdapter(address(rfq), ETHERFI_WQ, WETH);
        mapleAdapter = new MapleSyrupAdapter(address(rfq), SYRUP_USDC);

        weRouter = new WeETHExitRouter(address(rfq), address(efAdapter), WEETH);
        multiRouter = new MultiBidRouter(address(rfq), address(lidoAdapter), address(weRouter));

        vaultA = _setupVault(makerA, 1_500 ether, 150_000e6);
        vaultB = _setupVault(makerB, 1_000 ether, 150_000e6);
    }

    function _setupVault(address owner, uint256 wethAmt, uint256 usdcAmt)
        internal
        returns (AaveV3MakerVault v)
    {
        v = new AaveV3MakerVault(owner, address(rfq), AAVE_V3_POOL);
        vm.deal(owner, wethAmt);
        vm.prank(USDC_WHALE);
        IForkERC20NoReturn(USDC).transfer(owner, usdcAmt);

        vm.startPrank(owner);
        IForkWETH(WETH).deposit{value: wethAmt}();
        IForkWETH(WETH).approve(address(v), wethAmt);
        v.depositToAave(WETH, wethAmt);
        IForkERC20NoReturn(USDC).approve(address(v), usdcAmt);
        v.depositToAave(USDC, usdcAmt);
        v.setAdapterAllowed(address(lidoAdapter), true);
        v.setAdapterAllowed(address(efAdapter), true);
        v.setAdapterAllowed(address(mapleAdapter), true);
        vm.stopPrank();
    }

    function _sign(uint256 pk, QueueRFQ.QueueBid memory bid) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, rfq.hashDigest(bid));
        return abi.encodePacked(r, s, v);
    }

    function testFork_WeETHExitRouter_OneTx_WeETH_WithAaveV3Vault() public {
        address user = address(0x5E11A1);
        vm.deal(user, 100 ether);
        vm.startPrank(user);
        IForkEtherFiLP(ETHERFI_LP).deposit{value: 100 ether}();
        uint256 eBal = IERC20Minimal(EETH).balanceOf(user);
        IERC20Minimal(EETH).approve(WEETH, eBal);
        uint256 weBal = IForkWeETH(WEETH).wrap(eBal);
        uint256 estEEth = IForkWeETH(WEETH).getEETHByWeETH(weBal);

        QueueRFQ.QueueBid memory bid = QueueRFQ.QueueBid({
            maker: address(vaultA),
            recipient: makerA,
            adapter: address(efAdapter),
            payoutToken: WETH,
            discountCbp: 800, // 8.00 bps
            maxQueuePos: 1_000_000,
            minFaceValue: 1 ether,
            maxFaceValue: 500 ether,
            maxTotalFace: 1_000 ether,
            deadline: block.timestamp + 300,
            nonce: 1,
            requireSafe: true,
            allowClaimable: false,
            useCallback: true
        });

        IERC20Minimal(WEETH).approve(address(weRouter), weBal);
        uint256 g0 = gasleft();
        (uint256 reqId, uint256 paid, uint256 fee) =
            weRouter.requestAndFillWeETH(weBal, bid, _sign(MAKER_A_PK, bid), (estEEth * 998) / 1000, "");
        uint256 gasUsed = g0 - gasleft();
        vm.stopPrank();

        emit log_named_uint("1-TX weETH reqId", reqId);
        emit log_named_uint("1-TX weETH payout", paid);
        emit log_named_uint("1-TX weETH gas", gasUsed);

        assertTrue(reqId > 0, "minted real ether.fi NFT");
        assertEq(IForkOwnerOf(ETHERFI_WQ).ownerOf(reqId), makerA, "makerA owns real NFT");
        assertEq(IERC20Minimal(WETH).balanceOf(user), paid, "user got WETH");
        assertEq(IERC20Minimal(WETH).balanceOf(feeRecipient), fee, "fee recipient got fee");
        assertEq(IERC20Minimal(WEETH).balanceOf(address(weRouter)), 0, "0 weETH in router");
        assertEq(IERC20Minimal(WETH).balanceOf(address(weRouter)), 0, "0 WETH in router");
        assertEq(IERC20Minimal(EETH).allowance(address(weRouter), ETHERFI_LP), 0, "0 residual eETH allowance");
    }

    function testFork_MultiBidRouter_SplitStETH_AndWeETH_TwoMakers() public {
        address whale = address(0x999111);
        vm.deal(whale, 1_800 ether);
        vm.startPrank(whale);
        IForkStETH(STETH).submit{value: 1_800 ether}(address(0));
        uint256 stBal = IERC20Minimal(STETH).balanceOf(whale);
        uint256 leg0 = 1_200 ether; // auto-chunked into 1,000 + 200
        uint256 leg1 = stBal - leg0;

        QueueRFQ.QueueBid memory bA = QueueRFQ.QueueBid({
            maker: address(vaultA),
            recipient: makerA,
            adapter: address(lidoAdapter),
            payoutToken: WETH,
            discountCbp: 800,
            maxQueuePos: 1_000_000,
            minFaceValue: 1 ether,
            maxFaceValue: 1_000 ether,
            maxTotalFace: 1_500 ether,
            deadline: block.timestamp + 300,
            nonce: 2,
            requireSafe: true,
            allowClaimable: false,
            useCallback: true
        });
        QueueRFQ.QueueBid memory bB = QueueRFQ.QueueBid({
            maker: address(vaultB),
            recipient: makerB,
            adapter: address(lidoAdapter),
            payoutToken: WETH,
            discountCbp: 1200,
            maxQueuePos: 1_000_000,
            minFaceValue: 1 ether,
            maxFaceValue: 1_000 ether,
            maxTotalFace: 1_000 ether,
            deadline: block.timestamp + 300,
            nonce: 2,
            requireSafe: true,
            allowClaimable: false,
            useCallback: true
        });

        MultiBidRouter.SplitLeg[] memory legs = new MultiBidRouter.SplitLeg[](2);
        legs[0] = MultiBidRouter.SplitLeg(leg0, bA, _sign(MAKER_A_PK, bA), "");
        legs[1] = MultiBidRouter.SplitLeg(leg1, bB, _sign(MAKER_B_PK, bB), "");

        IERC20Minimal(STETH).approve(address(multiRouter), stBal);
        (uint256[] memory ids, uint256 paid,) = multiRouter.splitStETH(legs, (stBal * 998) / 1000);
        vm.stopPrank();

        assertEq(ids.length, 3, "3 Lido NFTs (1000 + 200 + ~600)");
        assertEq(IForkOwnerOf(LIDO_WQ).ownerOf(ids[0]), makerA, "chunk 0 makerA");
        assertEq(IForkOwnerOf(LIDO_WQ).ownerOf(ids[1]), makerA, "chunk 1 makerA");
        assertEq(IForkOwnerOf(LIDO_WQ).ownerOf(ids[2]), makerB, "chunk 2 makerB");
        assertEq(IERC20Minimal(WETH).balanceOf(whale), paid, "whale got full WETH payout");
        assertEq(IERC20Minimal(WETH).balanceOf(address(multiRouter)), 0, "0 WETH residual");
    }

    function testFork_MultiBidRouter_SplitMapleSyrupUSDC_TwoVaults() public {
        address seller = address(0x5E11B2);
        uint256 totalShares = 160_000e6; // ~191k USDC split 80k + 80k across two vaults
        vm.prank(SYRUP_USDC_WHALE);
        IForkERC20NoReturn(SYRUP_USDC).transfer(seller, totalShares);

        QueueRFQ.QueueBid memory bA = QueueRFQ.QueueBid({
            maker: address(vaultA),
            recipient: makerA,
            adapter: address(mapleAdapter),
            payoutToken: USDC,
            discountCbp: 1500,
            maxQueuePos: 1_000_000,
            minFaceValue: 10_000e6,
            maxFaceValue: 150_000e6,
            maxTotalFace: 150_000e6,
            deadline: block.timestamp + 300,
            nonce: 3,
            requireSafe: true,
            allowClaimable: false,
            useCallback: true
        });
        QueueRFQ.QueueBid memory bB = QueueRFQ.QueueBid({
            maker: address(vaultB),
            recipient: makerB,
            adapter: address(mapleAdapter),
            payoutToken: USDC,
            discountCbp: 1900,
            maxQueuePos: 1_000_000,
            minFaceValue: 10_000e6,
            maxFaceValue: 150_000e6,
            maxTotalFace: 150_000e6,
            deadline: block.timestamp + 300,
            nonce: 3,
            requireSafe: true,
            allowClaimable: false,
            useCallback: true
        });

        MultiBidRouter.SplitLeg[] memory legs = new MultiBidRouter.SplitLeg[](2);
        legs[0] = MultiBidRouter.SplitLeg(80_000e6, bA, _sign(MAKER_A_PK, bA), "");
        legs[1] = MultiBidRouter.SplitLeg(80_000e6, bB, _sign(MAKER_B_PK, bB), "");

        vm.startPrank(seller);
        IForkERC20NoReturn(SYRUP_USDC).approve(address(multiRouter), totalShares);
        (uint256[] memory tids, uint256 paid,) =
            multiRouter.splitMaple(address(mapleAdapter), legs, 160_000e6);
        vm.stopPrank();

        assertEq(tids.length, 2, "2 Maple tickets");
        assertEq(mapleAdapter.ownerOf(tids[0]), makerA, "ticket 0 makerA");
        assertEq(mapleAdapter.ownerOf(tids[1]), makerB, "ticket 1 makerB");
        assertEq(IERC20Minimal(USDC).balanceOf(seller), paid, "seller got USDC directly");
        assertEq(IERC20Minimal(USDC).balanceOf(address(multiRouter)), 0, "0 USDC residual");
    }
}
