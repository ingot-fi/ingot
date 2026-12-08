// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {QueueRFQ} from "../src/QueueRFQ.sol";
import {LidoWithdrawalAdapter} from "../src/adapters/LidoWithdrawalAdapter.sol";
import {EtherFiWithdrawalAdapter} from "../src/adapters/EtherFiWithdrawalAdapter.sol";
import {ERC7540AdapterFactory} from "../src/adapters/ERC7540CloneFactory.sol";
import {MapleSyrupAdapterFactory} from "../src/adapters/MapleSyrupAdapter.sol";

interface VmDeploy {
    function envAddress(string calldata name) external view returns (address);
    function envOr(string calldata name, uint256 defaultValue) external view returns (uint256);
    function envOr(string calldata name, bool defaultValue) external view returns (bool);
    function startBroadcast() external;
    function stopBroadcast() external;
}

/// @title DeployQueueRFQ
/// @notice Deterministic CREATE2 deployment script for Ingot (`QueueRFQ`) + Ethereum mainnet adapters.
/// @dev Follows ADR-0001 and ADR-0002: deploys frozen `v1-core` by default (`PROTOCOL_FEE_CBP=200`).
///      Set `DEPLOY_EXTENSIONS=true` to also deploy `ERC7540AdapterFactory` and `MapleSyrupAdapterFactory`.
///      Dry-run simulation (spends $0):
///        FEE_RECIPIENT=0xYourSafe forge script script/DeployQueueRFQ.s.sol --rpc-url $ETH_RPC_URL
contract DeployQueueRFQ {
    VmDeploy internal constant vm = VmDeploy(address(uint160(uint256(keccak256("hevm cheat code")))));

    bytes32 internal constant SALT = keccak256("Ingot.v1.mainnet");

    // Canonical Ethereum Mainnet addresses
    address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address internal constant STETH = 0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84;
    address internal constant WSTETH = 0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0;
    address internal constant LIDO_WQ = 0x889edC2eDab5f40e902b864aD4d7AdE8E412F9B1;
    address internal constant ETHERFI_WQ = 0x7d5706f6ef3F89B3951E23e557CDFBC3239D4E2c;

    error InvalidFeeRecipient();
    error InvalidFeeCbp();
    error MissingExternalCode(address target);
    error PostDeployCheckFailed(string check);

    event Deployed(
        address queueRFQ,
        address lidoAdapter,
        address etherFiAdapter,
        address erc7540Factory,
        address mapleFactory
    );

    function _requireCode(address target) internal view {
        if (target.code.length == 0) revert MissingExternalCode(target);
    }

    function run()
        external
        returns (
            QueueRFQ rfq,
            LidoWithdrawalAdapter lido,
            EtherFiWithdrawalAdapter etherFi,
            ERC7540AdapterFactory erc7540Fac,
            MapleSyrupAdapterFactory mapleFac
        )
    {
        address feeRecipient = vm.envAddress("FEE_RECIPIENT");
        uint256 feeCbp = vm.envOr("PROTOCOL_FEE_CBP", uint256(200)); // default 2.00 bps (max 500)
        bool deployExtensions = vm.envOr("DEPLOY_EXTENSIONS", false);

        // N-13: pre-deploy parameter and canonical dependency checks
        if (feeCbp > 500) revert InvalidFeeCbp();
        if (feeCbp > 0 && feeRecipient == address(0)) revert InvalidFeeRecipient();
        if (block.chainid == 1) {
            _requireCode(WETH);
            _requireCode(STETH);
            _requireCode(WSTETH);
            _requireCode(LIDO_WQ);
            _requireCode(ETHERFI_WQ);
        }

        vm.startBroadcast();
        rfq = new QueueRFQ{salt: SALT}(feeRecipient, feeCbp);
        if (block.chainid == 1) {
            lido = new LidoWithdrawalAdapter{salt: SALT}(address(rfq), LIDO_WQ, WETH, STETH, WSTETH);
            etherFi = new EtherFiWithdrawalAdapter{salt: SALT}(address(rfq), ETHERFI_WQ, WETH);
        }
        if (deployExtensions) {
            erc7540Fac = new ERC7540AdapterFactory{salt: SALT}(address(rfq));
            mapleFac = new MapleSyrupAdapterFactory{salt: SALT}(address(rfq));
        }
        vm.stopBroadcast();

        // N-13: post-deploy immutable wiring assertions
        _requireCode(address(rfq));
        if (rfq.feeRecipient() != feeRecipient) revert PostDeployCheckFailed("feeRecipient");
        if (rfq.protocolFeeCbp() != feeCbp) revert PostDeployCheckFailed("protocolFeeCbp");
        if (rfq.domainSeparator() == bytes32(0)) revert PostDeployCheckFailed("domainSeparator");
        if (block.chainid == 1) {
            _requireCode(address(lido));
            _requireCode(address(etherFi));
            if (lido.queueRFQ() != address(rfq)) revert PostDeployCheckFailed("lido.queueRFQ");
            if (address(lido.lidoQueue()) != LIDO_WQ) revert PostDeployCheckFailed("lido.lidoQueue");
            if (lido.weth() != WETH) revert PostDeployCheckFailed("lido.weth");
            if (lido.stETH() != STETH) revert PostDeployCheckFailed("lido.stETH");
            if (lido.wstETH() != WSTETH) revert PostDeployCheckFailed("lido.wstETH");
            if (etherFi.queueRFQ() != address(rfq)) revert PostDeployCheckFailed("etherFi.queueRFQ");
            if (address(etherFi.withdrawNFT()) != ETHERFI_WQ) revert PostDeployCheckFailed("etherFi.withdrawNFT");
            if (etherFi.weth() != WETH) revert PostDeployCheckFailed("etherFi.weth");
        }
        if (deployExtensions) {
            _requireCode(address(erc7540Fac));
            _requireCode(address(mapleFac));
            if (erc7540Fac.queueRFQ() != address(rfq)) revert PostDeployCheckFailed("erc7540Fac.queueRFQ");
            if (mapleFac.queueRFQ() != address(rfq)) revert PostDeployCheckFailed("mapleFac.queueRFQ");
        }

        emit Deployed(address(rfq), address(lido), address(etherFi), address(erc7540Fac), address(mapleFac));
    }
}
