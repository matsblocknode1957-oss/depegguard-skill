/**
 * 11-verify.mjs  —  Read-only full verification of the NVDA demo stack.
 *
 * Checks every pointer, role, and exposure. All must show ✓ before recording.
 *
 * Run from project root:
 *   node stableguard-cre/scripts/weekend-risk/11-verify.mjs
 */

import { ethers }   from "ethers";
import { fileURLToPath } from "url";
import { dirname, resolve } from "path";
import {
  RPC, NVDA_COIN, NVDA_SYM, FREEZE_MODE_DEPOSIT_ONLY, CHAIN_SEL,
  loadEnv, loadCore, loadWR, arbiscan,
} from "./_shared.mjs";

const __filename = fileURLToPath(import.meta.url);
const ROOT       = resolve(dirname(__filename), "../../..");

const REGISTRY_ABI = [
  "function REPORTER_ROLE() external view returns (bytes32)",
  "function ACTION_ROLE() external view returns (bytes32)",
  "function PAUSE_COORDINATOR_ROLE() external view returns (bytes32)",
  "function GOVERNANCE_ROLE() external view returns (bytes32)",
  "function hasRole(bytes32 role, address account) external view returns (bool)",
  "function holdLedger() external view returns (address)",
  "function recoveryCooldown() external view returns (uint256)",
  "function getActiveEventId(address coin) external view returns (bytes32)",
];

const LEDGER_ABI = [
  "function coordinator() external view returns (address)",
  "function governance() external view returns (address)",
];

const VAULT_ABI = [
  "function PAUSE_COORDINATOR_ROLE() external view returns (bytes32)",
  "function hasRole(bytes32 role, address account) external view returns (bool)",
  "function paused() external view returns (bool)",
  "function depositsFrozen() external view returns (bool)",
];

const RECEIVER_ABI = [
  "function vault() external view returns (address)",
  "function forwarder() external view returns (address)",
  "function eventRegistry() external view returns (address)",
  "function holdLedger() external view returns (address)",
  "function exposureRegistry() external view returns (address)",
  "function localChainSelector() external view returns (uint64)",
  "function maxReportAge() external view returns (uint256)",
  "function morphoAdapter() external view returns (address)",
];

const EXPOSURE_ABI = [
  "function admin() external view returns (address)",
  "function isExposed(address vault, bytes32 symbol) external view returns (bool)",
  "function vaultFreezeMode(address vault) external view returns (uint8)",
];

async function main() {
  const env  = loadEnv(ROOT);
  const core = loadCore(ROOT);
  const wr   = loadWR(ROOT);

  const { NVDADemoEventRegistry, NVDADemoHoldLedger, NVDADemoVault, NVDADemoReceiver } = wr.contracts;
  const forwarderAddr  = core.params.keystoneForwarder;
  const exposureAddr   = core.contracts.ExposureRegistry;
  const deployerAddr   = wr.deployer;

  if (!NVDADemoEventRegistry || !NVDADemoHoldLedger || !NVDADemoVault || !NVDADemoReceiver) {
    console.error("One or more contracts missing from weekend-risk.json. Run all deploy scripts first.");
    process.exitCode = 1;
    return;
  }

  const provider = new ethers.JsonRpcProvider(RPC);

  const registry = new ethers.Contract(NVDADemoEventRegistry, REGISTRY_ABI, provider);
  const ledger   = new ethers.Contract(NVDADemoHoldLedger,    LEDGER_ABI,   provider);
  const vault    = new ethers.Contract(NVDADemoVault,         VAULT_ABI,    provider);
  const receiver = new ethers.Contract(NVDADemoReceiver,      RECEIVER_ABI, provider);
  const expReg   = new ethers.Contract(exposureAddr,          EXPOSURE_ABI, provider);

  console.log("══════════════════════════════════════════════════════════");
  console.log("11-verify — NVDA demo stack full verification");
  console.log("══════════════════════════════════════════════════════════");
  console.log();

  let pass = true;
  function check(label, ok, detail = "") {
    const sym = ok ? "✓" : "✗";
    console.log(`  ${sym}  ${label}${detail ? "  (" + detail + ")" : ""}`);
    if (!ok) pass = false;
  }

  // ── 1. DepegEventRegistry ───────────────────────────────────────────────────
  console.log("1. NVDADemoEventRegistry:", NVDADemoEventRegistry);
  const [reporterRole, actionRole, pauseCoordRole, govRole, hlAddr, cooldown, activeEvId] =
    await Promise.all([
      registry.REPORTER_ROLE(),
      registry.ACTION_ROLE(),
      registry.PAUSE_COORDINATOR_ROLE(),
      registry.GOVERNANCE_ROLE(),
      registry.holdLedger(),
      registry.recoveryCooldown(),
      registry.getActiveEventId(NVDA_COIN),
    ]);

  const [rReceiver, aReceiver, pReceiver, gDeployer, rDeployer] = await Promise.all([
    registry.hasRole(reporterRole,   NVDADemoReceiver),
    registry.hasRole(actionRole,     NVDADemoReceiver),
    registry.hasRole(pauseCoordRole, NVDADemoReceiver),
    registry.hasRole(govRole,        deployerAddr),
    registry.hasRole(reporterRole,   deployerAddr),
  ]);

  check("holdLedger == NVDADemoHoldLedger", hlAddr.toLowerCase() === NVDADemoHoldLedger.toLowerCase(), hlAddr);
  check("receiver has REPORTER_ROLE",        rReceiver);
  check("receiver has ACTION_ROLE",          aReceiver);
  check("receiver has PAUSE_COORDINATOR_ROLE (registry)", pReceiver);
  check("deployer has GOVERNANCE_ROLE",      gDeployer);
  check("deployer does NOT have REPORTER_ROLE", !rDeployer, rDeployer ? "STILL HAS ROLE" : "correct");
  check("recoveryCooldown == 60s",           Number(cooldown) === 60, `${cooldown}s`);
  check("no active NVDA event (clean start)", activeEvId === ethers.ZeroHash, activeEvId === ethers.ZeroHash ? "bytes32(0)" : activeEvId);
  console.log();

  // ── 2. ProtectionHoldLedger ─────────────────────────────────────────────────
  console.log("2. NVDADemoHoldLedger:", NVDADemoHoldLedger);
  const [ledgerCoord, ledgerGov] = await Promise.all([ledger.coordinator(), ledger.governance()]);
  check("coordinator == NVDADemoReceiver", ledgerCoord.toLowerCase() === NVDADemoReceiver.toLowerCase(), ledgerCoord);
  check("governance == deployer",         ledgerGov.toLowerCase() === deployerAddr.toLowerCase(), ledgerGov);
  console.log();

  // ── 3. StableGuardVault ─────────────────────────────────────────────────────
  console.log("3. NVDADemoVault:", NVDADemoVault);
  const pauseCoordRoleVault = ethers.id("PAUSE_COORDINATOR_ROLE");
  const [hasCoordVault, paused, depFrozen] = await Promise.all([
    vault.hasRole(pauseCoordRoleVault, NVDADemoReceiver),
    vault.paused(),
    vault.depositsFrozen(),
  ]);
  check("receiver has PAUSE_COORDINATOR_ROLE (vault)", hasCoordVault);
  check("vault.paused() == false (clean start)",       !paused,    paused ? "PAUSED" : "open");
  check("vault.depositsFrozen() == false (clean start)", !depFrozen, depFrozen ? "FROZEN" : "open");
  console.log();

  // ── 4. StableGuardCREReceiver ───────────────────────────────────────────────
  console.log("4. NVDADemoReceiver:", NVDADemoReceiver);
  const [rcvVault, rcvFwd, rcvEvReg, rcvHoldL, rcvExpReg, rcvChainSel, rcvMaxAge, rcvAdapter] =
    await Promise.all([
      receiver.vault(),
      receiver.forwarder(),
      receiver.eventRegistry(),
      receiver.holdLedger(),
      receiver.exposureRegistry(),
      receiver.localChainSelector(),
      receiver.maxReportAge(),
      receiver.morphoAdapter(),
    ]);

  check("vault == NVDADemoVault",               rcvVault.toLowerCase() === NVDADemoVault.toLowerCase(), rcvVault);
  check("forwarder == MockKeystoneForwarder",   rcvFwd.toLowerCase() === forwarderAddr.toLowerCase(), rcvFwd);
  check("eventRegistry == NVDADemoEventRegistry", rcvEvReg.toLowerCase() === NVDADemoEventRegistry.toLowerCase(), rcvEvReg);
  check("holdLedger == NVDADemoHoldLedger",     rcvHoldL.toLowerCase() === NVDADemoHoldLedger.toLowerCase(), rcvHoldL);
  check("exposureRegistry == ExposureRegistry", rcvExpReg.toLowerCase() === exposureAddr.toLowerCase(), rcvExpReg);
  check("localChainSelector == 3478487238524512106", rcvChainSel.toString() === CHAIN_SEL.toString(), rcvChainSel.toString());
  check("maxReportAge == 3600",                 Number(rcvMaxAge) === 3600, `${rcvMaxAge}s`);
  check("morphoAdapter == address(0) (ERC-4626 path)", rcvAdapter === ethers.ZeroAddress, rcvAdapter);
  console.log();

  // ── 5. ExposureRegistry ─────────────────────────────────────────────────────
  console.log("5. ExposureRegistry:", exposureAddr);
  const [expAdmin, isExp, freezeMode] = await Promise.all([
    expReg.admin(),
    expReg.isExposed(NVDADemoVault, NVDA_SYM),
    expReg.vaultFreezeMode(NVDADemoVault),
  ]);
  check("admin == deployer",                   expAdmin.toLowerCase() === deployerAddr.toLowerCase(), expAdmin);
  check("isExposed(NVDADemoVault, NVDA_SYM)",  isExp);
  check("vaultFreezeMode == DEPOSIT_ONLY_FREEZE (1)", Number(freezeMode) === FREEZE_MODE_DEPOSIT_ONLY, `${freezeMode} (expected 1)`);
  console.log();

  // ── Arbiscan links ──────────────────────────────────────────────────────────
  console.log("Arbiscan links:");
  console.log("  NVDADemoEventRegistry:", arbiscan(NVDADemoEventRegistry));
  console.log("  NVDADemoHoldLedger:   ", arbiscan(NVDADemoHoldLedger));
  console.log("  NVDADemoVault:        ", arbiscan(NVDADemoVault));
  console.log("  NVDADemoReceiver:     ", arbiscan(NVDADemoReceiver));
  console.log("  NVDA_COIN identifier: ", NVDA_COIN);
  console.log("  NVDA_SYM (bytes32):   ", NVDA_SYM);
  console.log();

  console.log("══════════════════════════════════════════════════════════");
  if (pass) {
    console.log("RESULT: ALL CHECKS PASSED — stack is ready for relay-nvda.js");
  } else {
    console.log("RESULT: ONE OR MORE CHECKS FAILED — fix before recording");
    process.exitCode = 1;
  }
  console.log("══════════════════════════════════════════════════════════");
}

main().catch(err => { console.error(err); process.exitCode = 1; });
