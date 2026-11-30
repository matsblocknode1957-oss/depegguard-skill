/**
 * 07-wire-ledger-coordinator.mjs  —  NVDADemoHoldLedger.transferCoordinator(NVDADemoReceiver)
 *
 * ONE transaction. Auth: msg.sender must be current coordinator = deployer.
 *
 * Run from project root:
 *   node stableguard-cre/scripts/weekend-risk/07-wire-ledger-coordinator.mjs
 */

import { ethers }   from "ethers";
import { fileURLToPath } from "url";
import { dirname, resolve } from "path";
import { RPC, loadEnv, loadWR, guardTarget } from "./_shared.mjs";

const __filename = fileURLToPath(import.meta.url);
const ROOT       = resolve(dirname(__filename), "../../..");

const LEDGER_ABI = [
  "function coordinator() external view returns (address)",
  "function transferCoordinator(address newCoordinator) external",
];

async function main() {
  const env = loadEnv(ROOT);
  const pk  = env.CRE_ETH_PRIVATE_KEY;
  if (!pk) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const wr = loadWR(ROOT);
  const holdLedgerAddr = wr.contracts.NVDADemoHoldLedger;
  const receiverAddr   = wr.contracts.NVDADemoReceiver;

  if (!holdLedgerAddr) throw new Error("NVDADemoHoldLedger missing — run 02 first");
  if (!receiverAddr)   throw new Error("NVDADemoReceiver missing — run 04 first");

  guardTarget(ROOT, holdLedgerAddr, "NVDADemoHoldLedger");
  guardTarget(ROOT, receiverAddr,   "NVDADemoReceiver");

  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet   = new ethers.Wallet(pk.startsWith("0x") ? pk : `0x${pk}`, provider);

  console.log("══════════════════════════════════════════════════════════");
  console.log("07-wire-ledger-coordinator");
  console.log("   NVDADemoHoldLedger.transferCoordinator(NVDADemoReceiver)");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Caller (current coordinator):", wallet.address);
  console.log("NVDADemoHoldLedger:          ", holdLedgerAddr);
  console.log("NVDADemoReceiver:            ", receiverAddr);
  console.log();

  const ledger = new ethers.Contract(holdLedgerAddr, LEDGER_ABI, wallet);

  const before = await ledger.coordinator();
  console.log("coordinator before:", before);
  if (before.toLowerCase() !== wallet.address.toLowerCase()) {
    console.error(`ABORT: current coordinator (${before}) is not the deployer wallet.`);
    process.exitCode = 1;
    return;
  }

  console.log("Sending transferCoordinator...");
  const tx = await ledger.transferCoordinator(receiverAddr);
  console.log("Tx hash:", tx.hash);
  await tx.wait();

  const after = await ledger.coordinator();
  const ok    = after.toLowerCase() === receiverAddr.toLowerCase();
  console.log();
  console.log(ok ? "✓" : "✗", "coordinator after:", after);
  if (!ok) { console.error("MISMATCH — expected", receiverAddr); process.exitCode = 1; return; }
  console.log();
  console.log("Next: run 08-wire-vault-role.mjs");
}

main().catch(err => { console.error(err); process.exitCode = 1; });
