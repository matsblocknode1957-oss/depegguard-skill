/**
 * 08-verify.mjs  —  Read-only post-deploy verification.
 *
 * Confirms every pointer resolves to the new MorphoCREReceiver.
 * Section 6 reads the USDC depeg event state: if no active event, reads the
 * known event 0x9922b62a…adec directly — passes if NORMAL (7), fails if FAILED (9),
 * reports EXPIRED (8) or other terminal states for information.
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

  const oldReceiverAddr = v2.contracts.MorphoCREReceiverPrev ?? "0x9E44d655c8958Cbb080030047948BA2857b10458";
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

  // ── 4. Registry roles — old receiver (must be zero after 07b/c/d) ───────
  console.log("4. Registry roles — old receiver (must all be false after 07b/c/d)");
  const [oldHasReporter, oldHasAction, oldHasPause] = await Promise.all([
    registry.hasRole(reporterRole, oldReceiverAddr),
    registry.hasRole(actionRole, oldReceiverAddr),
    registry.hasRole(pauseRole, oldReceiverAddr),
  ]);
  check("old receiver REPORTER_ROLE == false",          !oldHasReporter, oldHasReporter ? "STILL SET — run 07b" : "cleared");
  check("old receiver ACTION_ROLE == false",             !oldHasAction,   oldHasAction   ? "STILL SET — run 07c" : "cleared");
  check("old receiver PAUSE_COORDINATOR_ROLE == false",  !oldHasPause,    oldHasPause    ? "STILL SET — run 07d" : "cleared");
  if (!oldHasReporter && !oldHasAction && !oldHasPause) {
    console.log("     old receiver has no roles ✓");
  }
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
  const KNOWN_EVENT_ID = "0x9922b62a0cfdfff72b47488d54e5494f6daecde50606edb51f855f728e96adec";
  console.log("6. USDC depeg event state");
  const activeEventId = await registry.getActiveEventId(COIN_USDC);
  if (activeEventId !== ethers.ZeroHash) {
    console.log(`     activeEventId: ${activeEventId}`);
    const ev = await registry.getDepegEvent(activeEventId);
    const stateName = STATE_NAMES[ev.state] ?? `unknown(${ev.state})`;
    check(
      `event state == RECOVERY_PENDING (5) — will close NORMAL on next stable report`,
      Number(ev.state) === 5,
      `actual = ${ev.state} (${stateName})`
    );
    console.log(`     recoveryInitiatedAt: ${new Date(Number(ev.recoveryInitiatedAt) * 1000).toISOString()}`);
    console.log(`     destinations[0].state: ${ev.destinations[0]?.state} (1=COMPLETE expected)`);
  } else {
    console.log(`     getActiveEventId returned zero — reading known event directly`);
    console.log(`     eventId: ${KNOWN_EVENT_ID}`);
    const ev = await registry.getDepegEvent(KNOWN_EVENT_ID);
    const stateName = STATE_NAMES[ev.state] ?? `unknown(${ev.state})`;
    if (Number(ev.state) === 7) {
      check("known event state == NORMAL (7) — event closed successfully", true, stateName);
    } else if (Number(ev.state) === 9) {
      check("known event state == FAILED (9) — event closed with error", false, stateName);
    } else {
      console.log(`  ℹ  known event state: ${ev.state} (${stateName}) — terminal, not FAILED`);
    }
    console.log(`     createdAt:  ${new Date(Number(ev.createdAt) * 1000).toISOString()}`);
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
  console.log("A. Update config.arbitrum-demo-morpho.json:");
  console.log(`   consumerAddress: "${newReceiverAddr}"`);
  console.log();
  console.log("B. Update deployments/arbitrum-sepolia-demo.json:");
  console.log(`   contracts.MorphoCREReceiver: "${newReceiverAddr}"`);
  console.log();
  console.log("C. Update stableguard-monitor MORPHO_RECEIVER_ADDRESS in C:\\Users\\charl\\stableguard-monitor\\.env:");
  console.log(`   MORPHO_RECEIVER_ADDRESS=${newReceiverAddr}`);
  console.log();
  console.log("D. Send one stable CRE report to the new receiver to close the stuck event:");
  console.log("   Set-Location stableguard-cre");
  console.log("   cre workflow simulate depeg-monitor --target=arbitrum-demo-morpho-settings --broadcast");
  console.log("   Set-Location ..");
  console.log("   Then verify event state == NORMAL (7) on Arbiscan:");
  console.log(`   Contract: ${registryAddr}`);
  console.log(`   getDepegEvent(${KNOWN_EVENT_ID}) → state should be 7`);
  console.log("══════════════════════════════════════════════════════════");
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
