/**
 * 08-verify.mjs  —  Read-only post-deploy verification.
 *
 * Confirms every pointer now resolves to the new MorphoCREReceiver and that the
 * stuck RECOVERY_PENDING event is still open (state 5) — it will close to NORMAL
 * on the next stable CRE report to the new receiver.
 *
 * Also prints the commands needed to:
 *   (a) Revoke the old receiver's registry roles (not done by 06, manual step).
 *   (b) Update config.arbitrum-demo-morpho.json and deployments/arbitrum-sepolia-demo.json.
 *   (c) Send one stable report to close the stuck event.
 *
 * Run from project root:
 *   node stableguard-cre/scripts/redeploy-morpho/08-verify.mjs
 */

import { ethers } from "ethers";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join, resolve } from "path";

const __filename = fileURLToPath(import.meta.url);
const __dir = dirname(__filename);
const ROOT = resolve(__dir, "../../..");

function loadEnv() {
  const raw = readFileSync(join(ROOT, "stableguard-cre", ".env"), "utf8");
  const env = {};
  for (const line of raw.split("\n")) {
    const m = line.match(/^(\w+)\s*=\s*(.*)$/);
    if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return env;
}

const RPC = "https://sepolia-rollup.arbitrum.io/rpc";
const COIN_USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const STATE_NAMES = ["WATCH","CONFIRMED_DEPEG","PROTECTION_PENDING","PARTIALLY_PROTECTED","PROTECTED","RECOVERY_PENDING","PARTIALLY_RECOVERED","NORMAL","EXPIRED","FAILED","SUPERSEDED"];

const REGISTRY_ABI = [
  "function REPORTER_ROLE() external view returns (bytes32)",
  "function ACTION_ROLE() external view returns (bytes32)",
  "function PAUSE_COORDINATOR_ROLE() external view returns (bytes32)",
  "function hasRole(bytes32 role, address account) external view returns (bool)",
  "function getActiveEventId(address coin) external view returns (bytes32)",
  "function getDepegEvent(bytes32 eventId) external view returns (tuple(address coin, bytes32 rootIncidentId, uint8 state, uint8 compositeScore, uint8 stableCount, bytes32 evidenceRoot, uint256 createdAt, uint256 observedAt, uint256 protectionInitiatedAt, uint256 recoveryInitiatedAt, tuple(uint64 chainSelector, address vault, uint8 state)[] destinations))",
];
const LEDGER_ABI = [
  "function coordinator() external view returns (address)",
];
const ADAPTER_ABI = [
  "function receiver() external view returns (address)",
];
const RECEIVER_ABI = [
  "function morphoAdapter() external view returns (address)",
  "function forwarder() external view returns (address)",
  "function eventRegistry() external view returns (address)",
  "function holdLedger() external view returns (address)",
  "function vault() external view returns (address)",
];

async function main() {
  const env  = loadEnv();
  const demo = JSON.parse(readFileSync(join(ROOT, "deployments", "arbitrum-sepolia-demo.json"), "utf8"));
  const v2   = JSON.parse(readFileSync(join(ROOT, "deployments", "arbitrum-sepolia-demo-v2.json"), "utf8"));

  const provider = new ethers.JsonRpcProvider(RPC);

  const oldReceiverAddr = demo.contracts.MorphoCREReceiver;
  const newReceiverAddr = v2.contracts.MorphoCREReceiver;
  const registryAddr    = demo.contracts.MorphoDepegEventRegistry;
  const ledgerAddr      = demo.contracts.MorphoHoldLedger;
  const adapterAddr     = demo.contracts.MorphoSentinelAdapter;

  console.log("══════════════════════════════════════════════════════════");
  console.log("08-verify — Post-deploy verification (read-only)");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Old MorphoCREReceiver: ", oldReceiverAddr);
  console.log("New MorphoCREReceiver: ", newReceiverAddr);
  console.log();

  let pass = true;
  function check(label, ok, detail = "") {
    const sym = ok ? "✓" : "✗";
    console.log(`  ${sym}  ${label}${detail ? "  (" + detail + ")" : ""}`);
    if (!ok) pass = false;
  }

  const registry = new ethers.Contract(registryAddr, REGISTRY_ABI, provider);
  const ledger   = new ethers.Contract(ledgerAddr,   LEDGER_ABI,   provider);
  const adapter  = new ethers.Contract(adapterAddr,  ADAPTER_ABI,  provider);
  const newRcvr  = new ethers.Contract(newReceiverAddr, RECEIVER_ABI, provider);

  // ── 1. Adapter pointer ────────────────────────────────────────────────────
  console.log("1. Adapter pointer");
  const adapterReceiver = await adapter.receiver();
  check("adapter.receiver() == new receiver", adapterReceiver.toLowerCase() === newReceiverAddr.toLowerCase(), adapterReceiver);
  console.log();

  // ── 2. Ledger coordinator ─────────────────────────────────────────────────
  console.log("2. Hold ledger coordinator");
  const coordinator = await ledger.coordinator();
  check("coordinator == new receiver", coordinator.toLowerCase() === newReceiverAddr.toLowerCase(), coordinator);
  console.log();

  // ── 3. Registry roles — new receiver ─────────────────────────────────────
  console.log("3. Registry roles — new receiver");
  const [reporterRole, actionRole, pauseRole] = await Promise.all([
    registry.REPORTER_ROLE(),
    registry.ACTION_ROLE(),
    registry.PAUSE_COORDINATOR_ROLE(),
  ]);
  const [newHasReporter, newHasAction, newHasPause] = await Promise.all([
    registry.hasRole(reporterRole, newReceiverAddr),
    registry.hasRole(actionRole, newReceiverAddr),
    registry.hasRole(pauseRole, newReceiverAddr),
  ]);
  check("new receiver has REPORTER_ROLE",          newHasReporter);
  check("new receiver has ACTION_ROLE",             newHasAction);
  check("new receiver has PAUSE_COORDINATOR_ROLE",  newHasPause);
  console.log();

  // ── 4. Registry roles — old receiver (should still have them; revoke manually) ──
  console.log("4. Registry roles — old receiver (should be revoked after verification)");
  const [oldHasReporter, oldHasAction, oldHasPause] = await Promise.all([
    registry.hasRole(reporterRole, oldReceiverAddr),
    registry.hasRole(actionRole, oldReceiverAddr),
    registry.hasRole(pauseRole, oldReceiverAddr),
  ]);
  console.log(`     old REPORTER_ROLE:         ${oldHasReporter}  ← revoke after this script`);
  console.log(`     old ACTION_ROLE:            ${oldHasAction}  ← revoke after this script`);
  console.log(`     old PAUSE_COORDINATOR_ROLE: ${oldHasPause}  ← revoke after this script`);
  console.log();

  // ── 5. New receiver internal wiring ──────────────────────────────────────
  console.log("5. New receiver internal wiring");
  const [morphoAd, rcvForwarder, rcvRegistry, rcvLedger, rcvVault] = await Promise.all([
    newRcvr.morphoAdapter(),
    newRcvr.forwarder(),
    newRcvr.eventRegistry(),
    newRcvr.holdLedger(),
    newRcvr.vault(),
  ]);
  check("newReceiver.morphoAdapter() == adapter", morphoAd.toLowerCase() === adapterAddr.toLowerCase(), morphoAd);
  check("newReceiver.eventRegistry() == MorphoDepegEventRegistry", rcvRegistry.toLowerCase() === registryAddr.toLowerCase(), rcvRegistry);
  check("newReceiver.holdLedger() == MorphoHoldLedger", rcvLedger.toLowerCase() === ledgerAddr.toLowerCase(), rcvLedger);
  check("newReceiver.vault() == MockMorphoVaultV2", rcvVault.toLowerCase() === demo.contracts.MockMorphoVaultV2.toLowerCase(), rcvVault);
  console.log(`     forwarder: ${rcvForwarder}`);
  console.log();

  // ── 6. Stuck event state ──────────────────────────────────────────────────
  console.log("6. USDC depeg event state");
  const eventId = await registry.getActiveEventId(COIN_USDC);
  if (eventId === ethers.ZeroHash) {
    console.log("  ⚠  getActiveEventId returned zero — event may have already closed");
    console.log("     (If the event closed as NORMAL, the redeploy succeeded and no stable report is needed)");
  } else {
    console.log(`     eventId: ${eventId}`);
    const ev = await registry.getDepegEvent(eventId);
    const stateName = STATE_NAMES[ev.state] ?? `unknown(${ev.state})`;
    check(
      `event state == RECOVERY_PENDING (5) — will close NORMAL on next stable report`,
      Number(ev.state) === 5,
      `actual = ${ev.state} (${stateName})`
    );
    console.log(`     recoveryInitiatedAt: ${new Date(Number(ev.recoveryInitiatedAt) * 1000).toISOString()}`);
    console.log(`     destinations[0].state: ${ev.destinations[0]?.state} (1=COMPLETE expected)`);
  }

  // ── Summary ───────────────────────────────────────────────────────────────
  console.log();
  console.log("══════════════════════════════════════════════════════════");
  if (pass) {
    console.log("RESULT: ALL CHECKS PASSED");
  } else {
    console.log("RESULT: ONE OR MORE CHECKS FAILED — investigate before proceeding");
    process.exitCode = 1;
  }

  console.log();
  console.log("══ Manual steps remaining ═══════════════════════════════");
  console.log();
  console.log("A. Revoke old receiver registry roles (PowerShell, from project root):");
  console.log("   (Use Arbiscan write tab on MorphoDepegEventRegistry, or write a one-off script)");
  console.log(`   Contract: ${registryAddr}`);
  console.log(`   revokeRole(REPORTER_ROLE,          ${oldReceiverAddr})`);
  console.log(`   revokeRole(ACTION_ROLE,             ${oldReceiverAddr})`);
  console.log(`   revokeRole(PAUSE_COORDINATOR_ROLE,  ${oldReceiverAddr})`);
  console.log();
  console.log("B. Update config.arbitrum-demo-morpho.json:");
  console.log(`   consumerAddress: "${newReceiverAddr}"`);
  console.log();
  console.log("C. Update deployments/arbitrum-sepolia-demo.json:");
  console.log(`   contracts.MorphoCREReceiver: "${newReceiverAddr}"`);
  console.log();
  console.log("D. Send one stable CRE report to the new receiver to close the stuck event:");
  console.log("   Set-Location stableguard-cre");
  console.log("   cre workflow simulate depeg-monitor --target=arbitrum-demo-morpho-settings --broadcast");
  console.log("   Set-Location ..");
  console.log("   Then verify event state == NORMAL (7) on Arbiscan:");
  console.log(`   Contract: ${registryAddr}`);
  console.log(`   getDepegEvent(${eventId ?? "<eventId from above>"}) → state should be 7`);
  console.log("══════════════════════════════════════════════════════════");
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
