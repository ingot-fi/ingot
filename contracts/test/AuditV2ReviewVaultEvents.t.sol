// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AuditV2ReviewVaultBase} from "./AuditV2ReviewVault.t.sol";

/// @dev The two log cheatcodes these tests need. `TestBase.sol` does not declare them and is left untouched:
///      they are declared here, for this file only, at the same cheatcode address.
interface VmRecordLogs {
    struct Log {
        bytes32[] topics;
        bytes data;
        address emitter;
    }

    function recordLogs() external;
    function getRecordedLogs() external returns (Log[] memory logs);
}

/// @title AuditV2ReviewVaultEventsTest
/// @notice Events of the R-07 and R-09 fixes in `AaveV3MakerVault`. The state changes are covered by
///         `AuditV2ReviewVaultTest`; these tests pin what an indexer sees. Without them, deleting the
///         `emit SignerSet` / `emit TicketRecipientSet` lines of `acceptOwnership` or the `emit PausedSet` line
///         of `pause` goes unnoticed.
contract AuditV2ReviewVaultEventsTest is AuditV2ReviewVaultBase {
    VmRecordLogs internal constant vmLogs = VmRecordLogs(address(uint160(uint256(keccak256("hevm cheat code")))));

    bytes32 internal constant OWNERSHIP_TRANSFERRED = keccak256("OwnershipTransferred(address,address)");
    bytes32 internal constant SIGNER_SET = keccak256("SignerSet(address)");
    bytes32 internal constant TICKET_RECIPIENT_SET = keccak256("TicketRecipientSet(address)");
    bytes32 internal constant PAUSED_SET = keccak256("PausedSet(bool)");

    function _word(address a) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(a)));
    }

    function _acceptAndRecord() internal returns (VmRecordLogs.Log[] memory logs) {
        vm.prank(ownerA);
        mv.transferOwnership(newOwner);
        vmLogs.recordLogs();
        vm.prank(newOwner);
        mv.acceptOwnership();
        logs = vmLogs.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; i++) {
            assertEq(logs[i].emitter, address(mv), "every event comes from the vault");
        }
    }

    /// @notice R-07: with default roles, accepting ownership announces the new signer and the new ticket
    ///         recipient next to the ownership change.
    function test_Fix_R07_AcceptOwnershipEmitsBothRoleEventsWhenBothRolesMove() public {
        VmRecordLogs.Log[] memory logs = _acceptAndRecord();
        assertEq(logs.length, 3, "OwnershipTransferred, SignerSet, TicketRecipientSet");

        assertEq(logs[0].topics.length, 3, "OwnershipTransferred has two indexed arguments");
        assertEq(logs[0].topics[0], OWNERSHIP_TRANSFERRED, "first event is OwnershipTransferred");
        assertEq(logs[0].topics[1], _word(ownerA), "previous owner");
        assertEq(logs[0].topics[2], _word(newOwner), "new owner");

        assertEq(logs[1].topics.length, 2, "SignerSet has one indexed argument");
        assertEq(logs[1].topics[0], SIGNER_SET, "second event is SignerSet");
        assertEq(logs[1].topics[1], _word(newOwner), "signer is the new owner");

        assertEq(logs[2].topics.length, 2, "TicketRecipientSet has one indexed argument");
        assertEq(logs[2].topics[0], TICKET_RECIPIENT_SET, "third event is TicketRecipientSet");
        assertEq(logs[2].topics[1], _word(newOwner), "ticket recipient is the new owner");
    }

    /// @notice R-07: only the role that moves is announced (signer rotated earlier, ticket recipient default).
    function test_Fix_R07_AcceptOwnershipEmitsOnlyTheEventOfTheRoleThatMoved() public {
        vm.prank(ownerA);
        mv.setSigner(hot);

        VmRecordLogs.Log[] memory logs = _acceptAndRecord();
        assertEq(logs.length, 2, "OwnershipTransferred, TicketRecipientSet");
        assertEq(logs[0].topics[0], OWNERSHIP_TRANSFERRED, "first event is OwnershipTransferred");
        assertEq(logs[1].topics[0], TICKET_RECIPIENT_SET, "second event is TicketRecipientSet");
        assertEq(logs[1].topics[1], _word(newOwner), "ticket recipient is the new owner");
    }

    /// @notice R-07 guard: explicit roles do not move, so no role event is emitted.
    function test_Fix_R07_AcceptOwnershipEmitsNoRoleEventForExplicitRoles() public {
        vm.startPrank(ownerA);
        mv.setSigner(hot);
        mv.setTicketRecipient(address(0xC057));
        vm.stopPrank();

        VmRecordLogs.Log[] memory logs = _acceptAndRecord();
        assertEq(logs.length, 1, "OwnershipTransferred only");
        assertEq(logs[0].topics[0], OWNERSHIP_TRANSFERRED, "the event is OwnershipTransferred");
        assertEq(logs[0].topics[1], _word(ownerA), "previous owner");
        assertEq(logs[0].topics[2], _word(newOwner), "new owner");
    }

    /// @notice R-09: a pause pulled by the signer is announced as `PausedSet(true)`.
    function test_Fix_R09_SignerPauseEmitsPausedSet() public {
        vm.prank(ownerA);
        mv.setSigner(hot);

        vmLogs.recordLogs();
        vm.prank(hot);
        mv.pause();
        VmRecordLogs.Log[] memory logs = vmLogs.getRecordedLogs();
        assertEq(logs.length, 1, "one event");
        assertEq(logs[0].emitter, address(mv), "from the vault");
        assertEq(logs[0].topics.length, 1, "PausedSet has no indexed argument");
        assertEq(logs[0].topics[0], PAUSED_SET, "the event is PausedSet");
        assertEq(logs[0].data.length, 32, "one word of data");
        assertEq(uint256(bytes32(logs[0].data)), 1, "PausedSet(true)");
    }
}
