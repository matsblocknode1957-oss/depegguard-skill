/**
 * 07b-revoke-old-receiver.mjs  —  Revoke REPORTER_ROLE from old MorphoCREReceiver.
 *
 * ONE transaction: revokeRole(REPORTER_ROLE, oldReceiver) on MorphoDepegEventRegistry.
 *
 * Pre-condition check: refuses to run unless step 06 is complete (new receiver already
 * holds REPORTER_ROLE).  Revoking the old receiver's role before granting the new
 * receiver's role would leave the event registry with no active reporter.
 *
 * Run after 07-ledger-force-transfer-coordinator.mjs.
 * Follow with 07c-revoke-old-receiver.mjs (ACTION_ROLE).
 *
 * Auth: deployer must hold GOVERNANCE_ROLE on MorphoDepegEventRegistry.
 *
 * Run from project root:
 *   node stableguard-cre/scripts/redeploy-morpho/07b-revoke-old-receiver.mjs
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

const REGISTRY_ABI = [
  "function REPORTER_ROLE() external view returns (bytes32)",
  "function hasRole(bytes32 role, address account) external view returns (bool)",
  "function revokeRole(bytes32 role, address account) external",
];

async function main() {
  const env  = loadEnv();
  const demo = JSON.parse(readFileSync(join(ROOT, "deployments", "arbitrum-sepolia-demo.json"), "utf8"));
  const v2   = JSON.parse(readFileSync(join(ROOT, "deployments", "arbitrum-sepolia-demo-v2.json"), "utf8"));

  const privateKey = env.CRE_ETH_PRIVATE_KEY;
  if (!privateKey) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet   = new ethers.Wallet(privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`, provider);

  const registryAddr    = demo.contracts.MorphoDepegEventRegistry;
  const oldReceiverAddr = demo.contracts.MorphoCREReceiver;
  const newReceiverAddr = v2.contracts.MorphoCREReceiver;

  console.log("══════════════════════════════════════════════════════════");
  console.log("07b-revoke-old-receiver — revokeRole(REPORTER_ROLE, oldReceiver)");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Caller (must hold GOVERNANCE_ROLE): ", wallet.address);
  console.log("MorphoDepegEventRegistry:           ", registryAddr);
  console.log("Old receiver (target):              ", oldReceiverAddr);
  console.log("New receiver (pre-condition check): ", newReceiverAddr);
  console.log();

  const registry = new ethers.Contract(registryAddr, REGISTRY_ABI, wallet);
  const reporterRole = await registry.REPORTER_ROLE();

  // ── Pre-condition: step 06 must be done ──────────────────────────────────
  const newHasRole = await registry.hasRole(reporterRole, newReceiverAddr);
  if (!newHasRole) {
    throw new Error(
      "ABORT: new receiver does not hold REPORTER_ROLE.\n" +
      "Run 06-registry-transfer-controller.mjs first."
    );
  }
  console.log("✓ Pre-condition: new receiver holds REPORTER_ROLE (step 06 done)");

  const oldHasBefore = await registry.hasRole(reporterRole, oldReceiverAddr);
  if (!oldHasBefore) {
    console.log("Old receiver does not hold REPORTER_ROLE — already revoked or never granted.");
    console.log("✓ 07b is a no-op — proceed to 07c-revoke-old-receiver.mjs");
    return;
  }
  console.log("Old receiver has REPORTER_ROLE before revoke: true");
  console.log();

  console.log("Sending revokeRole(REPORTER_ROLE, oldReceiver)...");
  const tx = await registry.revokeRole(reporterRole, oldReceiverAddr);
  console.log("Tx hash:", tx.hash);
  await tx.wait();

  const oldHasAfter = await registry.hasRole(reporterRole, oldReceiverAddr);
  if (oldHasAfter) {
    throw new Error("revokeRole did not take effect — old receiver still has REPORTER_ROLE");
  }

  console.log("Old receiver has REPORTER_ROLE after revoke: false");
  console.log();
  console.log("✓ REPORTER_ROLE revoked from old receiver");
  console.log("Next: run 07c-revoke-old-receiver.mjs (ACTION_ROLE)");
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
