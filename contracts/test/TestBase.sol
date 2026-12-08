// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

interface Vm {
    function addr(uint256 privateKey) external pure returns (address keyAddr);
    function sign(uint256 privateKey, bytes32 digest) external pure returns (uint8 v, bytes32 r, bytes32 s);
    function prank(address msgSender) external;
    function startPrank(address msgSender) external;
    function stopPrank() external;
    function deal(address account, uint256 newBalance) external;
    function warp(uint256 newTimestamp) external;
    function chainId(uint256 newChainId) external;
    function expectRevert(bytes4 revertData) external;
    function expectRevert() external;
    function createSelectFork(string calldata urlOrAlias, uint256 blockNumber) external returns (uint256);
    function envOr(string calldata name, string calldata defaultValue) external view returns (string memory);
    function store(address target, bytes32 slot, bytes32 value) external;
    function load(address target, bytes32 slot) external view returns (bytes32);
    function assume(bool condition) external pure;
}

abstract contract TestBase {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    event log_named_uint(string key, uint256 val);
    event log_named_address(string key, address val);

    error AssertionFailed(string reason);

    function assertTrue(bool cond, string memory reason) internal pure {
        if (!cond) revert AssertionFailed(reason);
    }

    function assertEq(uint256 a, uint256 b, string memory reason) internal pure {
        if (a != b) revert AssertionFailed(reason);
    }

    function assertEq(address a, address b, string memory reason) internal pure {
        if (a != b) revert AssertionFailed(reason);
    }

    function assertEq(bytes32 a, bytes32 b, string memory reason) internal pure {
        if (a != b) revert AssertionFailed(reason);
    }
}
