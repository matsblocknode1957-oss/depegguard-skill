// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @dev Minimal stand-in for DepegEventRegistry used in ProtectionHoldLedger unit tests.
///      Allows per-eventId state to be set so forceReleaseHold's terminal gate can be tested.
contract MockEventRegistry {
    mapping(bytes32 => uint8) private _states;

    function setState(bytes32 eventId, uint8 state) external {
        _states[eventId] = state;
    }

    function getEventState(bytes32 eventId) external view returns (uint8) {
        return _states[eventId];
    }
}
