/**
 * 03-set-morpho-adapter.mjs  —  Call newReceiver.setMorphoAdapter(adapterAddress).
 *
 * ONE transaction: wires the MorphoSentinelAdapter into the new receiver so the
 * Morpho cap-zeroing path is active.  Must run before the switchover (05/06/07)
 * so the new receiver is fully configured before it starts handling reports.
 *
 * Auth: MockMorphoVaultV2.owner() must == deployer.
 * Guard: reverts ActiveHoldsExist if vault has any active holds — preflight (01)
 *        confirmed activeHoldCount == 0 before you reached this step.
 *
 * Run from project root:
 *   node stableguard-cre/scripts/redeploy-morpho/03-set-morpho-adapter.mjs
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
  "function setMorphoAdapter(address adapter) external",
  "function morphoAdapter() external view returns (address)",
];

async function main() {
  const env  = loadEnv();
  const demo = JSON.parse(readFileSync(join(ROOT, "deployments", "arbitrum-sepolia-demo.json"), "utf8"));
  const v2   = JSON.parse(readFileSync(join(ROOT, "deployments", "arbitrum-sepolia-demo-v2.json"), "utf8"));

  const privateKey = env.CRE_ETH_PRIVATE_KEY;
  if (!privateKey) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet   = new ethers.Wallet(privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`, provider);

  const newReceiverAddr = v2.contracts.MorphoCREReceiver;
  const adapterAddr     = demo.contracts.MorphoSentinelAdapter;

  console.log("══════════════════════════════════════════════════════════");
  console.log("03-set-morpho-adapter — newReceiver.setMorphoAdapter(adapter)");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Caller (must be MockMorphoVaultV2.owner):  ", wallet.address);
  console.log("New MorphoCREReceiver:                     ", newReceiverAddr);
  console.log("MorphoSentinelAdapter:                     ", adapterAddr);
  console.log();

  const receiver = new ethers.Contract(newReceiverAddr, RECEIVER_ABI, wallet);

  const before = await receiver.morphoAdapter();
  console.log("morphoAdapter before:", before, "(expected zero address)");

  console.log("Sending setMorphoAdapter...");
  const tx = await receiver.setMorphoAdapter(adapterAddr);
  console.log("Tx hash:", tx.hash);
  await tx.wait();

  const after = await receiver.morphoAdapter();
  console.log("morphoAdapter after: ", after);

  if (after.toLowerCase() !== adapterAddr.toLowerCase()) {
    throw new Error(`setMorphoAdapter did not take effect: got ${after}`);
  }

  console.log();
  console.log("✓ setMorphoAdapter complete");
  console.log("Next: run 04-set-workflow-guards.mjs");
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
