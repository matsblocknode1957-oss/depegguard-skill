/**
 * 05-adapter-set-receiver.mjs  —  Call adapter.setReceiver(newReceiver).
 *
 * ONE transaction: points MorphoSentinelAdapter at the new MorphoCREReceiver.
 * After this call, the adapter will only accept onDepeg / onRecovery calls from
 * the new receiver; the old receiver can no longer drive the adapter.
 *
 * Auth: MockMorphoVaultV2.owner() must == deployer.
 *
 * Run from project root:
 *   node stableguard-cre/scripts/redeploy-morpho/05-adapter-set-receiver.mjs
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

const ADAPTER_ABI = [
  "function setReceiver(address newReceiver) external",
  "function receiver() external view returns (address)",
];

async function main() {
  const env  = loadEnv();
  const demo = JSON.parse(readFileSync(join(ROOT, "deployments", "arbitrum-sepolia-demo.json"), "utf8"));
  const v2   = JSON.parse(readFileSync(join(ROOT, "deployments", "arbitrum-sepolia-demo-v2.json"), "utf8"));

  const privateKey = env.CRE_ETH_PRIVATE_KEY;
  if (!privateKey) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet   = new ethers.Wallet(privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`, provider);

  const adapterAddr     = demo.contracts.MorphoSentinelAdapter;
  const oldReceiverAddr = demo.contracts.MorphoCREReceiver;
  const newReceiverAddr = v2.contracts.MorphoCREReceiver;

  console.log("══════════════════════════════════════════════════════════");
  console.log("05-adapter-set-receiver — adapter.setReceiver(newReceiver)");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Caller (must be MockMorphoVaultV2.owner): ", wallet.address);
  console.log("MorphoSentinelAdapter:                    ", adapterAddr);
  console.log("Old MorphoCREReceiver:                    ", oldReceiverAddr);
  console.log("New MorphoCREReceiver:                    ", newReceiverAddr);
  console.log();

  const adapter = new ethers.Contract(adapterAddr, ADAPTER_ABI, wallet);

  const before = await adapter.receiver();
  if (before.toLowerCase() !== oldReceiverAddr.toLowerCase()) {
    console.warn(`WARNING: adapter.receiver() is ${before}, expected old receiver ${oldReceiverAddr}`);
    console.warn("Proceeding anyway — this may indicate 05 was already run.");
  } else {
    console.log("adapter.receiver() before:", before, "(correct — old receiver)");
  }

  console.log("Sending adapter.setReceiver(newReceiver)...");
  const tx = await adapter.setReceiver(newReceiverAddr);
  console.log("Tx hash:", tx.hash);
  await tx.wait();

  const after = await adapter.receiver();
  console.log("adapter.receiver() after: ", after);

  if (after.toLowerCase() !== newReceiverAddr.toLowerCase()) {
    throw new Error(`setReceiver did not take effect: got ${after}`);
  }

  console.log();
  console.log("✓ adapter now points to new receiver");
  console.log("Next: run 06-registry-transfer-controller.mjs");
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
