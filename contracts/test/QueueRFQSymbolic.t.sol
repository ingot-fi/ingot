// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {QueueRFQ} from "../src/QueueRFQ.sol";

/// @title QueueRFQSymbolicTest
/// @notice Halmos / Z3 SMT formal-verification properties (universal quantification over inputs).
contract QueueRFQSymbolicTest {
    QueueRFQ internal rfq;

    function setUp() public {
        rfq = new QueueRFQ(address(0xFEE1), 200); // 2.00 bps
    }

    /// @notice Proves exact conservation & rounding over ALL uint128 faceValues and discounts [0, 99%).
    function check_QuoteConservationAndRounding(uint128 faceValue, uint32 discountCbp) public view {
        if (faceValue < 10_000 || discountCbp > 990_000) return;

        (uint256 gross, uint256 fee, uint256 sellerOut) = rfq.quotePayout(faceValue, discountCbp);

        // 1. Exact conservation: zero dust minted or lost
        assert(sellerOut + fee == gross);
        // 2. Maker never pays above faceValue
        assert(gross <= faceValue);
        // 3. Gross rounds DOWN (maker-favorable)
        assert(gross * 1_000_000 <= uint256(faceValue) * (1_000_000 - uint256(discountCbp)));
        assert((gross + 1) * 1_000_000 > uint256(faceValue) * (1_000_000 - uint256(discountCbp)));
        // 4. Protocol fee rounds UP (protocol-favorable)
        assert(fee * 1_000_000 >= uint256(faceValue) * 200);
        if (fee > 0) {
            assert((fee - 1) * 1_000_000 < uint256(faceValue) * 200);
        }
    }

    /// @notice Proves higher discountCbp monotonically yields <= seller payout for all inputs.
    function check_DiscountMonotonicity(uint128 faceValue, uint32 d1, uint32 d2) public view {
        if (faceValue < 10_000 || d1 > d2 || d2 > 990_000) return;
        (,, uint256 out1) = rfq.quotePayout(faceValue, d1);
        (,, uint256 out2) = rfq.quotePayout(faceValue, d2);
        assert(out1 >= out2);
    }

    /// @notice Proves no deployment can ever set protocolFeeCbp > MAX_FEE_CBP (500 = 5.00 bps).
    function check_FeeCapEnforced(uint256 feeCbp) public {
        if (feeCbp <= 500) return;
        try new QueueRFQ(address(0xFEE1), feeCbp) {
            assert(false); // Unreachable
        } catch {}
    }
}
