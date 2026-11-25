// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IAccessControl {
    function hasRole(bytes32 role, address account) external view returns (bool);
}

interface IDepegEventRegistry {
    /// @notice Returns the State uint8 of the given event (see DepegEventRegistry.State enum).
    ///         Returns 0 (WATCH) for unknown eventIds — which is non-terminal and safe.
    function getEventState(bytes32 eventId) external view returns (uint8);
    /// @notice Returns the coin address associated with the given event.
    function getEventCoin(bytes32 eventId) external view returns (address);
    /// @notice Returns the currently active (non-terminal) event ID for a coin, or bytes32(0) if none.
    function getActiveEventId(address coin) external view returns (bytes32);
}

/// @notice Per-vault freeze behaviour required by each hold.
///         FULL_FREEZE         — block deposits AND withdrawals.
///         DEPOSIT_ONLY_FREEZE — block new deposits only; leave withdrawals open.
///
///         Naming and values deliberately match ExposureRegistry.FreezeMode (PR #4)
///         so the two enums are ABI-compatible without an import dependency.
enum FreezeMode { FULL_FREEZE, DEPOSIT_ONLY_FREEZE }

/// @title  ProtectionHoldLedger
/// @notice Records per-hold identity for every active vault protection,
///         including the freeze mode each hold requires.
///
///         A vault's hold count must reach zero before any unfreeze is authorised.
///         When holds with different modes coexist, the aggregate required mode is
///         FULL_FREEZE as long as any FULL_FREEZE hold remains; once only
///         DEPOSIT_ONLY_FREEZE holds remain the coordinator may downgrade the vault
///         from a full pause to a deposit-only freeze without releasing it entirely.
///
///         Each hold carries full identity (rootIncidentId, assetId, vault, mode) so
///         resumeProtectionTracking can validate lineage without trusting a bare counter.
contract ProtectionHoldLedger {

    // ── Structs ───────────────────────────────────────────────────────────────

    struct ProtectionHold {
        bytes32    holdId;
        bytes32    rootIncidentId;
        bytes32    assetId;
        address    vault;
        FreezeMode requiredMode;
        bool       active;
    }

    // ── Storage ───────────────────────────────────────────────────────────────

    bytes32 public constant GOVERNANCE_ROLE = keccak256("GOVERNANCE_ROLE");

    /// @dev First terminal State value (State.NORMAL == 7); states >= this are terminal.
    uint8 private constant TERMINAL_THRESHOLD = 7;

    address public governance;
    address public coordinator;

    /// @notice Optional: address of the DepegEventRegistry consulted by forceReleaseHold.
    ///         Must expose getEventState(bytes32) external view returns (uint8).
    ///         Set by governance via setEventRegistry; required before forceReleaseHold.
    address public eventRegistry;

    // vault → CustomerOverrideModule approved by that vault's governance
    mapping(address => address) public vaultApprovedModule;

    mapping(bytes32 => ProtectionHold) public holds;
    mapping(address => uint256)        public activeHoldCount;
    // Counts how many currently-active holds on each vault require FULL_FREEZE.
    // When this reaches zero (but activeHoldCount > 0), only DEPOSIT_ONLY holds
    // remain and the coordinator may downgrade the vault's freeze state.
    mapping(address => uint256)        public fullFreezeHoldCount;

    uint256 private _nonce;

    // ── Events ────────────────────────────────────────────────────────────────

    event HoldAcquired(
        bytes32    indexed holdId,
        bytes32    indexed rootIncidentId,
        bytes32           assetId,
        address           vault,
        FreezeMode        requiredMode
    );
    event HoldReleased(
        bytes32 indexed holdId,
        address         vault,
        bool            vaultFullyReleased
    );
    event HoldReleasedByOverride(
        bytes32 indexed holdId,
        address         vault,
        bool            vaultFullyReleased
    );
    event HoldForceReleased(
        bytes32 indexed holdId,
        address         vault,
        address         caller
    );
    event CoordinatorTransferred(address indexed oldCoordinator, address indexed newCoordinator);
    event GovernanceTransferred(address indexed oldGovernance, address indexed newGovernance);
    event EventRegistrySet(address indexed previous, address indexed next);
    event VaultModuleApproved(address indexed vault, address indexed module);
    event VaultModuleRevoked(address indexed vault, address indexed previousModule);

    // ── Errors ────────────────────────────────────────────────────────────────

    error Unauthorized();
    error ZeroAddress();
    error HoldNotFound(bytes32 holdId);
    error HoldAlreadyReleased(bytes32 holdId);
    error NoActiveHolds(address vault);
    error EventRegistryNotSet();
    error EventNotTerminal(bytes32 rootIncidentId, uint8 state);
    error ActiveEventExists(address coin, bytes32 activeEventId);

    // ── Constructor ───────────────────────────────────────────────────────────

    constructor(address _governance, address _coordinator) {
        if (_governance   == address(0)) revert ZeroAddress();
        if (_coordinator  == address(0)) revert ZeroAddress();
        governance  = _governance;
        coordinator = _coordinator;
    }

    // ── getHold ───────────────────────────────────────────────────────────────

    function getHold(bytes32 holdId) external view returns (ProtectionHold memory) {
        return holds[holdId];
    }

    // ── requiredFreezeMode ────────────────────────────────────────────────────

    /// @notice Returns the strictest freeze mode currently required by any active
    ///         hold on `vault`.  Returns FULL_FREEZE when at least one hold requires
    ///         it; DEPOSIT_ONLY_FREEZE otherwise (including when no holds exist —
    ///         callers should check activeHoldCount before acting on this value).
    function requiredFreezeMode(address vault) external view returns (FreezeMode) {
        if (activeHoldCount[vault] == 0) revert NoActiveHolds(vault);
        return fullFreezeHoldCount[vault] > 0
            ? FreezeMode.FULL_FREEZE
            : FreezeMode.DEPOSIT_ONLY_FREEZE;
    }

    // ── transferCoordinator ───────────────────────────────────────────────────

    function transferCoordinator(address newCoordinator) external {
        if (msg.sender != coordinator) revert Unauthorized();
        if (newCoordinator == address(0)) revert ZeroAddress();
        address old = coordinator;
        coordinator = newCoordinator;
        emit CoordinatorTransferred(old, newCoordinator);
    }

    // ── transferGovernance ────────────────────────────────────────────────────

    function transferGovernance(address newGovernance) external {
        if (msg.sender != governance) revert Unauthorized();
        if (newGovernance == address(0)) revert ZeroAddress();
        address old = governance;
        governance = newGovernance;
        emit GovernanceTransferred(old, newGovernance);
    }

    // ── forceTransferCoordinator ──────────────────────────────────────────────

    /// @notice Emergency override: governance can rotate the coordinator even if
    ///         the current coordinator is compromised or unresponsive.
    function forceTransferCoordinator(address newCoordinator) external {
        if (msg.sender != governance) revert Unauthorized();
        if (newCoordinator == address(0)) revert ZeroAddress();
        address old = coordinator;
        coordinator = newCoordinator;
        emit CoordinatorTransferred(old, newCoordinator);
    }

    // ── setEventRegistry ──────────────────────────────────────────────────────

    /// @notice Point the ledger at a DepegEventRegistry so forceReleaseHold can
    ///         confirm the linked event is terminal before releasing a stranded hold.
    function setEventRegistry(address newEventRegistry) external {
        if (msg.sender != governance) revert Unauthorized();
        if (newEventRegistry == address(0)) revert ZeroAddress();
        address old = eventRegistry;
        eventRegistry = newEventRegistry;
        emit EventRegistrySet(old, newEventRegistry);
    }

    // ── acquire ───────────────────────────────────────────────────────────────

    /// @notice Register a new protection hold for a vault.
    ///         Called by the coordinator when a vault is frozen.
    ///         `mode` records what physical freeze level this hold requires so
    ///         release() can correctly aggregate remaining requirements.
    ///         Returns the holdId — callers must persist this to call release later.
    function acquire(
        address    vault,
        bytes32    rootIncidentId,
        bytes32    assetId,
        FreezeMode mode
    ) external returns (bytes32 holdId) {
        if (msg.sender != coordinator) revert Unauthorized();
        if (vault == address(0))       revert ZeroAddress();

        holdId = keccak256(abi.encode(rootIncidentId, vault, assetId, block.timestamp, ++_nonce));
        holds[holdId] = ProtectionHold({
            holdId:         holdId,
            rootIncidentId: rootIncidentId,
            assetId:        assetId,
            vault:          vault,
            requiredMode:   mode,
            active:         true
        });
        activeHoldCount[vault]++;
        if (mode == FreezeMode.FULL_FREEZE) fullFreezeHoldCount[vault]++;
        emit HoldAcquired(holdId, rootIncidentId, assetId, vault, mode);
    }

    // ── release ───────────────────────────────────────────────────────────────

    /// @notice Release an active hold.
    ///         Returns true when the vault's activeHoldCount reaches zero —
    ///         the coordinator may then fully unfreeze the vault.
    ///         When false, call requiredFreezeMode() to determine whether the
    ///         remaining holds allow a downgrade (e.g. FULL_FREEZE → DEPOSIT_ONLY).
    function release(bytes32 holdId) external returns (bool vaultFullyReleased) {
        if (msg.sender != coordinator) revert Unauthorized();
        address vault_;
        (vault_, vaultFullyReleased) = _release(holdId);
        emit HoldReleased(holdId, vault_, vaultFullyReleased);
    }

    // ── approveVaultModule ────────────────────────────────────────────────────
    // Callable only by an address holding GOVERNANCE_ROLE on `vault` (the customer).
    // StableGuard governance has no path to set or change this.

    // M-02: passing address(0) revokes the approved module; emits VaultModuleRevoked.
    function approveVaultModule(address vault, address module) external {
        if (!IAccessControl(vault).hasRole(GOVERNANCE_ROLE, msg.sender)) revert Unauthorized();
        address previous = vaultApprovedModule[vault];
        vaultApprovedModule[vault] = module;
        if (module == address(0)) {
            emit VaultModuleRevoked(vault, previous);
        } else {
            emit VaultModuleApproved(vault, module);
        }
    }

    // ── releaseByOverride ─────────────────────────────────────────────────────

    /// @notice Release an active hold on behalf of a CustomerOverrideModule.
    ///         Bypasses the coordinator check; callable only by the module that
    ///         the hold's vault's governance has approved via approveVaultModule.
    function releaseByOverride(bytes32 holdId) external returns (bool vaultFullyReleased) {
        ProtectionHold storage h = holds[holdId];
        if (h.vault == address(0)) revert HoldNotFound(holdId);
        if (msg.sender != vaultApprovedModule[h.vault]) revert Unauthorized();
        address vault_;
        (vault_, vaultFullyReleased) = _release(holdId);
        emit HoldReleasedByOverride(holdId, vault_, vaultFullyReleased);
    }

    // ── forceReleaseHold ──────────────────────────────────────────────────────

    /// @notice Emergency: governance releases a stranded hold after the linked
    ///         depeg event has reached a terminal state (NORMAL/EXPIRED/FAILED/SUPERSEDED).
    ///         Requires eventRegistry to be set via setEventRegistry first.
    ///
    ///         Safety gates:
    ///           - EventNotTerminal: the linked event is still active (state < 7).
    ///           - ActiveEventExists: the coin has an active resumed event (created by
    ///             resumeProtectionTracking after the root event expired); releasing mid-
    ///             depeg via the resume lineage is blocked even though the root event's
    ///             state is terminal.
    ///
    ///         IMPORTANT: this function clears the ledger hold only. The vault owner
    ///         must still unpause the vault and restore any caps (e.g. Morpho market caps)
    ///         separately. The registry gate is an operational safety rail; it is not a
    ///         defence against malicious governance — governance can also rotate the
    ///         coordinator or swap the event registry.
    function forceReleaseHold(bytes32 holdId) external {
        if (msg.sender != governance) revert Unauthorized();
        if (eventRegistry == address(0)) revert EventRegistryNotSet();
        ProtectionHold storage h = holds[holdId];
        if (h.vault == address(0)) revert HoldNotFound(holdId);
        if (!h.active)             revert HoldAlreadyReleased(holdId);
        IDepegEventRegistry reg = IDepegEventRegistry(eventRegistry);
        uint8 state = reg.getEventState(h.rootIncidentId);
        if (state < TERMINAL_THRESHOLD) revert EventNotTerminal(h.rootIncidentId, state);
        address coin   = reg.getEventCoin(h.rootIncidentId);
        bytes32 liveId = reg.getActiveEventId(coin);
        if (liveId != bytes32(0)) revert ActiveEventExists(coin, liveId);
        address vault_ = h.vault;
        _release(holdId);
        emit HoldForceReleased(holdId, vault_, msg.sender);
    }

    // ── _release ──────────────────────────────────────────────────────────────

    /// @dev Shared release logic used by release(), releaseByOverride(), and forceReleaseHold().
    ///      Validates the hold exists and is active, updates ledger state, and returns
    ///      the vault address and whether all holds on that vault are now released.
    function _release(bytes32 holdId) private returns (address vault_, bool vaultFullyReleased) {
        ProtectionHold storage h = holds[holdId];
        if (h.vault == address(0)) revert HoldNotFound(holdId);
        if (!h.active)             revert HoldAlreadyReleased(holdId);
        vault_ = h.vault;
        h.active = false;
        if (h.requiredMode == FreezeMode.FULL_FREEZE) fullFreezeHoldCount[vault_]--;
        activeHoldCount[vault_]--;
        vaultFullyReleased = activeHoldCount[vault_] == 0;
    }
}
