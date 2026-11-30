# Weekend Risk Detect-to-Protect Demo Plan
*Created: 2026-11-30 · Deadline: 6 December · Arbitrum Sepolia testnet*

---

## Summary

This plan describes a testnet demo in which RWA Watch's `/api/check?asset=NVDA` verdict
drives StableGuard to freeze a vault that has exposure to NVDA-linked positions, and
automatically recovers when the verdict returns to `OK`.

**Recommendation: Option A — a small Node relay** that calls the existing
`MockKeystoneForwarder` and targets a fresh, isolated demo receiver stack. No new
Solidity, no existing deployments disturbed, no CRE billing, achievable in 4–5 days.

---

## Option Evaluation

### A — Relay Node → MockKeystoneForwarder → existing receiver infrastructure

The `MockKeystoneForwarder` at `0xd41263567ddfead91504199b8c6c87371e83ca5d` is
permissionless: any EOA can call `report(receiver, rawReport, "0x", [])` and it forwards
to `receiver.onReport()` without DON signature verification. The existing demo receiver
(`0x22a8588Bbe66...`) was already deployed against this forwarder.

**Can the relay submit through the existing receiver?** Yes, with no role changes.
The forwarder requires no caller whitelist. The receiver's `setExpectedWorkflowOwner`
and `setExpectedWorkflowId` guards are unset (zero) in the current deployment, so they
are skipped. Any wallet with Arb Sepolia ETH can submit a report.

**What roles/addresses would it need?** The relay wallet needs only ETH for gas. No
contract roles. The deployer wallet is needed for setup transactions (ExposureRegistry
admin, vault governance) but not for ongoing relay operation.

**Would it disturb the existing USDC demo event?** Not if we deploy a fresh
`DepegEventRegistry`, `ProtectionHoldLedger`, and `StableGuardVault` for NVDA — which
is the recommended approach (see §4). The two stacks are completely independent. Reusing
the shared `ExposureRegistry` is safe because we only *add* a new vault entry; we do not
touch existing entries.

**Verdict: recommended. All infrastructure exists. Effort is a relay script + 4 deploy
transactions + wiring.**

---

### B — CRE workflow with HTTP fetch of /api/check

`cre workflow simulate` runs once and exits; it does not schedule recurring calls. A
repeating CRE workflow that fetches an external HTTP URL requires paid CRE DON
deployment, Chainlink subscription funding, and DON-signed metadata that the
*production* KeystoneForwarder (`0x76c9cf...`) would verify. The demo receiver is wired
to the MockKeystoneForwarder which skips verification, so this buys nothing on testnet.

**Verdict: not practical for a repeating testnet demo. Skip.**

---

### C — New minimal contract

Nothing in the receiver's interface prevents registering NVDA as a coin alongside USDC.
No new Solidity is needed. 

**Verdict: not needed.**

---

## Recommended Implementation

### 1. What happens on-chain at each step

#### Tokens and identifiers

A single canonical testnet address acts as the NVDA coin identifier
across all contracts:

```
NVDA_COIN = 0x000000000000000000000000000000004e564441
            (last 4 bytes = ASCII "NVDA"; 20-byte Ethereum address)
```

This address is never deployed — it is purely a bytes32 key.  
The corresponding `bytes32` symbol used in `ExposureRegistry` is:

```
NVDA_SYM = bytes32(uint256(uint160(NVDA_COIN)))
         = 0x000000000000000000000000000000000000000000000000000000004e564441
```

#### Report encoding

The relay ABI-encodes a report identical to `demo-send-report.js`:

```
(address[], uint256[], uint256[], uint8[], bytes[], uint8, uint8, uint256)
 coins      prices    deviationBps signalLvl fullRpts composite stress observedAt
```

Verdict → signal level mapping:

| RWA Watch verdict | `signalLevel` | `compositeScore` | `deviationBps` |
|-------------------|---------------|------------------|----------------|
| `DO_NOT_TRUST`    | 3 (CRITICAL)  | 3                | 600            |
| `CAUTION`         | 1 (WATCH)     | 1                | 100            |
| `OK`              | 0 (STABLE)    | 0                | 0              |
| `UNKNOWN`         | —             | (skip; do not send) | —           |

#### Step-by-step on-chain flow

**Trigger phase** — relay sends 2 × `DO_NOT_TRUST` reports, each ~2 s apart:

```
Relay wallet
  → MockKeystoneForwarder.report(nvdaReceiver, rawReport, "0x", [])
      → nvdaReceiver.onReport("0x", rawReport)
          decode: coins=[NVDA_COIN], signalLevel=[3]

Report 1:
  NVDADemoEventRegistry.processReport(NVDA_COIN, score=3, evidenceRoot)
    → state: WATCH  (score=3 ≥ watchThreshold=1; first report opens event)
  → emit EventCreated(eventId, NVDA_COIN, WATCH)

Report 2 (≥1 s later, observedAt strictly greater):
  NVDADemoEventRegistry.processReport(NVDA_COIN, score=3, evidenceRoot)
    → state: CONFIRMED_DEPEG  (score=3 ≥ confirmedThreshold=2)
  → emit EventAdvanced(eventId, CONFIRMED_DEPEG)
  receiver calls:
    NVDADemoEventRegistry.initiateProtection(eventId, [{dest: receiver, destData: "0x"}])
      → state: PROTECTION_PENDING
    NVDADemoHoldLedger.acquire(nvdaVault, eventId, NVDA_SYM, DEPOSIT_ONLY_FREEZE)
      → holdId (bytes32)
      → emit HoldAcquired(holdId, nvdaVault, DEPOSIT_ONLY_FREEZE)
    StableGuardVault(nvdaVault).pauseDeposits()
      → emit DepositsFrozen()
    NVDADemoEventRegistry.destinationCallback(eventId, 0, COMPLETE)
      → state: PROTECTED
      → emit DestinationUpdated(eventId, 0, COMPLETE)
      → emit EventAdvanced(eventId, PROTECTED)
```

Vault is now frozen for deposits. Withdrawals remain open.

**Recovery phase** — relay sends 3 × `OK` reports:

```
Reports 3, 4, 5 (score=0 each, ≥1 s apart):
  Reports 3–4:
    processReport(NVDA_COIN, 0, ...) → still PROTECTED (0 < watchThreshold=1,
      but stabilityWindow=3 requires 3 consecutive stable reports)

  Report 5 (3rd consecutive stable):
    processReport(NVDA_COIN, 0, ...) → auto-transition PROTECTED → RECOVERY_PENDING
      → emit EventAdvanced(eventId, RECOVERY_PENDING)
    receiver calls:
      NVDADemoEventRegistry.initiateRecovery(eventId, [{dest: receiver, destData:"0x"}])
      NVDADemoHoldLedger.release(holdId)  → returns vaultFullyReleased=true
      StableGuardVault(nvdaVault).unpauseDeposits()
        → emit DepositsUnfrozen()
      NVDADemoEventRegistry.destinationCallback(eventId, 0, COMPLETE)
      NVDADemoEventRegistry.finalizeRecovery(eventId)
        → recoveryCooldown=60 s check; if elapsed → state: NORMAL
```

Vault deposits reopen. If the 60 s cooldown has not yet elapsed when the 5th report
arrives (reports sent quickly in forced mode), call `finalizeRecovery()` manually
~60 s later — it is permissionless and costs one gas bump.

---

### 2. What is and isn't paused — honest Morpho wording

**Freeze mode:** `DEPOSIT_ONLY_FREEZE` on the demo vault.

| Action | State during protection |
|--------|------------------------|
| New deposits into vault | **BLOCKED** (`deposit()` reverts) |
| Withdrawals from vault | **OPEN** — `withdraw()` and `redeem()` succeed |
| Existing lender positions | **Untouched** |
| New borrowing against NVDA collateral | **Effectively blocked** — the vault cannot accept new capital to deploy into the market, so the market's supply side cannot grow |
| Repaying existing loans | **Unaffected** |
| Adding collateral | **Unaffected** |
| Oracle reads by Morpho | **Unaffected** (we do not touch the oracle contract) |

**What we can honestly say in the hackathon entry:**

> "While RWA Watch signals that the NVDA Chainlink oracle cannot be trusted, StableGuard
> blocks new capital from entering the vault. No new funds are deployed against NVDA
> positions. Existing lenders can exit at any time. When the oracle recovers — confirmed
> by three consecutive clean RWA Watch polls — the vault reopens automatically, with no
> governance transaction required."

**What we must not claim:** that existing Morpho loan positions are frozen, that
liquidations are blocked, or that the oracle itself is paused. None of those are true.

---

### 3. Making the demo repeatable on camera

#### Forced-verdict mode

The relay script (`scripts/relay-rwa-watch.js`) reads an optional env var:

```
FORCE_VERDICT=DO_NOT_TRUST   # always sends score=3 regardless of live API
FORCE_VERDICT=OK             # always sends score=0
FORCE_VERDICT=                # (unset) uses live /api/check verdict
```

When `FORCE_VERDICT` is set, every console line and report payload is prefixed:
```
[FORCED:DO_NOT_TRUST]  sending CRITICAL report for NVDA
```

This makes it unmistakably clear to any reviewer that the scenario is synthetic.

#### Camera-ready run script: `scripts/demo-rwa-nvda.js`

A single script that orchestrates the full sequence in one terminal window:

```
Step 1: preflight — read and print current vault state + live API verdict
Step 2: send 2 × CRITICAL  (FORCE_VERDICT=DO_NOT_TRUST)
Step 3: print vault.paused() == deposits frozen
Step 4: send 3 × STABLE     (FORCE_VERDICT=OK)
Step 5: wait 65 s, then call finalizeRecovery() if needed
Step 6: print vault.paused() == deposits open
```

Each step prints to console with timestamps so the Arbiscan link is easy to find.

#### Live-data mode

When `FORCE_VERDICT` is unset, the relay polls `/api/check?asset=NVDA` every 15 minutes
and sends a report only if the verdict has changed or is `DO_NOT_TRUST`/`CAUTION`
(to avoid flooding the registry with identical stable reports that consume gas for no
state change, with one exception: stable reports must still fire when counting down the
stabilityWindow=3 recovery sequence).

The live relay also skips sending on `UNKNOWN` verdict (stale data) to avoid false
protection.

---

### 4. Every deploy step — numbered, run yourself

Pre-requisite: deployer key `0x770825801589815E4B558844199feb878B3d1561` funded with
Arb Sepolia ETH. All scripts follow the naming pattern of the redeploy-morpho kit.

#### Step 1 — Write `scripts/deploy-nvda-demo.js`

A single script deploying and wiring the isolated NVDA demo stack:

```
Deploys (in order):
  1. NVDADemoEventRegistry
       watchThreshold=1, confirmedThreshold=2, stabilityWindow=3
       eventTTL=86400 (1 day), pendingTTL=300 (5 min), recoveryCooldown=60 (1 min)
  2. NVDADemoHoldLedger
       governance=deployer, coordinator=deployer (transferred in wiring)
  3. NVDADemoVault  (StableGuardVault)
       asset=ARB_SEPOLIA_USDC (0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d)
       name="StableGuard NVDA Demo Vault", symbol="sgNVDA"
       governance=deployer
  4. NVDADemoReceiver  (StableGuardCREReceiver)
       forwarder=MockKeystoneForwarder (0xd41263567ddfead91504199b8c6c87371e83ca5d)
       exposureRegistry=0xc961c43a86b101017900045e6Fc3a73F649C295C (existing)
       eventRegistry=NVDADemoEventRegistry
       vault=NVDADemoVault
       chainSelector=3478487238524512106
       holdLedger=NVDADemoHoldLedger
       maxReportAge=3600

Wiring (in order):
  5. NVDADemoEventRegistry.setHoldLedger(NVDADemoHoldLedger)
  6. NVDADemoEventRegistry.transferController(NVDADemoReceiver)
       → grants REPORTER_ROLE + ACTION_ROLE + PAUSE_COORDINATOR_ROLE to receiver
       → revokes those roles from deployer
  7. NVDADemoHoldLedger.transferCoordinator(NVDADemoReceiver)
  8. NVDADemoVault.grantRole(PAUSE_COORDINATOR_ROLE, NVDADemoReceiver)
  9. ExposureRegistry.registerExposure(NVDADemoVault, NVDA_SYM)
       admin=deployer; NVDA_SYM = zeroPadValue(NVDA_COIN, 32)
 10. ExposureRegistry.setFreezeMode(NVDADemoVault, DEPOSIT_ONLY_FREEZE)

Outputs: deployments/arbitrum-sepolia-nvda-demo.json
```

Command:
```powershell
npx hardhat run scripts/deploy-nvda-demo.js --network arbitrumSepolia
```

#### Step 2 — Write `scripts/verify-nvda-demo.js`

Preflight that reads `arbitrum-sepolia-nvda-demo.json` and checks on-chain:
- NVDADemoEventRegistry roles correct (deployer has none, receiver has all three)
- NVDADemoHoldLedger coordinator == NVDADemoReceiver
- NVDADemoVault PAUSE_COORDINATOR_ROLE == NVDADemoReceiver (and not deployer)
- ExposureRegistry.isExposed(nvdaVault, NVDA_SYM) == true
- ExposureRegistry.vaultFreezeMode(nvdaVault) == DEPOSIT_ONLY_FREEZE (1)
- Receiver.vault() == NVDADemoVault
- NVDADemoVault.paused() == false (deposits open)
- Prints Arbiscan links for all five contracts

Command:
```powershell
npx hardhat run scripts/verify-nvda-demo.js --network arbitrumSepolia
```

#### Step 3 — Write `scripts/relay-rwa-watch.js`

Node.js relay (no Hardhat; runs standalone). Reads
`deployments/arbitrum-sepolia-nvda-demo.json` for receiver address.

```
Env vars:
  CRE_ETH_PRIVATE_KEY    relay wallet private key (testnet-only key, not deployer)
  ARB_SEPOLIA_RPC        RPC URL
  FORCE_VERDICT          optional: DO_NOT_TRUST | OK
  POLL_INTERVAL_MS       optional: default 900000 (15 min)
  RWA_WATCH_URL          optional: default https://rwa-watch.netlify.app/api/check?asset=NVDA

Logic per tick:
  1. fetch(RWA_WATCH_URL)
  2. if FORCE_VERDICT set: override verdict
  3. map verdict → signalLevel (see §1 table); skip if UNKNOWN
  4. ABI-encode rawReport with NVDA_COIN, signalLevel, observedAt=now
  5. MockKeystoneForwarder.report(nvdaReceiver, rawReport, "0x", [])
  6. log tx hash + verdict + vault pause state
```

Can run on Railway with `node scripts/relay-rwa-watch.js` and a setInterval loop,
or locally for demos.

#### Step 4 — Write `scripts/demo-rwa-nvda.js`

Camera-ready orchestrator. Uses `FORCE_VERDICT` internally, calls relay functions
directly (no separate process). Sequence: preflight → 2×CRITICAL → print pause →
3×STABLE → wait 65 s → finalizeRecovery if needed → print unpaused.

#### Step 5 — Write `scripts/diagnose-nvda-demo.js`

Diagnostic read of all NVDA demo contract state: event state, hold state, vault
pause state, last accepted observedAt, exposures. Needed after any unexpected
on-chain outcome.

---

### 5. Tests to add; existing 360 must pass

#### New test file: `test/nvda-demo-integration.test.js`

Uses Hardhat's in-process network (no network flag needed). Deploys the same
five contracts from `deploy-nvda-demo.js` using contract factories, then:

```
describe("NVDADemo detect-to-protect flow")
  it deploys and wires the demo stack cleanly
  it registers NVDA exposure and freeze mode
  it receiver rejects reports from wrong forwarder address
  it 2x CRITICAL reports → vault deposits frozen, withdrawals open
  it 3x STABLE reports → RECOVERY_PENDING, vault unpauses after cooldown
  it UNKNOWN verdict (relay skips) → vault state unchanged
  it CAUTION verdict → WATCH state, vault not yet frozen
  it relay forced DO_NOT_TRUST then forced OK → full protect/recover cycle
  it finalizeRecovery is permissionless once cooldown elapsed
  it repeat cycle (second depeg after first fully recovered) works
```

#### New test file: `test/relay-verdict-mapping.test.js`

Pure JS, no blockchain. Tests the verdict→signalLevel function extracted from
`relay-rwa-watch.js`:
```
  "DO_NOT_TRUST" → 3
  "CAUTION"      → 1
  "OK"           → 0
  "UNKNOWN"      → null (skip)
  "NO_ORACLE"    → null (skip)
  unrecognised   → null (skip)
```

#### Existing tests

The existing 360 tests run against the main stack contracts. The NVDA demo deploys
fresh instances of the same contracts with different constructor args; the test suite
uses Hardhat's local network for all tests and does not read deployment JSON files.
Adding two new test files does not affect the existing suite.

Run before committing:
```powershell
npx hardhat test
```
All 360 (now 360 + ~10 + ~7 = ~377) must pass.

---

### 6. Risks, what could go wrong, and time estimates

| Risk | Impact | Mitigation |
|------|--------|------------|
| `observedAt` replay: relay sends two reports within the same second | 2nd report rejected (`CoinReportSkippedStale`) | Add 1.5 s `setTimeout` between reports; demo script already does this |
| RWA Watch API returns `UNKNOWN` (collector stale > 35 min) during live demo | No trigger sent; vault stays open | Use `FORCE_VERDICT=DO_NOT_TRUST` for the camera run |
| recoveryCooldown=60 s elapses before camera catches it | `finalizeRecovery()` already called, event NORMAL | `demo-rwa-nvda.js` calls `finalizeRecovery()` explicitly with 65 s wait — idempotent if already finalized |
| Existing ExposureRegistry admin key unavailable | Cannot register NVDA exposure | Same deployer key `0x770825...` used throughout; confirm balance before starting |
| Arb Sepolia RPC rate-limit or downtime | Demo fails mid-run | Use Alchemy/Infura as fallback RPC; test 1 h before recording |
| Existing USDC event in non-terminal state on main receiver | Unrelated; demo uses fresh registry | The main event registry is unaffected; settle any stuck USDC events with `settleExpired()` if needed for cleanliness |
| MockKeystoneForwarder removed from Arb Sepolia | No path to submit reports | Unlikely; deploy a fresh one if needed (single-contract deploy, no roles) |

**Time estimates (working hours, not calendar days):**

| Step | Hours |
|------|-------|
| `deploy-nvda-demo.js` + local test run | 2 h |
| `verify-nvda-demo.js` | 1 h |
| `relay-rwa-watch.js` + `demo-rwa-nvda.js` | 3 h |
| `diagnose-nvda-demo.js` | 0.5 h |
| Test files (`nvda-demo-integration.test.js`, `relay-verdict-mapping.test.js`) | 3 h |
| Railway deploy + env setup | 1 h |
| End-to-end rehearsal (forced mode) | 1 h |
| End-to-end rehearsal (live mode, may need weekend gap) | 1 h |
| **Total** | **~12.5 h** |

With the 6 Dec deadline, this is achievable across 3–4 working sessions from today.

---

### 7. Existing USDC demo state and eventTTL

#### eventTTL on the deployed registry

The deploy script (`deploy-arbitrum-sepolia.js`, line 17) sets `EVENT_TTL = 604_800`
(7 days). The git commit message "eventTTL 7d in deploy scripts" confirms this was set
intentionally. However, the user notes the deployed registry may have a 24 h TTL — the
deploy record (`deployments/arbitrum-sepolia.json`) does not store parameter values, so
confirm by calling `DepegEventRegistry(0xFd7B8e800b7e550422661feDaCb43fE19F705DaF).eventTTL()`
on-chain before the demo.

**Either way, it does not matter for the NVDA demo.** The NVDA demo uses a fresh
`NVDADemoEventRegistry` with its own TTL (86400 s / 1 day). The main registry's TTL
only affects USDC events.

#### Existing USDC events

The main receiver was deployed 2026-11-07 — 23 days ago. The main registry's eventTTL
is at most 7 days, so any USDC event opened at deploy time has long since expired.
Terminal state: `EXPIRED`. These can be settled permissionlessly with
`eventRegistry.settleExpired(eventId)` if desired, but they do not block new events on
any coin.

The main `ProtectionHoldLedger` at `0xbE3C97...` will show zero active holds for the
StableGuardVault. Confirm with `holdLedger.activeHoldCount(0x85f5506f...)`.

**The NVDA demo does not interact with the USDC path at all.** The two paths share
only the `ExposureRegistry` (read-only from the receiver's perspective once
`registerExposure` is called), and that registry is append-only. No USDC entry is
modified.

#### eventTTL on the new NVDA demo registry

Set to `86400` (1 day). This means:

- If a depeg event is triggered and never resolved (e.g., relay crashes), the event
  naturally expires after 24 h. `settleExpired(eventId)` can be called to push it to
  `EXPIRED` state, which re-enables new events on that coin.
- For repeated camera runs: if the event from run 1 expires before run 2, `run 2` starts
  fresh automatically. If run 1 successfully completed (NORMAL), run 2 starts immediately.
- If run 1 is stuck mid-way (e.g., PROTECTION_PENDING without COMPLETE callback), wait for
  `pendingTTL=300 s` then call `settlePending(eventId)` to push to `FAILED`.
  Then `settleExpired` or `supersede` to clear, then run 2 is unblocked.

#### `forceReleaseHold` guard

`ProtectionHoldLedger.forceReleaseHold(holdId)` requires the linked event to be in a
terminal state before it fires. Since `NVDADemoEventRegistry` has eventTTL=1d, a
governance force-release during a demo that goes sideways requires either (a) waiting for
the event to expire naturally, or (b) advancing it to FAILED/EXPIRED first. Document this
as the escape hatch in `diagnose-nvda-demo.js` output.

---

## Variant Comparison: ERC-4626 (this plan) vs Morpho

The recommended implementation above deploys a `StableGuardVault` (ERC-4626) and uses
`DEPOSIT_ONLY_FREEZE`. A Morpho variant exists: `StableGuardCREReceiver` +
`MorphoSentinelAdapter` + `MockMorphoVaultV2` bound to the NVDA coin, so the protect
step is "Morpho vault caps zeroed" rather than "vault deposits paused".

### ERC-4626 variant (this plan)

| Attribute | Value |
|-----------|-------|
| Vault contract | `StableGuardVault` |
| Protect action | `vault.pauseDeposits()` |
| Recovery action | `vault.unpauseDeposits()` — called automatically in `onReport()` |
| Recovery story | **Fully automatic** — no governance step |
| Extra contracts | None beyond the base stack |
| Wiring steps | 10 (as listed in §4) |

### Morpho variant

#### Extra contracts (beyond the base stack)

Instead of `StableGuardVault`, the vault is `MockMorphoVaultV2`. Add `MorphoSentinelAdapter`
to the stack. The receiver is the same `StableGuardCREReceiver`, wired via `setMorphoAdapter()`
so `isMorpho = true`.

#### Extra wiring steps (~6 additional txs on top of the base 10)

1. `mockVault.setIsSentinel(adapter, true)` — grants sentinel role required for cap changes
2. `mockVault.setCap(marketId, initialAbsCap, initialRelCap)` — sets initial supply caps on NVDA market
3. `mockVault.setAllocation(marketId, amount)` — sets initial allocation so `deallocate()` has assets to withdraw
4. `adapter.setReceiver(nvdaReceiver)` — connects adapter to receiver
5. `adapter.registerMarkets(nvdaCoin, [marketId])` — registers the NVDA market(s) with the adapter
6. `receiver.setMorphoAdapter(adapter)` — activates the Morpho path in receiver

#### What zeroing caps does and doesn't stop (Morpho terms)

| Action | State during Morpho protection |
|--------|-------------------------------|
| New vault capital deployed to NVDA market | **BLOCKED** — `absoluteCap=0` prevents new supply allocations |
| Existing vault allocation in NVDA market | **Withdrawn** — `deallocate()` pulls idle assets back to vault at protect time |
| New deposits into the vault itself | **Allowed** — vault still accepts deposits; capital cannot flow onward to the capped market |
| Borrowers drawing against existing NVDA collateral | **Allowed** — `decreaseAbsoluteCap(0)` stops new supply; existing borrow capacity is unaffected |
| Lenders withdrawing existing NVDA market positions | **Allowed** — existing lender positions can exit; market liquidity is not locked |
| Repayments and collateral changes | **Unaffected** |
| Liquidations | **Unaffected** |

**Key distinction from ERC-4626 freeze:** vault deposits are still accepted in the Morpho
variant — capital just cannot flow onward to the capped market. The ERC-4626
`DEPOSIT_ONLY_FREEZE` is upstream (blocks capital entry at the vault); Morpho cap-zeroing
is downstream (blocks market deployment from the vault).

#### Recovery gap — critical

`MorphoSentinelAdapter.onRecovery()` (lines 223–226 of `MorphoSentinelAdapter.sol`) **only
emits `MorphoRecoverySignalled(coin)`** — it does not restore caps. Caps remain at zero
after the receiver's recovery path fires. To reopen the NVDA market, the vault curator
must call `mockVault.setCap(marketId, originalAbsCap, originalRelCap)` explicitly.

For the demo, `demo-rwa-nvda.js` would need a final step:

```
Step 7: mockVault.setCap(marketId, originalAbsCap, originalRelCap)
        // simulates curator governance tx; label clearly in console output
```

This breaks the "fully automatic recovery" narrative that the ERC-4626 variant delivers.

#### Extra hours

| Extra work | Hours |
|------------|-------|
| Configure adapter `registerMarkets` + mock vault market IDs | 0.5 h |
| Adjust deploy script for MockMorphoVaultV2 + 6 extra wiring txs | 0.5 h |
| Adjust demo script for curator cap-restore step + labelling | 0.5 h |
| Integration test coverage for Morpho path | 0.5 h |
| **Total extra** | **~2 h** |

#### Honest one-line hackathon entry wording (Morpho variant)

> "Zeroes Morpho vault supply caps and deallocates idle NVDA market assets automatically
> on sentinel trigger; cap restoration after oracle recovery is a curator governance step."

#### Testnet vs production relay

On testnet, the verdict travels: **relay script → `MockKeystoneForwarder` → receiver**.
The `MockKeystoneForwarder` is permissionless — no DON signature verification; any EOA can
submit a report. This is the same relay path for both ERC-4626 and Morpho variants.

In production, this would be a **CRE workflow**: a Chainlink DON fetches `/api/check`,
signs the result, and submits via the production `KeystoneForwarder` which enforces DON
signature verification. The receiver contract interfaces (`onReport`,
`StableGuardCREReceiver`) are identical between testnet and production — the trust model
changes, not the contract code.

### Recommendation

**Use the ERC-4626 variant (this plan) for the Dec 6 demo.**

The ERC-4626 path delivers fully automatic protect and recover — no governance step, no
manual cap restore, nothing the audience needs to mentally discount. That is the cleanest
narrative for a 3-minute camera run.

The Morpho variant is the right production path — Morpho is the dominant Arbitrum lending
market and zeroing caps is a real risk-management primitive — but the recovery gap breaks
the fully-automatic story and costs ~2 extra hours on a tight deadline. If a Morpho-specific
panel exists, the honest framing is: "our recovery signals the curator; cap restoration is
a governance decision." That is accurate and defensible. For the Dec 6 demo, the ERC-4626
vault closes the loop on camera without caveats.

---

## Contract addresses (reference)

**Existing (do not redeploy):**
- ExposureRegistry: `0xc961c43a86b101017900045e6Fc3a73F649C295C`
- MockKeystoneForwarder: `0xd41263567ddfead91504199b8c6c87371e83ca5d`
- Arb Sepolia USDC: `0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d`
- Chain selector: `3478487238524512106`

**New (deployed by `deploy-nvda-demo.js`):**
- NVDADemoEventRegistry: `—` (written to `arbitrum-sepolia-nvda-demo.json`)
- NVDADemoHoldLedger: `—`
- NVDADemoVault (`sgNVDA`): `—`
- NVDADemoReceiver: `—`

**NVDA coin identifier:** `0x000000000000000000000000000000004e564441`

---

## Files to create

```
scripts/deploy-nvda-demo.js
scripts/verify-nvda-demo.js
scripts/relay-rwa-watch.js
scripts/demo-rwa-nvda.js
scripts/diagnose-nvda-demo.js
test/nvda-demo-integration.test.js
test/relay-verdict-mapping.test.js
deployments/arbitrum-sepolia-nvda-demo.json  (written by deploy script)
```
