// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import "../../contracts/ERC20Swap.sol";
import "forge-std/Test.sol";

// Fixed vector shared with test/evm-htlc.test.mjs. If swapKey() in src/evm-htlc.mjs
// ever drifts from ERC20Swap.hashValues, these two disagree.
contract ERC20SwapKeyTest is Test {
    ERC20Swap internal swapper;

    bytes32 internal constant PREIMAGE_HASH = hex"1111111111111111111111111111111111111111111111111111111111111111";
    uint256 internal constant AMOUNT = 123;
    address internal constant TOKEN = 0x1000000000000000000000000000000000000001;
    address internal constant CLAIM = 0x2000000000000000000000000000000000000002;
    address internal constant REFUND = 0x3000000000000000000000000000000000000003;
    uint256 internal constant TIMELOCK = 777;

    bytes32 internal constant EXPECTED = 0xfbee5e83991586b683761286ea11166519d289972bb6dc2aa3c7d2e44348f0c4;

    function test_fixed_vector_key_matches_js() public {
        swapper = new ERC20Swap();
        // Token is a fixed address, so stub its transferFrom.
        vm.mockCall(
            TOKEN,
            abi.encodeWithSelector(bytes4(0x23b872dd), REFUND, address(swapper), AMOUNT),
            abi.encode(true)
        );
        vm.prank(REFUND);
        swapper.lock(PREIMAGE_HASH, AMOUNT, TOKEN, CLAIM, TIMELOCK);

        bytes32 key = swapper.hashValues(PREIMAGE_HASH, AMOUNT, TOKEN, CLAIM, REFUND, TIMELOCK);
        assertEq(key, EXPECTED, "key vector differs from JS");
        assertTrue(swapper.swaps(key), "swap not locked under the key");
    }
}
