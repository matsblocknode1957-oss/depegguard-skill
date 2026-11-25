// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IExposureRegistry {
    enum FreezeMode { FULL_FREEZE, DEPOSIT_ONLY_FREEZE }
    function isExposed(address vault, bytes32 symbol) external view returns (bool);
    function vaultFreezeMode(address vault) external view returns (FreezeMode);
}

interface IMorphoSentinelAdapter {
    function onDepeg(address coin, uint8 score) external returns (uint256 marketsCapped);
    function onRecovery(address coin) external;
}

interface IVaultOwner {
    function owner() external view returns (address);
}

interface IPausable {
    function pause() external;
    function unpause() external;
    function paused() external view returns (bool);
    function pauseDeposits() external;
    function unpauseDeposits() external;
    function depositsFrozen() external view returns (bool);
}

interface IDepegEventRegistry {
    enum State {
        WATCH, CONFIRMED_DEPEG, PROTECTION_PENDING, PARTIALLY_PROTECTED,
        PROTECTED, RECOVERY_PENDING, PARTIALLY_RECOVERED,
        NORMAL, EXPIRED, FAILED, SUPERSEDED
    }
    enum DestState { PENDING, COMPLETE, SUPERSEDED, FAILED, HOLD_PAUSED }
    struct DestinationInput { uint64 chainSelector; address vault; }

    function processReport(address coin, uint8 score, bytes32 evidenceRoot)
        external returns (bytes32 eventId, State resultState);
    function initiateProtection(bytes32 eventId, DestinationInput[] calldata dests) external;
    function destinationCallback(bytes32 eventId, uint256 destIndex, DestState newDestState) external;
    function getDestinationState(bytes32 eventId, uint256 destIndex) external view returns (DestState);
    function markHoldPaused(bytes32 eventId, uint256 destIndex) external;
    function resumeProtectionTracking(
        address coin,
        bytes32 evidenceRoot,
        DestinationInput[] calldata dests,
        bytes32 expiredEventId,
        bytes32 holdId
    ) external returns (bytes32 eventId);
    function finalizeRecovery(bytes32 eventId) external;
    function getEventRootIncidentId(bytes32 eventId) external view returns (bytes32);
    function getEventCompositeScore(bytes32 eventId) external view returns (uint8);
}

interface IProtectionHoldLedger {
    // Mirrors ProtectionHoldLedger.FreezeMode and ExposureRegistry.FreezeMode (PR #4).
    // Values are ABI-compatible across all three definitions.
    enum FreezeMode { FULL_FREEZE, DEPOSIT_ONLY_FREEZE }

    function acquire(address vault, bytes32 rootIncidentId, bytes32 assetId, FreezeMode mode)
        external returns (bytes32 holdId);
    function release(bytes32 holdId) external returns (bool vaultFullyReleased);
    function activeHoldCount(address vault) external view returns (uint256);
    function requiredFreezeMode(address vault) external view returns (FreezeMode);
}

interface IAccessControl {
    function hasRole(bytes32 role, address account) external view returns (bool);
}

interface ICustomerOverrideModule {
    function registerHold(
        address coin,
        address vault,
        bytes32 rootIncidentId,
        bytes32 ledgerHoldId,
        uint8   score
    ) external;
    function isHoldActive(address coin, address vault) external view returns (bool);
    function isSuppressed(bytes32 rootIncidentId, address coin, address vault, uint8 score) external view returns (bool);
}

/**
 * StableGuardCREReceiver
 *
 * Receives ABI-encoded depeg reports from the StableGuard CRE workflow via
 * the KeystoneForwarder. Decodes and stores the latest composite signal state,
 * emitting events for offchain indexers, then drives the DepegEventRegistry
 * state machine and executes an exposure-gated vault pause.
 *
 * Per-coin call sequence in onReport() (each call independently try/caught):
 *   1. eventRegistry.processReport   — advance state machine
 *   2. eventRegistry.initiateProtection — only when state → CONFIRMED_DEPEG
 *   3. holdLedger.acquire()          — claim hold; no vault freeze attempted if this fails
 *   4. vault.pause() or pauseDeposits() — only if acquire succeeded; hold released on freeze failure
 *   5. eventRegistry.destinationCallback(COMPLETE | FAILED | skipped) — COMPLETE on
 *      full success; FAILED only if hold release itself failed; skipped when hold
 *      released but vault unpause failed (destination stays PENDING for next-cycle retry)
 *
 * Constructor args:
 *   forwarder         Broadcast simulation : 0x15fC6ae953E024d975e77382eEeC56A9101f9F88
 *                     Production           : 0xF8344CFd5c43616a4366C34E3EEE75af79a74482
 *   exposureRegistry  ExposureRegistry that gates which vault/symbol pairs are tracked
 *   eventRegistry     DepegEventRegistry (must transferController to this address after deploy)
 *   vault             Target vault to pause on confirmed depeg
 *   localChainSelector CCIP chain selector for the local chain (used as destination ID)
 *   holdLedger        ProtectionHoldLedger (must transferCoordinator to this address after deploy;
 *                     governance on the ledger can call forceTransferCoordinator as an emergency
 *                     override if this receiver becomes compromised or unresponsive)
 *   maxReportAge      Maximum seconds a report's observedAt may lag block.timestamp.
 *                     Reports older than this are rejected (ReportTooOld).
 *                     Reports up to MAX_FUTURE_SKEW (30 s) ahead of block.timestamp are
 *                     accepted and treated as age 0; further ahead → ReportFromFuture.
 *                     Per-coin replay protection: each coin's observedAt must exceed
 *                     lastAcceptedObservedAt[coin]; stale coins emit CoinReportSkippedStale
 *                     and are skipped without failing the whole report.  Suggested: 3600.
 */
contract StableGuardCREReceiver {
    address                public immutable forwarder;
    IExposureRegistry      public immutable exposureRegistry;
    IDepegEventRegistry    public immutable eventRegistry;
    address                public immutable vault;
    uint64                 public immutable localChainSelector;
    IProtectionHoldLedger  public immutable holdLedger;
    uint256                public immutable maxReportAge;
    uint256                public constant  MAX_FUTURE_SKEW = 30; // seconds of tolerated DON clock lead

    uint8   public lastCompositeScore;
    uint8   public lastMarketStress;
    uint256 public lastObservedAt;
    mapping(address => uint256) public lastAcceptedObservedAt;
    uint256 public reportCount;

    address public admin;
    address public expectedWorkflowOwner;   // zero = skip check
    bytes32 public expectedWorkflowId;      // zero = skip check
    address public overrideModule;          // CustomerOverrideModule; zero = feature disabled
    address public morphoAdapter;           // MorphoSentinelAdapter; zero = standard vault path

    // Per-(coin,vault) hold tracking — vault axis future-proofs multi-coin receivers
    mapping(address => mapping(address => bytes32)) private _coinHoldId; // coin => vault => holdId
    mapping(address => bytes32) private _lastEventId;  // coin => last non-zero eventId seen

    struct CoinSignal {
        address coin;
        uint256 price;
        uint256 deviationBps;
        uint8   signalLevel;
    }

    CoinSignal[] public lastCoins;

    event DepegReport(
        uint256 indexed reportIndex,
        uint8   compositeScore,
        uint8   marketStress,
        uint256 observedAt
    );

    event CoinAlert(
        uint256 indexed reportIndex,
        address indexed coin,
        uint256 deviationBps,
        uint8   signalLevel
    );

    event CoinReportSkippedStale(address indexed coin, uint256 observedAt, uint256 lastAccepted);

    // TODO (ops): index and alert on this event before production deployment.
    // A forgotten ExposureRegistry.registerExposure() call will silently skip
    // the pause for that coin — this event is the only on-chain signal of that gap.
    event VaultExposureMissing(address indexed vault, bytes32 indexed symbol);

    event RegistryUpdateFailed(address indexed coin, bytes reason);
    event VaultPauseFailed(address indexed vault, bytes32 indexed symbol, bytes reason);
    event VaultUnpauseFailed(address indexed vault, bytes32 indexed symbol, bytes reason);
    event RegistryCallbackFailed(bytes32 indexed eventId, address indexed coin, bytes reason);
    event RecoveryResumeFailed(address indexed coin, bytes reason);
    event AdminChanged(address indexed previousAdmin, address indexed newAdmin);
    event WorkflowOwnerSet(address indexed previousOwner, address indexed newOwner);
    event WorkflowIdSet(bytes32 indexed previousId, bytes32 indexed newId);
    event OverrideModuleSet(address indexed previousModule, address indexed newModule);
    event MorphoAdapterSet(address indexed previousAdapter, address indexed newAdapter);
    event EarlyUnlockExecuted(address indexed coin, address indexed vault);
    event ProtectionSuppressed(address indexed coin, address indexed vault, bytes32 indexed rootIncidentId);

    error UnauthorizedForwarder(address caller);
    error ReportTooOld(uint256 observedAt, uint256 blockTimestamp, uint256 maxAge);
    error ReportFromFuture(uint256 observedAt, uint256 blockTime);
    error DuplicateCoin(address coin);
    error UnauthorizedAdmin(address caller);
    error UnauthorizedWorkflow(address workflowOwner, bytes32 workflowId);
    error InvalidMetadata(uint256 length);
    error ZeroAddress();
    error Unauthorized();
    error UnauthorizedOverrideModule(address caller);
    error VaultMismatch(address given, address expected);
    error ActiveHoldsExist(address vault);

    constructor(
        address _forwarder,
        address _exposureRegistry,
        address _eventRegistry,
        address _vault,
        uint64  _localChainSelector,
        address _holdLedger,
        uint256 _maxReportAge
    ) {
        forwarder           = _forwarder;
        exposureRegistry    = IExposureRegistry(_exposureRegistry);
        eventRegistry       = IDepegEventRegistry(_eventRegistry);
        vault               = _vault;
        localChainSelector  = _localChainSelector;
        holdLedger          = IProtectionHoldLedger(_holdLedger);
        maxReportAge        = _maxReportAge;
        admin               = msg.sender;
    }

    function transferAdmin(address newAdmin) external {
        if (msg.sender != admin) revert UnauthorizedAdmin(msg.sender);
        if (newAdmin == address(0)) revert ZeroAddress();
        emit AdminChanged(admin, newAdmin);
        admin = newAdmin;
    }

    function setExpectedWorkflowOwner(address newOwner) external {
        if (msg.sender != admin) revert UnauthorizedAdmin(msg.sender);
        emit WorkflowOwnerSet(expectedWorkflowOwner, newOwner);
        expectedWorkflowOwner = newOwner;
    }

    function setExpectedWorkflowId(bytes32 newId) external {
        if (msg.sender != admin) revert UnauthorizedAdmin(msg.sender);
        emit WorkflowIdSet(expectedWorkflowId, newId);
        expectedWorkflowId = newId;
    }

    bytes32 private constant GOVERNANCE_ROLE = keccak256("GOVERNANCE_ROLE");

    // Callable only by an address holding GOVERNANCE_ROLE on this receiver's vault
    // (the customer), not by the StableGuard admin.
    function setOverrideModule(address module) external {
        if (!IAccessControl(vault).hasRole(GOVERNANCE_ROLE, msg.sender)) revert Unauthorized();
        emit OverrideModuleSet(overrideModule, module);
        overrideModule = module;
    }

    // Auth: vault's current owner() — the Morpho vault owner, not the StableGuard admin.
    // Passing address(0) disables the Morpho path and restores standard IPausable behaviour.
    // M-01: reverts ActiveHoldsExist while any active hold remains on the vault.
    function setMorphoAdapter(address adapter) external {
        address vaultOwner_;
        try IVaultOwner(vault).owner() returns (address o) { vaultOwner_ = o; }
        catch { revert Unauthorized(); }
        if (msg.sender != vaultOwner_) revert Unauthorized();
        if (holdLedger.activeHoldCount(vault) > 0) revert ActiveHoldsExist(vault);
        emit MorphoAdapterSet(morphoAdapter, adapter);
        morphoAdapter = adapter;
    }

    /// Returns the vault's current owner() for the setup checklist UI.
    /// Returns address(0) when the vault does not implement owner().
    function vaultAuthority() external view returns (address) {
        try IVaultOwner(vault).owner() returns (address o) { return o; }
        catch { return address(0); }
    }

    // ── executeEarlyUnlock ────────────────────────────────────────────────────
    // Called by CustomerOverrideModule after it has already released the ledger
    // hold via releaseByOverride.  Clears local hold tracking, unfreezes the
    // vault (if fully released), and marks the destination slot COMPLETE.

    function executeEarlyUnlock(address coin, address vault_) external {
        if (msg.sender != overrideModule) revert UnauthorizedOverrideModule(msg.sender);
        if (vault_ != vault)             revert VaultMismatch(vault_, vault);

        _coinHoldId[coin][vault] = bytes32(0);

        bytes32 sym = bytes32(uint256(uint160(coin)));

        // Unfreeze vault if the ledger confirms no remaining holds
        if (holdLedger.activeHoldCount(vault) == 0) {
            if (morphoAdapter != address(0)) {
                try IMorphoSentinelAdapter(morphoAdapter).onRecovery(coin) { }
                catch (bytes memory reason) {
                    emit VaultUnpauseFailed(vault, sym, reason);
                }
            } else {
                if (IPausable(vault).paused()) {
                    try IPausable(vault).unpause() { }
                    catch (bytes memory reason) {
                        emit VaultUnpauseFailed(vault, sym, reason);
                    }
                }
                if (IPausable(vault).depositsFrozen()) {
                    try IPausable(vault).unpauseDeposits() { }
                    catch (bytes memory reason) {
                        emit VaultUnpauseFailed(vault, sym, reason);
                    }
                }
            }
        }

        // Transition HOLD_PAUSED → COMPLETE in the event registry
        bytes32 evId = _lastEventId[coin];
        if (evId != bytes32(0)) {
            IDepegEventRegistry.DestState ds = eventRegistry.getDestinationState(evId, 0);
            if (ds == IDepegEventRegistry.DestState.HOLD_PAUSED) {
                try eventRegistry.destinationCallback(evId, 0, IDepegEventRegistry.DestState.COMPLETE) { }
                catch (bytes memory reason) {
                    emit RegistryCallbackFailed(evId, coin, reason);
                }
            }
        }
        emit EarlyUnlockExecuted(coin, vault);
    }

    /// @notice Receives and processes a depeg report from the StableGuard CRE workflow.
    /// @dev    Per-coin stale-skip: each coin's observedAt must exceed
    ///         lastAcceptedObservedAt[coin].  Stale coins emit CoinReportSkippedStale and
    ///         are skipped without failing the whole report.  Off-chain monitors MUST watch
    ///         for CoinReportSkippedStale — a coin stuck below the last accepted timestamp
    ///         will never trigger protection until the timestamp advances past it.  (M-05)
    function onReport(bytes calldata metadata, bytes calldata report) external {
        if (msg.sender != forwarder) revert UnauthorizedForwarder(msg.sender);

        // Workflow identity guard — Chainlink ReceiverTemplate pattern.
        // Checks are skipped while the corresponding expected value is zero,
        // so existing deployments keep working until the admin sets them.
        {
            address _expOwner = expectedWorkflowOwner;
            bytes32 _expId    = expectedWorkflowId;
            if (_expOwner != address(0) || _expId != bytes32(0)) {
                if (metadata.length < 62) revert InvalidMetadata(metadata.length);
                bytes memory md = metadata;
                bytes32 wfId;
                address wfOwner;
                assembly {
                    wfId    := mload(add(md, 32))
                    wfOwner := shr(96, mload(add(md, 74)))
                }
                if (_expOwner != address(0) && wfOwner != _expOwner)
                    revert UnauthorizedWorkflow(wfOwner, wfId);
                if (_expId != bytes32(0) && wfId != _expId)
                    revert UnauthorizedWorkflow(wfOwner, wfId);
            }
        }

        (
            address[] memory coins,
            uint256[] memory prices,
            uint256[] memory deviationsBps,
            uint8[]   memory signalLevels,
            bytes[]   memory fullReports,   // decoded but not stored (gas efficiency)
            uint8  compositeScore,
            uint8  marketStress,
            uint256 observedAt
        ) = abi.decode(
            report,
            (address[], uint256[], uint256[], uint8[], bytes[], uint8, uint8, uint256)
        );

        // suppress unused-var warning for fullReports
        fullReports;

        // ── Report validation guards ───────────────────────────────────────────
        // Freshness: accept up to MAX_FUTURE_SKEW seconds ahead (DON clock lead);
        // further ahead → ReportFromFuture; older than maxReportAge → ReportTooOld.
        if (observedAt > block.timestamp + MAX_FUTURE_SKEW)
            revert ReportFromFuture(observedAt, block.timestamp);
        uint256 reportAge = observedAt <= block.timestamp ? block.timestamp - observedAt : 0;
        if (reportAge > maxReportAge)
            revert ReportTooOld(observedAt, block.timestamp, maxReportAge);
        // Duplicate-asset: reject reports listing the same coin address twice,
        // which would process one signal as two independent depeg events.
        for (uint256 i = 0; i < coins.length; i++) {
            for (uint256 j = i + 1; j < coins.length; j++) {
                if (coins[i] == coins[j]) revert DuplicateCoin(coins[i]);
            }
        }

        uint256 idx = reportCount++;
        lastCompositeScore = compositeScore;
        lastMarketStress   = marketStress;
        lastObservedAt     = observedAt;

        delete lastCoins;
        for (uint256 i = 0; i < coins.length; i++) {
            lastCoins.push(CoinSignal({
                coin:         coins[i],
                price:        prices[i],
                deviationBps: deviationsBps[i],
                signalLevel:  signalLevels[i]
            }));
            if (signalLevels[i] >= 1) {
                emit CoinAlert(idx, coins[i], deviationsBps[i], signalLevels[i]);
            }
        }

        emit DepegReport(idx, compositeScore, marketStress, observedAt);

        bool isMorpho = morphoAdapter != address(0);
        for (uint256 i = 0; i < coins.length; i++) {
            address coin  = coins[i];
            uint8   level = signalLevels[i];

            if (observedAt <= lastAcceptedObservedAt[coin]) {
                emit CoinReportSkippedStale(coin, observedAt, lastAcceptedObservedAt[coin]);
                continue;
            }
            lastAcceptedObservedAt[coin] = observedAt;

            // Call 1: advance state machine; skip this coin on any registry failure
            bytes32 eventId;
            IDepegEventRegistry.State newState;
            try eventRegistry.processReport(coin, level, bytes32(0))
                returns (bytes32 _eventId, IDepegEventRegistry.State _newState)
            {
                eventId  = _eventId;
                newState = _newState;
            } catch (bytes memory reason) {
                emit RegistryUpdateFailed(coin, reason);
                continue;
            }

            // Track the last non-zero eventId per coin for resumeProtectionTracking lineage
            if (eventId != bytes32(0)) _lastEventId[coin] = eventId;

            bytes32 sym = bytes32(uint256(uint160(coin)));

            // ── Auto-recovery: vault unpause ──────────────────────────────────────
            // Fires when processReport returns RECOVERY_PENDING or PARTIALLY_RECOVERED.
            // PARTIALLY_RECOVERED occurs when an override hold has advanced the event
            // past pendingTTL but this vault's destination slot is still HOLD_PAUSED.
            bool isRecovering = newState == IDepegEventRegistry.State.RECOVERY_PENDING
                || newState == IDepegEventRegistry.State.PARTIALLY_RECOVERED;
            if (isRecovering) {
                // Override hold gate: if the module has an active hold for (coin, vault),
                // block recovery by marking the slot HOLD_PAUSED, then wait.
                address om = overrideModule;
                if (om != address(0) && ICustomerOverrideModule(om).isHoldActive(coin, vault)) {
                    IDepegEventRegistry.DestState curDs = eventRegistry.getDestinationState(eventId, 0);
                    if (curDs == IDepegEventRegistry.DestState.PENDING) {
                        try eventRegistry.markHoldPaused(eventId, 0) { } catch { }
                    }
                    // HOLD_PAUSED: hold still active — nothing to do this cycle
                    try eventRegistry.finalizeRecovery(eventId) { } catch { }
                    continue;
                }

                // No active override hold — normal recovery flow.
                // Works for both PENDING and HOLD_PAUSED dest states:
                // HOLD_PAUSED → COMPLETE is a valid destinationCallback transition.
                bool vaultFrozen = isMorpho
                    ? (_coinHoldId[coin][vault] != bytes32(0) || holdLedger.activeHoldCount(vault) > 0)
                    : (IPausable(vault).paused() || IPausable(vault).depositsFrozen());
                if (vaultFrozen && (_coinHoldId[coin][vault] != bytes32(0) || holdLedger.activeHoldCount(vault) == 0)) {
                    bytes32 hId = _coinHoldId[coin][vault];
                    bool holdReleased = false;
                    bool vaultFullyReleased = false;
                    if (hId != bytes32(0)) {
                        try holdLedger.release(hId) returns (bool _vfr) {
                            _coinHoldId[coin][vault] = bytes32(0);
                            holdReleased = true;
                            vaultFullyReleased = _vfr;
                        } catch { }
                    } else if (holdLedger.activeHoldCount(vault) == 0) {
                        // Retry path: hold released in a prior cycle but unpause failed.
                        // No holds remain — treat as fully released and attempt unpause.
                        //
                        // Safety assumption: PAUSE_COORDINATOR_ROLE is held exclusively by this
                        // receiver. If a second coordinator independently paused the vault between
                        // the hold release and this retry, this unpause would silently clear that
                        // independent pause. Granting PAUSE_COORDINATOR_ROLE to additional addresses
                        // would reintroduce this risk; keep the role single-holder.
                        holdReleased = true;
                        vaultFullyReleased = true;
                    }

                    if (vaultFullyReleased) {
                        if (isMorpho) {
                            try IMorphoSentinelAdapter(morphoAdapter).onRecovery(coin) { }
                            catch (bytes memory reason) {
                                emit VaultUnpauseFailed(vault, sym, reason);
                            }
                        } else {
                            // Unfreeze based on actual vault state, not the configured freeze mode.
                            // Handles mid-incident mode changes: vault.paused() / depositsFrozen()
                            // reflect what was applied, not what mode is currently configured.
                            if (IPausable(vault).paused()) {
                                try IPausable(vault).unpause() { }
                                catch (bytes memory reason) {
                                    emit VaultUnpauseFailed(vault, sym, reason);
                                }
                            }
                            if (IPausable(vault).depositsFrozen()) {
                                try IPausable(vault).unpauseDeposits() { }
                                catch (bytes memory reason) {
                                    emit VaultUnpauseFailed(vault, sym, reason);
                                }
                            }
                        }
                    } else if (!isMorpho && holdLedger.activeHoldCount(vault) > 0) {
                        // Partial release / downgrade: remaining holds only require
                        // DEPOSIT_ONLY_FREEZE but vault is currently fully paused.
                        // Step down: remove the full pause then apply the lighter deposit freeze.
                        IProtectionHoldLedger.FreezeMode aggMode = holdLedger.requiredFreezeMode(vault);
                        if (aggMode == IProtectionHoldLedger.FreezeMode.DEPOSIT_ONLY_FREEZE
                            && IPausable(vault).paused())
                        {
                            try IPausable(vault).unpause() { }
                            catch (bytes memory reason) {
                                emit VaultUnpauseFailed(vault, sym, reason);
                            }
                            try IPausable(vault).pauseDeposits() { }
                            catch (bytes memory reason) {
                                emit VaultPauseFailed(vault, sym, reason);
                            }
                        }
                    }

                    // Partial release: downgrade is best-effort; callback depends only on holdReleased.
                    // Full release: re-check actual vault state — both unfreeze ops are fire-and-forget,
                    // so re-reading confirms whether they succeeded.
                    bool unpaused = !vaultFullyReleased;
                    if (vaultFullyReleased) {
                        unpaused = isMorpho
                            ? true
                            : (!IPausable(vault).paused() && !IPausable(vault).depositsFrozen());
                    }

                    if (!holdReleased) {
                        // Hold release itself failed — genuine failure, cannot self-recover.
                        try eventRegistry.destinationCallback(eventId, 0, IDepegEventRegistry.DestState.FAILED) { }
                        catch (bytes memory reason) {
                            emit RegistryCallbackFailed(eventId, coin, reason);
                        }
                    } else if (unpaused) {
                        // Hold released and vault fully unpaused — complete success.
                        // Valid for both PENDING → COMPLETE and HOLD_PAUSED → COMPLETE.
                        try eventRegistry.destinationCallback(eventId, 0, IDepegEventRegistry.DestState.COMPLETE) { }
                        catch (bytes memory reason) {
                            emit RegistryCallbackFailed(eventId, coin, reason);
                        }
                    }
                    // holdReleased && !unpaused: skip callback — destination stays PENDING/HOLD_PAUSED
                    // so the event stays in RECOVERY_PENDING/PARTIALLY_RECOVERED for the next cycle.
                } else if (!vaultFrozen && _coinHoldId[coin][vault] == bytes32(0)) {
                    if (eventRegistry.getDestinationState(eventId, 0) == IDepegEventRegistry.DestState.PENDING) {
                        try eventRegistry.destinationCallback(eventId, 0, IDepegEventRegistry.DestState.COMPLETE) { }
                        catch (bytes memory reason) {
                            emit RegistryCallbackFailed(eventId, coin, reason);
                        }
                    }
                }
                // Permissionless; silent if cooldown not yet elapsed
                try eventRegistry.finalizeRecovery(eventId) { } catch { }
                continue;
            }

            // ── Recovery continuation: re-open tracking on paused vault ───────────
            // Fires when the prior PROTECTED event expired before stableCount
            // reached stabilityWindow. The vault is still paused and needs
            // a fresh PROTECTED event to re-arm auto-recovery.
            if (eventId == bytes32(0) && _coinHoldId[coin][vault] != bytes32(0) && (isMorpho || IPausable(vault).paused() || IPausable(vault).depositsFrozen())) {
                IDepegEventRegistry.DestinationInput[] memory resumeDests =
                    new IDepegEventRegistry.DestinationInput[](1);
                resumeDests[0] = IDepegEventRegistry.DestinationInput({
                    chainSelector: localChainSelector,
                    vault:         vault
                });
                try eventRegistry.resumeProtectionTracking(
                    coin, bytes32(0), resumeDests,
                    _lastEventId[coin], _coinHoldId[coin][vault]
                ) { }
                catch (bytes memory reason) {
                    emit RecoveryResumeFailed(coin, reason);
                }
                continue;
            }

            if (newState != IDepegEventRegistry.State.CONFIRMED_DEPEG) continue;

            // Exposure gate: only protect vaults that demonstrably hold the asset
            if (!exposureRegistry.isExposed(vault, sym)) {
                emit VaultExposureMissing(vault, sym);
                continue;
            }

            // H-04: suppression gate — skip protection if earlyUnlock suppressed this vault
            // at or above the current severity (per-incident or vault-level suppression).
            {
                address om = overrideModule;
                if (om != address(0)) {
                    bytes32 rootId = eventRegistry.getEventRootIncidentId(eventId);
                    if (ICustomerOverrideModule(om).isSuppressed(rootId, coin, vault, level)) {
                        emit ProtectionSuppressed(coin, vault, rootId);
                        continue;
                    }
                }
            }

            // Call 2: CONFIRMED_DEPEG → PROTECTION_PENDING; silent catch (may already
            // be in-flight if a previous cycle fired before this callback arrived)
            IDepegEventRegistry.DestinationInput[] memory dests =
                new IDepegEventRegistry.DestinationInput[](1);
            dests[0] = IDepegEventRegistry.DestinationInput({
                chainSelector: localChainSelector,
                vault:         vault
            });
            try eventRegistry.initiateProtection(eventId, dests) {
                // fall through to pause
            } catch {
                continue;
            }

            // Call 3: acquire hold first — if this fails, no vault freeze is attempted.
            // Eliminates the orphaned-pause state that arises when acquire() throws after
            // pause() has already executed: vault frozen, no hold on record, next report
            // calls pause() again on an already-paused vault.
            IExposureRegistry.FreezeMode freezeMode = isMorpho
                ? IExposureRegistry.FreezeMode.DEPOSIT_ONLY_FREEZE
                : exposureRegistry.vaultFreezeMode(vault);
            bool holdAcquired = false;
            bytes32 acquiredHoldId;
            try holdLedger.acquire(vault, bytes32(eventId), sym, IProtectionHoldLedger.FreezeMode(uint8(freezeMode)))
                returns (bytes32 hId)
            {
                _coinHoldId[coin][vault] = hId;
                acquiredHoldId           = hId;
                holdAcquired             = true;
            } catch { }

            // Call 4: freeze vault — only if hold was acquired.
            // alreadyFrozen short-circuit uses > 1 (not > 0) because our hold was just
            // added, so the pre-existing count is activeHoldCount - 1.
            // On freeze failure, release the hold to prevent a dangling hold with no
            // corresponding freeze.
            bool pauseResult = false;
            if (holdAcquired) {
                if (isMorpho) {
                    // Morpho path: zero caps and deallocate via the sentinel adapter.
                    // marketsCapped == 0 means nothing was protected; treat as pause failure.
                    try IMorphoSentinelAdapter(morphoAdapter).onDepeg(coin, level)
                        returns (uint256 marketsCapped)
                    {
                        pauseResult = marketsCapped > 0;
                    } catch (bytes memory reason) {
                        emit VaultPauseFailed(vault, sym, reason);
                    }
                } else {
                    bool alreadyFrozen = freezeMode == IExposureRegistry.FreezeMode.FULL_FREEZE
                        ? IPausable(vault).paused()
                        : IPausable(vault).depositsFrozen();

                    if (holdLedger.activeHoldCount(vault) > 1 && alreadyFrozen) {
                        pauseResult = true;
                    } else if (freezeMode == IExposureRegistry.FreezeMode.FULL_FREEZE) {
                        try IPausable(vault).pause() {
                            pauseResult = true;
                        } catch (bytes memory reason) {
                            emit VaultPauseFailed(vault, sym, reason);
                        }
                    } else {
                        try IPausable(vault).pauseDeposits() {
                            pauseResult = true;
                        } catch (bytes memory reason) {
                            emit VaultPauseFailed(vault, sym, reason);
                        }
                    }
                }

                if (!pauseResult) {
                    try holdLedger.release(acquiredHoldId) { } catch { }
                    _coinHoldId[coin][vault] = bytes32(0);
                    holdAcquired             = false;
                }
            }

            // Call 3.5: register override hold — no-op if module not set or vault has no authority.
            // Called after successful acquire so the module has a valid ledger holdId to store.
            if (holdAcquired && overrideModule != address(0)) {
                bytes32 rootId = eventRegistry.getEventRootIncidentId(eventId);
                uint8   score  = eventRegistry.getEventCompositeScore(eventId);
                try ICustomerOverrideModule(overrideModule).registerHold(
                    coin, vault, rootId, acquiredHoldId, score
                ) { } catch { }
            }

            // Call 5: close the destination slot with the honest result.
            // Due to the rollback above, holdAcquired is false whenever pauseResult
            // is false — so this is effectively equivalent to just `holdAcquired`,
            // but both terms are kept for defensive clarity.
            IDepegEventRegistry.DestState dcState = (holdAcquired && pauseResult)
                ? IDepegEventRegistry.DestState.COMPLETE
                : IDepegEventRegistry.DestState.FAILED;
            try eventRegistry.destinationCallback(eventId, 0, dcState) {
                // ack
            } catch (bytes memory reason) {
                emit RegistryCallbackFailed(eventId, coin, reason);
            }
        }
    }

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == 0x805f2132   // IReceiver: onReport(bytes,bytes)
            || interfaceId == 0x01ffc9a7;  // IERC165
    }

    function getLastCoins() external view returns (CoinSignal[] memory) {
        return lastCoins;
    }
}
