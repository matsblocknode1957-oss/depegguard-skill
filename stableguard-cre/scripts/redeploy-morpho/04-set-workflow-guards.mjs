/**
 * 04-set-workflow-guards.mjs  —  Copy workflow guards from old receiver to new.
 *
 * Reads expectedWorkflowOwner and expectedWorkflowId from the old MorphoCREReceiver.
 * If non-zero, sets each on the new receiver (requires admin == deployer, which is
 * the case immediately after deploy).
 * If both are zero (the demo case — guards are disabled), prints a note and exits
 * without sending any transaction.
 *
 * Run from project root:
 *   node stableguard-cre/scripts/redeploy-morpho/04-set-workflow-guards.mjs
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

const RECEIVER_ABI = [
  "function expectedWorkflowOwner() external view returns (address)",
  "function expectedWorkflowId() external view returns (bytes32)",
  "function setExpectedWorkflowOwner(address newOwner) external",
  "function setExpectedWorkflowId(bytes32 newId) external",
  "function admin() external view returns (address)",
];

async function main() {
  const env  = loadEnv();
  const demo = JSON.parse(readFileSync(join(ROOT, "deployments", "arbitrum-sepolia-demo.json"), "utf8"));
  const v2   = JSON.parse(readFileSync(join(ROOT, "deployments", "arbitrum-sepolia-demo-v2.json"), "utf8"));

  const privateKey = env.CRE_ETH_PRIVATE_KEY;
  if (!privateKey) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet   = new ethers.Wallet(privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`, provider);

  const oldReceiverAddr = demo.contracts.MorphoCREReceiver;
  const newReceiverAddr = v2.contracts.MorphoCREReceiver;

  console.log("══════════════════════════════════════════════════════════");
  console.log("04-set-workflow-guards — copy workflow guards to new receiver");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Deployer (new receiver admin): ", wallet.address);
  console.log("Old MorphoCREReceiver:         ", oldReceiverAddr);
  console.log("New MorphoCREReceiver:         ", newReceiverAddr);
  console.log();

  const oldRcvr = new ethers.Contract(oldReceiverAddr, RECEIVER_ABI, provider);
  const newRcvr = new ethers.Contract(newReceiverAddr, RECEIVER_ABI, wallet);

  const [wfOwner, wfId] = await Promise.all([
    oldRcvr.expectedWorkflowOwner(),
    oldRcvr.expectedWorkflowId(),
  ]);

  console.log("Old receiver expectedWorkflowOwner:", wfOwner);
  console.log("Old receiver expectedWorkflowId:   ", wfId);
  console.log();

  const ownerIsZero = wfOwner === ethers.ZeroAddress;
  const idIsZero    = wfId === ethers.ZeroHash;

  if (ownerIsZero && idIsZero) {
    console.log("Both guards are zero (workflow checks disabled on old receiver).");
    console.log("No transaction needed — new receiver also starts with zero guards.");
    console.log();
    console.log("✓ 04-set-workflow-guards complete (no-op)");
    console.log("Next: run 05-adapter-set-receiver.mjs");
    return;
  }

  if (!ownerIsZero) {
    console.log("Setting expectedWorkflowOwner on new receiver...");
    const tx1 = await newRcvr.setExpectedWorkflowOwner(wfOwner);
    console.log("Tx hash:", tx1.hash);
    await tx1.wait();
    console.log("✓ setExpectedWorkflowOwner done");
  }

  if (!idIsZero) {
    console.log("Setting expectedWorkflowId on new receiver...");
    const tx2 = await newRcvr.setExpectedWorkflowId(wfId);
    console.log("Tx hash:", tx2.hash);
    await tx2.wait();
    console.log("✓ setExpectedWorkflowId done");
  }

  console.log();
  console.log("✓ 04-set-workflow-guards complete");
  console.log("Next: run 05-adapter-set-receiver.mjs");
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
