/**
 * 07-ledger-force-transfer-coordinator.mjs  —  Transfer coordinator to new receiver.
 *
 * ONE transaction: calls MorphoHoldLedger.forceTransferCoordinator(newReceiver).
 * Uses the governance emergency path because the current coordinator is the old
 * receiver contract, which cannot call transferCoordinator() itself.
 *
 * After this step only the new receiver can acquire and release holds on
 * MockMorphoVaultV2.  The old receiver becomes unable to interact with the ledger.
 *
 * Auth: deployer must be MorphoHoldLedger.governance().
 *
 * Run from project root:
 *   node stableguard-cre/scripts/redeploy-morpho/07-ledger-force-transfer-coordinator.mjs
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

const LEDGER_ABI = [
  "function forceTransferCoordinator(address newCoordinator) external",
  "function coordinator() external view returns (address)",
  "function governance() external view returns (address)",
];

async function main() {
  const env  = loadEnv();
  const demo = JSON.parse(readFileSync(join(ROOT, "deployments", "arbitrum-sepolia-demo.json"), "utf8"));
  const v2   = JSON.parse(readFileSync(join(ROOT, "deployments", "arbitrum-sepolia-demo-v2.json"), "utf8"));

  const privateKey = env.CRE_ETH_PRIVATE_KEY;
  if (!privateKey) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet   = new ethers.Wallet(privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`, provider);

  const ledgerAddr      = demo.contracts.MorphoHoldLedger;
  const oldReceiverAddr = demo.contracts.MorphoCREReceiver;
  const newReceiverAddr = v2.contracts.MorphoCREReceiver;

  console.log("══════════════════════════════════════════════════════════");
  console.log("07-ledger-force-transfer-coordinator — governance emergency transfer");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Caller (must be MorphoHoldLedger.governance): ", wallet.address);
  console.log("MorphoHoldLedger:                             ", ledgerAddr);
  console.log("Old coordinator (old MorphoCREReceiver):      ", oldReceiverAddr);
  console.log("New coordinator (new MorphoCREReceiver):      ", newReceiverAddr);
  console.log();

  const ledger = new ethers.Contract(ledgerAddr, LEDGER_ABI, wallet);

  const [governance, coordinator] = await Promise.all([
    ledger.governance(),
    ledger.coordinator(),
  ]);

  if (governance.toLowerCase() !== wallet.address.toLowerCase()) {
    throw new Error(`Caller ${wallet.address} is not the ledger governance (${governance}).`);
  }
  console.log("✓ Caller is governance");
  console.log("  Current coordinator:", coordinator);
  if (coordinator.toLowerCase() !== oldReceiverAddr.toLowerCase()) {
    console.warn(`WARNING: current coordinator is ${coordinator}, expected ${oldReceiverAddr}`);
    console.warn("Proceeding — governance emergency path does not require caller == coordinator.");
  }
  console.log();

  console.log("Sending forceTransferCoordinator(newReceiver)...");
  const tx = await ledger.forceTransferCoordinator(newReceiverAddr);
  console.log("Tx hash:", tx.hash);
  await tx.wait();

  const newCoordinator = await ledger.coordinator();
  if (newCoordinator.toLowerCase() !== newReceiverAddr.toLowerCase()) {
    throw new Error(`Coordinator not updated: got ${newCoordinator}`);
  }

  console.log("  New coordinator:", newCoordinator);
  console.log();
  console.log("✓ MorphoHoldLedger coordinator is now the new receiver");
  console.log("Next: run 08-verify.mjs");
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
