# Runbook — NVDA weekend-risk demo

**Goal:** Deploy a fresh ERC-4626 stack for NVDA on Arbitrum Sepolia, wire it to the
existing ExposureRegistry and MockKeystoneForwarder, then relay RWA Watch verdicts to
drive automatic vault freeze and recovery on camera.

**Branch:** `main`  
**Network:** Arbitrum Sepolia  
**Deployer:** `0x770825801589815E4B558844199feb878B3d1561`

---

> **Guard:** Every write script reads `deployments/arbitrum-sepolia-demo-v2.json` and
> aborts if any target address matches the existing Morpho stack. You cannot accidentally
> touch the live MorphoCREReceiver or its predecessor.

---

## Pre-requisites

| Requirement | Check |
|---|---|
| `main` branch checked out, working tree clean | `git status` |
| Contracts compiled | `npx hardhat compile` |
| `stableguard-cre/.env` has `CRE_ETH_PRIVATE_KEY` | (do not open; check Arbiscan for balance) |
| Deployer is `ExposureRegistry.admin()` | Required for steps 09–10 |
| Deployer is funded ≥ 0.02 ETH on Arb Sepolia | Required for 11 txs |

---

## Commands (PowerShell from project root)

```powershell
$s = "stableguard-cre/scripts/weekend-risk"
```

### Step 0 — Pre-flight (read-only)
```powershell
node $s/00-preflight.mjs
```
All checks must show ✓.

### Step 1 — Deploy NVDADemoEventRegistry (1 tx)
```powershell
node $s/01-deploy-event-registry.mjs
```
recoveryCooldown=60s. Writes address to `deployments/arbitrum-sepolia-weekend-risk.json`.

### Step 2 — Deploy NVDADemoHoldLedger (1 tx)
```powershell
node $s/02-deploy-hold-ledger.mjs
```

### Step 3 — Deploy NVDADemoVault / sgNVDA (1 tx)
```powershell
node $s/03-deploy-vault.mjs
```
Asset = Arb Sepolia USDC.

### Step 4 — Deploy NVDADemoReceiver (1 tx)
```powershell
node $s/04-deploy-receiver.mjs
```
Wired to MockKeystoneForwarder and the three freshly deployed contracts.

### Step 5 — Wire: registry → hold ledger (1 tx)
```powershell
node $s/05-wire-registry-holdledger.mjs
```
`NVDADemoEventRegistry.setHoldLedger(NVDADemoHoldLedger)`

### Step 6 — Wire: registry controller → receiver (1 tx)
```powershell
node $s/06-wire-registry-controller.mjs
```
`transferController(NVDADemoReceiver)` — receiver gets REPORTER+ACTION+PAUSE_COORDINATOR.

### Step 7 — Wire: ledger coordinator → receiver (1 tx)
```powershell
node $s/07-wire-ledger-coordinator.mjs
```
`transferCoordinator(NVDADemoReceiver)`

### Step 8 — Wire: vault PAUSE_COORDINATOR_ROLE → receiver (1 tx)
```powershell
node $s/08-wire-vault-role.mjs
```
`grantRole(PAUSE_COORDINATOR_ROLE, NVDADemoReceiver)`

### Step 9 — Wire: register NVDA exposure (1 tx)
```powershell
node $s/09-wire-exposure-register.mjs
```
`ExposureRegistry.registerExposure(NVDADemoVault, NVDA_SYM)`

### Step 10 — Wire: set DEPOSIT_ONLY_FREEZE mode (1 tx)
```powershell
node $s/10-wire-exposure-mode.mjs
```
`ExposureRegistry.setFreezeMode(NVDADemoVault, 1)` — withdrawals stay open during depeg.

### Step 10b — Revoke deployer operational roles (1–3 txs)
```powershell
node $s/10b-revoke-deployer-roles.mjs
```
The constructor grants REPORTER+ACTION+PAUSE_COORDINATOR to the deployer (governance
address). `transferController` (step 06) grants them to the receiver but does **not**
revoke from the deployer. This step calls `revokeRole` once per leftover role so the
deployer retains only GOVERNANCE_ROLE. Skips any role the deployer no longer holds.

### Step 11 — Verify (read-only)
```powershell
node $s/11-verify.mjs
```
All ✓ means the stack is ready.

---

## Running the demo

### Check current status (read-only, any time)
```powershell
node $s/demo-status.js
```

### Dry run (live API, no tx)
```powershell
node $s/relay-nvda.js
```

### Trigger a depeg (simulated, for filming)
```powershell
node $s/relay-nvda.js --simulate CAUTION --send
node $s/relay-nvda.js --simulate DO_NOT_TRUST --send
```
Two reports: 1st (CAUTION, score=1) → WATCH (score < confirmedThreshold=2, no freeze),
2nd (DO_NOT_TRUST, score=3) → CONFIRMED_DEPEG + vault deposits frozen.

> **Note:** Sending DO_NOT_TRUST twice is NOT equivalent — the first DO_NOT_TRUST
> (score=3 ≥ confirmedThreshold=2) jumps directly to CONFIRMED_DEPEG and freezes the
> vault in a single shot; WATCH is never visible.  Use CAUTION for the first report
> to show the WATCH state on camera.

### Trigger recovery (simulated, for filming)
```powershell
node $s/relay-nvda.js --simulate OK --send
node $s/relay-nvda.js --simulate OK --send
node $s/relay-nvda.js --simulate OK --send
```
Three stable reports: vault deposits unfreeze after the 3rd.
```powershell
node $s/demo-status.js
```
Confirm: vault = OPEN, event state = RECOVERY_PENDING, stableCount = 3/3.

Wait 60 seconds (recoveryCooldown), then send one final OK:
```powershell
node $s/relay-nvda.js --simulate OK --send
```
finalizeRecovery fires → event terminates to NORMAL.
```powershell
node $s/demo-status.js
```
Confirm: vault = OPEN, no active event (NORMAL terminal state).

### Live relay (polls every 15 min)
Set up a setInterval loop or use Railway. The script sends one report per invocation.

---

## Full command list (copy-paste)

```powershell
$s = "stableguard-cre/scripts/weekend-risk"
npx hardhat compile
node $s/00-preflight.mjs
node $s/01-deploy-event-registry.mjs
node $s/02-deploy-hold-ledger.mjs
node $s/03-deploy-vault.mjs
node $s/04-deploy-receiver.mjs
node $s/05-wire-registry-holdledger.mjs
node $s/06-wire-registry-controller.mjs
node $s/07-wire-ledger-coordinator.mjs
node $s/08-wire-vault-role.mjs
node $s/09-wire-exposure-register.mjs
node $s/10-wire-exposure-mode.mjs
node $s/10b-revoke-deployer-roles.mjs
node $s/11-verify.mjs
node $s/demo-status.js
```

---

## Addresses (Arbitrum Sepolia, fixed)

| Contract | Address |
|---|---|
| MockKeystoneForwarder | `0xd41263567ddfead91504199b8c6c87371e83ca5d` |
| ExposureRegistry | `0xc961c43a86b101017900045e6Fc3a73F649C295C` |
| Arb Sepolia USDC | `0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d` |
| Deployer | `0x770825801589815E4B558844199feb878B3d1561` |
| NVDA coin identifier | `0x000000000000000000000000000000004e564441` |

**New contracts** (written by deploy scripts):
See `deployments/arbitrum-sepolia-weekend-risk.json`.
