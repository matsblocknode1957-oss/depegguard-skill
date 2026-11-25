// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @dev Minimal stand-in for DepegEventRegistry used in ProtectionHoldLedger unit tests.
///      Allows per-eventId state, coin, and active-event mapping to be set directly so
///      forceReleaseHold's terminal gate and lineage gate can both be tested.
///      Unmapped keys return type defaults (0 / address(0) / bytes32(0)), so existing
///      tests that only call setState continue to pass without modification.
contract MockEventRegistry {
    mapping(bytes32 => uint8)   private _states;
    mapping(bytes32 => address) private _coins;
    mapping(address => bytes32) private _activeEvents;

    function setState(bytes32 eventId, uint8 state) external {
        _states[eventId] = state;
    }

    function setCoin(bytes32 eventId, address coin) external {
        _coins[eventId] = coin;
    }

    function setActiveEvent(address coin, bytes32 eventId) external {
        _activeEvents[coin] = eventId;
    }

    function getEventState(bytes32 eventId) external view returns (uint8) {
        return _states[eventId];
    }

    function getEventCoin(bytes32 eventId) external view returns (address) {
        return _coins[eventId];
    }

    function getActiveEventId(address coin) external view returns (bytes32) {
        return _activeEvents[coin];
    }
}
