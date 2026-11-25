# Runbook — Morpho receiver v2 redeploy

**Branch:** `release/redeploy-bundle`  
**Fixes packaged:** `279fe9a` (inverted activeHoldCount) + `f3720cf` (clock-skew tolerance)  
**Goal:** Replace the deployed `MorphoCREReceiver` with a new instance compiled from the fixed code, so the stuck RECOVERY_PENDING event closes as NORMAL on the next stable report.

---

## Background

The on-chain Morpho demo event at `MorphoDepegEventRegistry` has been stuck in
`RECOVERY_PENDING` (state 5) for several days. Root cause: the old receiver's
`vaultFrozen` check used `activeHoldCount == 0` instead of `> 0`. When the hold
was released (count=0), `vaultFrozen=true` → the receiver entered the frozen branch
→ called `destinationCallback` on an already-COMPLETE destination → G12 fired
(pendingTTL elapsed) → event terminated as FAILED instead of NORMAL.

Fix `279fe9a` corrects the check. The new receiver will call `finalizeRecovery`
instead of re-entering `destinationCallback`, which terminates the event as NORMAL.

---

## Pre-requisites

| Requirement | Check |
|---|---|
| `release/redeploy-bundle` checked out, working tree clean | `git status` |
| Contracts compiled | `npx hardhat compile` |
| `stableguard-cre/.env` has `CRE_ETH_PRIVATE_KEY` | (do not open the file; check Arbiscan for deployer balance) |
| Deployer is `MockMorphoVaultV2.owner()` | Required for 03 and 05 |
| Deployer is `MorphoDepegEventRegistry` GOVERNANCE_ROLE | Required for 06 |
| Deployer is `MorphoHoldLedger.governance()` | Required for 07 |
| All three are the same address (`0x770825801589815E4B558844199feb878B3d1561`) | ✓ set at original deploy |

Run from project root (`C:\Users\charl\depegguard-skill`) in PowerShell.

---

## Step 0 — Pre-flight (read-only)

```powershell
node stableguard-cre/scripts/redeploy-morpho/01-preflight.mjs
```

**Success criteria:**
- All checks show `✓`.
- `activeHoldCount == 0` (required for step 03 to succeed).
- Event state == RECOVERY_PENDING (5).
- Abort if any check fails.

---

## Step 1 — Deploy new receiver

```powershell
node stableguard-cre/scripts/redeploy-morpho/02-deploy-receiver.mjs
```

**ONE transaction** (contract deploy).

**Success criteria:**
- Prints `✓ New MorphoCREReceiver deployed: 0x…`.
- File `deployments/arbitrum-sepolia-demo-v2.json` created with new address.

**On failure:** safe to re-run; each run deploys a fresh contract. The old receiver
is unaffected until steps 05–07 execute.

---

## Step 2 — Wire adapter into new receiver

```powershell
node stableguard-cre/scripts/redeploy-morpho/03-set-morpho-adapter.mjs
```

**ONE transaction** (`newReceiver.setMorphoAdapter(adapter)`).

Auth: deployer == `MockMorphoVaultV2.owner()`.  
Guard: `activeHoldCount(vault) == 0` (confirmed by step 0).

**Success criteria:** Prints `✓ setMorphoAdapter complete`.

---

## Step 3 — Copy workflow guards

```powershell
node stableguard-cre/scripts/redeploy-morpho/04-set-workflow-guards.mjs
```

**Zero transactions** if both guards are zero (expected for the demo receiver).

**Success criteria:** Prints `✓ 04-set-workflow-guards complete (no-op)` if demo,
or prints tx hashes if guards were non-zero.

---

## Step 4 — Point adapter at new receiver  ← switchover begins

```powershell
node stableguard-cre/scripts/redeploy-morpho/05-adapter-set-receiver.mjs
```

**ONE transaction** (`adapter.setReceiver(newReceiver)`).

Auth: deployer == `MockMorphoVaultV2.owner()`.

After this call: the old receiver can no longer drive `adapter.onDepeg()` / `onRecovery()`.  
The new receiver is now the only valid caller for the adapter.

**Success criteria:** Prints `✓ adapter now points to new receiver`.

---

## Step 5 — Grant registry roles to new receiver

```powershell
node stableguard-cre/scripts/redeploy-morpho/06-registry-transfer-controller.mjs
```

**ONE transaction** (`eventRegistry.transferController(newReceiver)`).

Auth: deployer holds GOVERNANCE_ROLE on `MorphoDepegEventRegistry`.

Grants REPORTER_ROLE + ACTION_ROLE + PAUSE_COORDINATOR_ROLE to new receiver.
Does **not** revoke old receiver's roles — do that in the post-deploy cleanup below.

**Success criteria:** Prints `✓ New receiver now holds REPORTER_ROLE + ACTION_ROLE + PAUSE_COORDINATOR_ROLE`.

---

## Step 6 — Transfer ledger coordinator to new receiver

```powershell
node stableguard-cre/scripts/redeploy-morpho/07-ledger-force-transfer-coordinator.mjs
```

**ONE transaction** (`holdLedger.forceTransferCoordinator(newReceiver)`).

Auth: deployer == `MorphoHoldLedger.governance()`.  
Uses the emergency governance path because the current coordinator is the old receiver
contract, which has no method to call `transferCoordinator()` itself.

After this call: the old receiver can no longer acquire or release holds.

**Success criteria:** Prints `✓ MorphoHoldLedger coordinator is now the new receiver`.

---

## Step 7 — Verify  ← switchover complete

```powershell
node stableguard-cre/scripts/redeploy-morpho/08-verify.mjs
```

**No transactions** (read-only).

**Success criteria:** All `✓` checks. Event still state 5 (RECOVERY_PENDING) — it
will close to NORMAL on the next stable report.

---

## Post-deploy cleanup (manual)

### A. Revoke old receiver registry roles

The old `MorphoCREReceiver` (`0x9E44d655c8958Cbb080030047948BA2857b10458`) still holds
REPORTER_ROLE, ACTION_ROLE, and PAUSE_COORDINATOR_ROLE on `MorphoDepegEventRegistry`.
These are orphan roles — the old receiver no longer participates — but revoke them
to maintain least-privilege:

Use Arbiscan write tab on `MorphoDepegEventRegistry`
(`0x7fC227856Ca02DF2B27aAAab2e709104e6b18385`) with the deployer wallet:

```
revokeRole(bytes32 role, address account)
  role    = keccak256("REPORTER_ROLE")          0x…
  account = 0x9E44d655c8958Cbb080030047948BA2857b10458
```

Repeat for `ACTION_ROLE` and `PAUSE_COORDINATOR_ROLE`.

### B. Update `config.arbitrum-demo-morpho.json`

```json
"consumerAddress": "<new MorphoCREReceiver address from arbitrum-sepolia-demo-v2.json>"
```

### C. Update `deployments/arbitrum-sepolia-demo.json`

Set `contracts.MorphoCREReceiver` to the new address.

---

## Final step — Close the stuck event

Send one stable report to the new receiver. This triggers `processReport` → score 0 →
`finalizeRecovery` eligible (all destinations COMPLETE, cooldown long elapsed with
the fixed `vaultFrozen` check) → event terminates as NORMAL (7).

```powershell
Set-Location stableguard-cre
cre workflow simulate depeg-monitor --target=arbitrum-demo-morpho-settings --broadcast
Set-Location ..
```

**Expected Arbiscan events on `MorphoDepegEventRegistry`:**
- `EventTerminated(eventId, coin, terminal=7)` — event is now NORMAL.
- `MorphoRecoverySignalled` on `MorphoSentinelAdapter`.

**Verify:**

```powershell
node stableguard-cre/scripts/redeploy-morpho/08-verify.mjs
```

`getActiveEventId(USDC)` should return `bytes32(0)` (event closed → no active event).

---

## Addresses (Arbitrum Sepolia)

| Contract | Address |
|---|---|
| MockMorphoVaultV2 | `0xcBFB408cCB3eDEA21005b6caB521c6a8Cf4c2DfC` |
| MorphoSentinelAdapter | `0xe940A8E01DbD27414eFB28e13625E126aA382C89` |
| MorphoDepegEventRegistry | `0x7fC227856Ca02DF2B27aAAab2e709104e6b18385` |
| MorphoHoldLedger | `0x89eDAaa3Fc34B70d97A01BdC28b9CC7d985A882A` |
| Old MorphoCREReceiver | `0x9E44d655c8958Cbb080030047948BA2857b10458` |
| New MorphoCREReceiver | *(written to `deployments/arbitrum-sepolia-demo-v2.json` by step 1)* |
| Deployer | `0x770825801589815E4B558844199feb878B3d1561` |
| MockKeystoneForwarder | `0xd41263567ddfead91504199b8c6c87371e83ca5d` |
| ExposureRegistry | `0xc961c43a86b101017900045e6Fc3a73F649C295C` |
