/**
 * 06-wire-registry-controller.mjs  —  NVDADemoEventRegistry.transferController(NVDADemoReceiver)
 *
 * ONE transaction. Auth: governance = deployer.
 *
 * Effect: grants REPORTER_ROLE, ACTION_ROLE, PAUSE_COORDINATOR_ROLE to NVDADemoReceiver.
 *         Revokes those roles from the deployer.
 *         Deployer keeps GOVERNANCE_ROLE.
 *
 * Run from project root:
 *   node stableguard-cre/scripts/weekend-risk/06-wire-registry-controller.mjs
 */

import { ethers }   from "ethers";
import { fileURLToPath } from "url";
import { dirname, resolve } from "path";
import { RPC, loadEnv, loadWR, guardTarget } from "./_shared.mjs";

const __filename = fileURLToPath(import.meta.url);
const ROOT       = resolve(dirname(__filename), "../../..");

const REGISTRY_ABI = [
  "function REPORTER_ROLE() external view returns (bytes32)",
  "function ACTION_ROLE() external view returns (bytes32)",
  "function PAUSE_COORDINATOR_ROLE() external view returns (bytes32)",
  "function hasRole(bytes32 role, address account) external view returns (bool)",
  "function transferController(address newController) external",
];

async function main() {
  const env = loadEnv(ROOT);
  const pk  = env.CRE_ETH_PRIVATE_KEY;
  if (!pk) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const wr = loadWR(ROOT);
  const registryAddr = wr.contracts.NVDADemoEventRegistry;
  const receiverAddr = wr.contracts.NVDADemoReceiver;

  if (!registryAddr) throw new Error("NVDADemoEventRegistry missing — run 01 first");
  if (!receiverAddr) throw new Error("NVDADemoReceiver missing — run 04 first");

  guardTarget(ROOT, registryAddr, "NVDADemoEventRegistry");
  guardTarget(ROOT, receiverAddr, "NVDADemoReceiver");

  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet   = new ethers.Wallet(pk.startsWith("0x") ? pk : `0x${pk}`, provider);

  console.log("══════════════════════════════════════════════════════════");
  console.log("06-wire-registry-controller");
  console.log("   NVDADemoEventRegistry.transferController(NVDADemoReceiver)");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Caller (governance): ", wallet.address);
  console.log("NVDADemoEventRegistry:", registryAddr);
  console.log("NVDADemoReceiver:     ", receiverAddr);
  console.log();
  console.log("Effect: receiver gets REPORTER+ACTION+PAUSE_COORDINATOR roles.");
  console.log("        Deployer loses those three roles (keeps GOVERNANCE_ROLE).");
  console.log();

  const registry = new ethers.Contract(registryAddr, REGISTRY_ABI, wallet);
  const [reporterRole, actionRole, pauseRole] = await Promise.all([
    registry.REPORTER_ROLE(),
    registry.ACTION_ROLE(),
    registry.PAUSE_COORDINATOR_ROLE(),
  ]);

  console.log("Sending transferController...");
  const tx = await registry.transferController(receiverAddr);
  console.log("Tx hash:", tx.hash);
  await tx.wait();

  const [rOk, aOk, pOk] = await Promise.all([
    registry.hasRole(reporterRole, receiverAddr),
    registry.hasRole(actionRole,   receiverAddr),
    registry.hasRole(pauseRole,    receiverAddr),
  ]);

  console.log();
  console.log(rOk ? "✓" : "✗", "receiver has REPORTER_ROLE");
  console.log(aOk ? "✓" : "✗", "receiver has ACTION_ROLE");
  console.log(pOk ? "✓" : "✗", "receiver has PAUSE_COORDINATOR_ROLE");

  if (!rOk || !aOk || !pOk) { console.error("One or more roles not granted."); process.exitCode = 1; return; }
  console.log();
  console.log("Next: run 07-wire-ledger-coordinator.mjs");
}

main().catch(err => { console.error(err); process.exitCode = 1; });
