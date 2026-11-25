/**
 * 01-preflight.mjs  —  Read-only pre-deploy checks for Morpho receiver v2 redeploy.
 *
 * Verifies the on-chain state is consistent with what the redeploy scripts expect:
 *   • Deployer has enough ETH for 2–3 deploy + wire transactions.
 *   • Old MorphoCREReceiver is configured correctly (morphoAdapter set, correct vault).
 *   • MorphoSentinelAdapter.receiver() == old MorphoCREReceiver.
 *   • MorphoHoldLedger.coordinator() == old MorphoCREReceiver.
 *   • MorphoDepegEventRegistry grants REPORTER_ROLE to old MorphoCREReceiver.
 *   • MockMorphoVaultV2 has zero active holds (required for setMorphoAdapter on new receiver).
 *   • USDC depeg event is in RECOVERY_PENDING (state 5) — the stuck event we are fixing.
 *
 * Run from project root:
 *   node stableguard-cre/scripts/redeploy-morpho/01-preflight.mjs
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

function loadDeployments() {
  const core = JSON.parse(readFileSync(join(ROOT, "deployments", "arbitrum-sepolia.json"), "utf8"));
  const demo = JSON.parse(readFileSync(join(ROOT, "deployments", "arbitrum-sepolia-demo.json"), "utf8"));
  return { core, demo };
}

const RPC = "https://sepolia-rollup.arbitrum.io/rpc";
const COIN_USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const STATE_NAMES = ["WATCH","CONFIRMED_DEPEG","PROTECTION_PENDING","PARTIALLY_PROTECTED","PROTECTED","RECOVERY_PENDING","PARTIALLY_RECOVERED","NORMAL","EXPIRED","FAILED","SUPERSEDED"];

const REGISTRY_ABI = [
  "function REPORTER_ROLE() external view returns (bytes32)",
  "function hasRole(bytes32 role, address account) external view returns (bool)",
  "function getActiveEventId(address coin) external view returns (bytes32)",
  "function getDepegEvent(bytes32 eventId) external view returns (tuple(address coin, bytes32 rootIncidentId, uint8 state, uint8 compositeScore, uint8 stableCount, bytes32 evidenceRoot, uint256 createdAt, uint256 observedAt, uint256 protectionInitiatedAt, uint256 recoveryInitiatedAt, tuple(uint64 chainSelector, address vault, uint8 state)[] destinations))",
];
const LEDGER_ABI = [
  "function coordinator() external view returns (address)",
  "function activeHoldCount(address vault) external view returns (uint256)",
];
const ADAPTER_ABI = [
  "function receiver() external view returns (address)",
];
const RECEIVER_ABI = [
  "function admin() external view returns (address)",
  "function vault() external view returns (address)",
  "function morphoAdapter() external view returns (address)",
  "function expectedWorkflowOwner() external view returns (address)",
  "function expectedWorkflowId() external view returns (bytes32)",
  "function forwarder() external view returns (address)",
  "function localChainSelector() external view returns (uint64)",
  "function holdLedger() external view returns (address)",
  "function eventRegistry() external view returns (address)",
  "function exposureRegistry() external view returns (address)",
  "function maxReportAge() external view returns (uint256)",
];

async function main() {
  const env = loadEnv();
  const { core, demo } = loadDeployments();

  const privateKey = env.CRE_ETH_PRIVATE_KEY;
  if (!privateKey) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet   = new ethers.Wallet(privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`, provider);

  const oldReceiverAddr = demo.contracts.MorphoCREReceiver;
  const registryAddr    = demo.contracts.MorphoDepegEventRegistry;
  const ledgerAddr      = demo.contracts.MorphoHoldLedger;
  const adapterAddr     = demo.contracts.MorphoSentinelAdapter;
  const vaultAddr       = demo.contracts.MockMorphoVaultV2;

  console.log("══════════════════════════════════════════════════════════");
  console.log("01-preflight — Morpho receiver v2 redeploy checks");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Deployer:              ", wallet.address);
  console.log("Old MorphoCREReceiver: ", oldReceiverAddr);
  console.log("MorphoDepegEventReg:   ", registryAddr);
  console.log("MorphoHoldLedger:      ", ledgerAddr);
  console.log("MorphoSentinelAdapter: ", adapterAddr);
  console.log("MockMorphoVaultV2:     ", vaultAddr);
  console.log();

  let pass = true;
  function check(label, ok, detail = "") {
    const sym = ok ? "✓" : "✗";
    console.log(`  ${sym}  ${label}${detail ? "  (" + detail + ")" : ""}`);
    if (!ok) pass = false;
  }

  // ── 1. Deployer balance ───────────────────────────────────────────────────
  console.log("1. Deployer balance");
  const bal = await provider.getBalance(wallet.address);
  const balEth = parseFloat(ethers.formatEther(bal));
  check(
    `Balance: ${balEth.toFixed(4)} ETH`,
    balEth >= 0.01,
    balEth < 0.01 ? "NEED >= 0.01 ETH for gas" : "sufficient"
  );
  console.log();

  // ── 2. Old receiver state ─────────────────────────────────────────────────
  console.log("2. Old receiver on-chain state");
  const rcvr = new ethers.Contract(oldReceiverAddr, RECEIVER_ABI, provider);
  const [admin, rcvVault, morphoAdapter, wfOwner, wfId, forwarder, chainSel, holdL, evReg, expReg, maxAge] =
    await Promise.all([
      rcvr.admin(), rcvr.vault(), rcvr.morphoAdapter(), rcvr.expectedWorkflowOwner(),
      rcvr.expectedWorkflowId(), rcvr.forwarder(), rcvr.localChainSelector(),
      rcvr.holdLedger(), rcvr.eventRegistry(), rcvr.exposureRegistry(), rcvr.maxReportAge(),
    ]);

  check("vault == MockMorphoVaultV2", rcvVault.toLowerCase() === vaultAddr.toLowerCase(), rcvVault);
  check("morphoAdapter == MorphoSentinelAdapter", morphoAdapter.toLowerCase() === adapterAddr.toLowerCase(), morphoAdapter);
  check("eventRegistry == MorphoDepegEventRegistry", evReg.toLowerCase() === registryAddr.toLowerCase(), evReg);
  check("holdLedger == MorphoHoldLedger", holdL.toLowerCase() === ledgerAddr.toLowerCase(), holdL);
  console.log(`     forwarder:             ${forwarder}`);
  console.log(`     exposureRegistry:      ${expReg}`);
  console.log(`     localChainSelector:    ${chainSel}`);
  console.log(`     maxReportAge:          ${maxAge}s`);
  console.log(`     expectedWorkflowOwner: ${wfOwner} (zero = check disabled)`);
  console.log(`     expectedWorkflowId:    ${wfId} (zero = check disabled)`);
  console.log();

  // ── 3. Adapter receiver ───────────────────────────────────────────────────
  console.log("3. Adapter pointer");
  const adapter = new ethers.Contract(adapterAddr, ADAPTER_ABI, provider);
  const adapterReceiver = await adapter.receiver();
  check("adapter.receiver() == old MorphoCREReceiver", adapterReceiver.toLowerCase() === oldReceiverAddr.toLowerCase(), adapterReceiver);
  console.log();

  // ── 4. Ledger coordinator ─────────────────────────────────────────────────
  console.log("4. Hold ledger coordinator");
  const ledger = new ethers.Contract(ledgerAddr, LEDGER_ABI, provider);
  const coordinator = await ledger.coordinator();
  check("coordinator == old MorphoCREReceiver", coordinator.toLowerCase() === oldReceiverAddr.toLowerCase(), coordinator);
  console.log();

  // ── 5. Active holds ───────────────────────────────────────────────────────
  console.log("5. Active holds on MockMorphoVaultV2");
  const holdCount = await ledger.activeHoldCount(vaultAddr);
  check(
    `activeHoldCount == 0 (required for setMorphoAdapter)`,
    holdCount === 0n,
    `count = ${holdCount}`
  );
  console.log();

  // ── 6. Registry roles ─────────────────────────────────────────────────────
  console.log("6. DepegEventRegistry roles");
  const registry = new ethers.Contract(registryAddr, REGISTRY_ABI, provider);
  const reporterRole = await registry.REPORTER_ROLE();
  const hasReporter = await registry.hasRole(reporterRole, oldReceiverAddr);
  check("old receiver holds REPORTER_ROLE", hasReporter, `role = ${reporterRole.slice(0,10)}…`);
  console.log();

  // ── 7. Active event state ─────────────────────────────────────────────────
  console.log("7. USDC active depeg event");
  const eventId = await registry.getActiveEventId(COIN_USDC);
  if (eventId === ethers.ZeroHash) {
    check("active event exists for USDC", false, "getActiveEventId returned bytes32(0)");
  } else {
    console.log(`     eventId: ${eventId}`);
    const ev = await registry.getDepegEvent(eventId);
    const stateName = STATE_NAMES[ev.state] ?? `unknown(${ev.state})`;
    check(
      `event state == RECOVERY_PENDING (5)`,
      Number(ev.state) === 5,
      `actual = ${ev.state} (${stateName})`
    );
    console.log(`     recoveryInitiatedAt: ${new Date(Number(ev.recoveryInitiatedAt) * 1000).toISOString()}`);
    console.log(`     destinations[0].state: ${ev.destinations[0]?.state} (1=COMPLETE expected)`);
    if (ev.destinations[0] !== undefined) {
      check("destinations[0].state == COMPLETE (1)", Number(ev.destinations[0].state) === 1,
        `actual = ${ev.destinations[0].state}`);
    }
  }

  console.log();
  console.log("══════════════════════════════════════════════════════════");
  if (pass) {
    console.log("RESULT: ALL CHECKS PASSED — safe to proceed with 02-deploy-receiver.mjs");
  } else {
    console.log("RESULT: ONE OR MORE CHECKS FAILED — do not proceed until resolved");
    process.exitCode = 1;
  }
  console.log("══════════════════════════════════════════════════════════");
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
