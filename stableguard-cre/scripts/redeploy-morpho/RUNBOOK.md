# Runbook — Morpho receiver v2 redeploy

**Branch:** `release/redeploy-bundle`  
**Fixes packaged:** `279fe9a` (inverted activeHoldCount) + `f3720cf` (clock-skew tolerance)  
**Goal:** Replace the deployed `MorphoCREReceiver` with a new instance compiled from the fixed code, so the stuck RECOVERY_PENDING event closes as NORMAL on the next stable report.

---

> **⚠ WARNING — Never send a report to the old receiver.**
>
> On the old buggy code (`vaultFrozen` check inverted), any report to the old
> receiver while the event is in RECOVERY_PENDING will call `destinationCallback`
> on the already-COMPLETE destination, G12 fires (pendingTTL elapsed), and the
> event terminates as **FAILED (9)** — not NORMAL.  Once FAILED, the event cannot
> be re-opened.  Do not run `cre workflow simulate --broadcast` targeting
> `arbitrum-demo-morpho-settings` until step A (config update) is done and the
> `consumerAddress` points to the **new** receiver.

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
| Deployer is `MorphoDepegEventRegistry` GOVERNANCE_ROLE | Required for 06 and 07b/c/d |
| Deployer is `MorphoHoldLedger.governance()` | Required for 07 |
| All three are the same address (`0x770825801589815E4B558844199feb878B3d1561`) | ✓ set at original deploy |

Run from project root (`C:\Users\charl\depegguard-skill`) in PowerShell.

---

## Step 0 — Pre-flight (read-only)

```powershell
node stableguard-cre/scripts/redeploy-morpho/01-preflight.mjs
```

**Success criteria:** All checks show `✓`. `activeHoldCount == 0`. Event state == 5. Abort if any fail.

---

## Step 1 — Deploy new receiver

```powershell
node stableguard-cre/scripts/redeploy-morpho/02-deploy-receiver.mjs
```

ONE transaction (deploy). Writes `deployments/arbitrum-sepolia-demo-v2.json`.

**Success criteria:** Prints new address. `arbitrum-sepolia-demo-v2.json` created.

---

## Step 2 — Wire adapter into new receiver

```powershell
node stableguard-cre/scripts/redeploy-morpho/03-set-morpho-adapter.mjs
```

ONE transaction (`newReceiver.setMorphoAdapter(adapter)`). Auth: `MockMorphoVaultV2.owner()`.

---

## Step 3 — Copy workflow guards

```powershell
node stableguard-cre/scripts/redeploy-morpho/04-set-workflow-guards.mjs
```

Zero transactions for the demo (both guards are zero). Prints no-op message.

---

## Step 4 — Point adapter at new receiver  ← switchover begins

```powershell
node stableguard-cre/scripts/redeploy-morpho/05-adapter-set-receiver.mjs
```

ONE transaction (`adapter.setReceiver(newReceiver)`). After this: old receiver can no longer drive `adapter.onDepeg()`.

---

## Step 5 — Grant registry roles to new receiver

```powershell
node stableguard-cre/scripts/redeploy-morpho/06-registry-transfer-controller.mjs
```

ONE transaction (`eventRegistry.transferController(newReceiver)`). Grants REPORTER + ACTION + PAUSE_COORDINATOR to new receiver. Old receiver roles are NOT yet revoked.

---

## Step 6 — Transfer ledger coordinator to new receiver

```powershell
node stableguard-cre/scripts/redeploy-morpho/07-ledger-force-transfer-coordinator.mjs
```

ONE transaction (`holdLedger.forceTransferCoordinator(newReceiver)`). Uses governance emergency path.

---

## Step 7 — Revoke old receiver registry roles (3 × 1 transaction)

Each script refuses to run unless step 06 is complete (guards against running out of order).

```powershell
node stableguard-cre/scripts/redeploy-morpho/07b-revoke-old-receiver.mjs
node stableguard-cre/scripts/redeploy-morpho/07c-revoke-old-receiver.mjs
node stableguard-cre/scripts/redeploy-morpho/07d-revoke-old-receiver.mjs
```

| Script | Role revoked |
|---|---|
| `07b` | `REPORTER_ROLE` |
| `07c` | `ACTION_ROLE` |
| `07d` | `PAUSE_COORDINATOR_ROLE` |

After all three: old receiver has no roles on `MorphoDepegEventRegistry`.

---

## Step 8 — Verify  ← switchover complete

```powershell
node stableguard-cre/scripts/redeploy-morpho/08-verify.mjs
```

No transactions (read-only). Asserts: all pointers → new receiver; old receiver has no roles; event still state 5.

**Success criteria:** All `✓`.

---

## Post-deploy — configs to update

### A. Update `config.arbitrum-demo-morpho.json`

```json
"consumerAddress": "<new MorphoCREReceiver address from arbitrum-sepolia-demo-v2.json>"
```

File: `stableguard-cre/depeg-monitor/config.arbitrum-demo-morpho.json`

**Do this before running any `cre workflow simulate --broadcast` for the Morpho target.**

### B. Update `deployments/arbitrum-sepolia-demo.json`

Set `contracts.MorphoCREReceiver` to the new address.

### C. Update `stableguard-monitor/.env`

File: `C:\Users\charl\stableguard-monitor\.env`

The old receiver address is stored in `MORPHO_RECEIVER_ADDRESS`. After the redeploy,
update it to point at the new receiver so the monitor watches the correct contract:

```
MORPHO_RECEIVER_ADDRESS=<new MorphoCREReceiver address>
```

The old address (`0x9E44d655c8958Cbb080030047948BA2857b10458`) does not appear in any
other file in `stableguard-monitor/` — only the `.env` needs updating.

---

## Final step — Close the stuck event

Send one stable report to the new receiver.  With the fixed `vaultFrozen` check, the
receiver calls `finalizeRecovery` (all destinations COMPLETE, cooldown long elapsed)
→ event terminates as NORMAL (7).

```powershell
Set-Location stableguard-cre
cre workflow simulate depeg-monitor --target=arbitrum-demo-morpho-settings --broadcast
Set-Location ..
```

**Expected Arbiscan events on `MorphoDepegEventRegistry`:**
- `EventTerminated(eventId, coin, terminal=7)` — event is NORMAL.
- `MorphoRecoverySignalled` on `MorphoSentinelAdapter`.

**Verify the old event is NORMAL (7):**

```powershell
node stableguard-cre/scripts/redeploy-morpho/08-verify.mjs
```

`getActiveEventId(USDC)` should return `bytes32(0)` — event closed, no active event.

---

## Full step list (commands only)

```powershell
# 0. Pre-flight
node stableguard-cre/scripts/redeploy-morpho/01-preflight.mjs

# 1. Deploy
node stableguard-cre/scripts/redeploy-morpho/02-deploy-receiver.mjs

# 2. Wire adapter
node stableguard-cre/scripts/redeploy-morpho/03-set-morpho-adapter.mjs

# 3. Copy workflow guards (no-op for demo)
node stableguard-cre/scripts/redeploy-morpho/04-set-workflow-guards.mjs

# 4. Switchover: adapter
node stableguard-cre/scripts/redeploy-morpho/05-adapter-set-receiver.mjs

# 5. Switchover: registry roles
node stableguard-cre/scripts/redeploy-morpho/06-registry-transfer-controller.mjs

# 6. Switchover: ledger coordinator
node stableguard-cre/scripts/redeploy-morpho/07-ledger-force-transfer-coordinator.mjs

# 7. Revoke old receiver roles
node stableguard-cre/scripts/redeploy-morpho/07b-revoke-old-receiver.mjs
node stableguard-cre/scripts/redeploy-morpho/07c-revoke-old-receiver.mjs
node stableguard-cre/scripts/redeploy-morpho/07d-revoke-old-receiver.mjs

# 8. Verify (all pointers + no old-receiver roles + event still state 5)
node stableguard-cre/scripts/redeploy-morpho/08-verify.mjs

# A. Update config (BEFORE sending any report)
# Edit stableguard-cre/depeg-monitor/config.arbitrum-demo-morpho.json
#   consumerAddress → new receiver address from deployments/arbitrum-sepolia-demo-v2.json
# Edit deployments/arbitrum-sepolia-demo.json
#   contracts.MorphoCREReceiver → new receiver address
# Edit C:\Users\charl\stableguard-monitor\.env
#   MORPHO_RECEIVER_ADDRESS → new receiver address

# B. Close the stuck event (one stable report → NORMAL)
Set-Location stableguard-cre
cre workflow simulate depeg-monitor --target=arbitrum-demo-morpho-settings --broadcast
Set-Location ..

# C. Final verify (event should be NORMAL / no active event)
node stableguard-cre/scripts/redeploy-morpho/08-verify.mjs
```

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
