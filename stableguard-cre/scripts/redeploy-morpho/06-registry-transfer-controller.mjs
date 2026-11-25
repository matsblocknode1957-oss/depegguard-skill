/**
 * 06-registry-transfer-controller.mjs  —  Grant operational roles to new receiver.
 *
 * ONE transaction: calls MorphoDepegEventRegistry.transferController(newReceiver),
 * which grants REPORTER_ROLE, ACTION_ROLE, and PAUSE_COORDINATOR_ROLE to the new
 * receiver.  The old receiver's roles are NOT revoked by this call — the RUNBOOK
 * covers revoking them afterward.
 *
 * After this step the new receiver can drive the DepegEventRegistry state machine
 * (processReport, initiateProtection, destinationCallback, finalizeRecovery).
 *
 * Auth: deployer must hold GOVERNANCE_ROLE on MorphoDepegEventRegistry.
 *
 * Run from project root:
 *   node stableguard-cre/scripts/redeploy-morpho/06-registry-transfer-controller.mjs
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
  "function transferController(address newReceiver) external",
  "function REPORTER_ROLE() external view returns (bytes32)",
  "function hasRole(bytes32 role, address account) external view returns (bool)",
  "function GOVERNANCE_ROLE() external view returns (bytes32)",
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
  const newReceiverAddr = v2.contracts.MorphoCREReceiver;

  console.log("══════════════════════════════════════════════════════════");
  console.log("06-registry-transfer-controller — grant roles to new receiver");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Caller (must hold GOVERNANCE_ROLE on registry): ", wallet.address);
  console.log("MorphoDepegEventRegistry:                       ", registryAddr);
  console.log("New MorphoCREReceiver:                          ", newReceiverAddr);
  console.log();

  const registry = new ethers.Contract(registryAddr, REGISTRY_ABI, wallet);

  // Confirm caller holds GOVERNANCE_ROLE
  const govRole     = await registry.GOVERNANCE_ROLE();
  const hasGov      = await registry.hasRole(govRole, wallet.address);
  const reporterRole = await registry.REPORTER_ROLE();
  const newHasRole  = await registry.hasRole(reporterRole, newReceiverAddr);

  if (!hasGov) {
    throw new Error(`Caller ${wallet.address} does not hold GOVERNANCE_ROLE on registry.`);
  }
  console.log("✓ Caller holds GOVERNANCE_ROLE");
  console.log("  New receiver REPORTER_ROLE before:", newHasRole, "(expected false)");
  console.log();

  console.log("Sending transferController(newReceiver)...");
  const tx = await registry.transferController(newReceiverAddr);
  console.log("Tx hash:", tx.hash);
  await tx.wait();

  const newHasRoleAfter = await registry.hasRole(reporterRole, newReceiverAddr);
  if (!newHasRoleAfter) {
    throw new Error("New receiver does not have REPORTER_ROLE after transferController — unexpected");
  }

  console.log("  New receiver REPORTER_ROLE after: ", newHasRoleAfter, "(expected true)");
  console.log();
  console.log("✓ New receiver now holds REPORTER_ROLE + ACTION_ROLE + PAUSE_COORDINATOR_ROLE");
  console.log("  NOTE: old receiver roles are NOT revoked. See RUNBOOK.md §post-deploy.");
  console.log("Next: run 07-ledger-force-transfer-coordinator.mjs");
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
