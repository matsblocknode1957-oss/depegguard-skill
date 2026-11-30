/**
 * 05-wire-registry-holdledger.mjs  —  NVDADemoEventRegistry.setHoldLedger(NVDADemoHoldLedger)
 *
 * ONE transaction. Auth: NVDADemoEventRegistry governance = deployer.
 *
 * Run from project root:
 *   node stableguard-cre/scripts/weekend-risk/05-wire-registry-holdledger.mjs
 */

import { ethers }   from "ethers";
import { fileURLToPath } from "url";
import { dirname, resolve } from "path";
import { RPC, loadEnv, loadWR, guardTarget } from "./_shared.mjs";

const __filename = fileURLToPath(import.meta.url);
const ROOT       = resolve(dirname(__filename), "../../..");

const REGISTRY_ABI = [
  "function holdLedger() external view returns (address)",
  "function setHoldLedger(address ledger) external",
];

async function main() {
  const env = loadEnv(ROOT);
  const pk  = env.CRE_ETH_PRIVATE_KEY;
  if (!pk) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const wr = loadWR(ROOT);
  const registryAddr   = wr.contracts.NVDADemoEventRegistry;
  const holdLedgerAddr = wr.contracts.NVDADemoHoldLedger;

  if (!registryAddr)   throw new Error("NVDADemoEventRegistry missing — run 01 first");
  if (!holdLedgerAddr) throw new Error("NVDADemoHoldLedger missing — run 02 first");

  guardTarget(ROOT, registryAddr,   "NVDADemoEventRegistry");
  guardTarget(ROOT, holdLedgerAddr, "NVDADemoHoldLedger");

  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet   = new ethers.Wallet(pk.startsWith("0x") ? pk : `0x${pk}`, provider);

  console.log("══════════════════════════════════════════════════════════");
  console.log("05-wire-registry-holdledger");
  console.log("   NVDADemoEventRegistry.setHoldLedger(NVDADemoHoldLedger)");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Caller (governance):    ", wallet.address);
  console.log("NVDADemoEventRegistry:  ", registryAddr);
  console.log("NVDADemoHoldLedger:     ", holdLedgerAddr);
  console.log();

  const registry = new ethers.Contract(registryAddr, REGISTRY_ABI, wallet);

  const before = await registry.holdLedger();
  console.log("holdLedger before:", before);

  console.log("Sending setHoldLedger...");
  const tx = await registry.setHoldLedger(holdLedgerAddr);
  console.log("Tx hash:", tx.hash);
  await tx.wait();

  const after = await registry.holdLedger();
  const ok = after.toLowerCase() === holdLedgerAddr.toLowerCase();
  console.log();
  console.log(ok ? "✓" : "✗", "holdLedger after:", after);
  if (!ok) { console.error("MISMATCH — expected", holdLedgerAddr); process.exitCode = 1; return; }
  console.log();
  console.log("Next: run 06-wire-registry-controller.mjs");
}

main().catch(err => { console.error(err); process.exitCode = 1; });
