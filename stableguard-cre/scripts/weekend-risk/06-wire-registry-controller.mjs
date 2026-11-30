/**
 * 06-wire-registry-controller.mjs  —  NVDADemoEventRegistry.transferController(NVDADemoReceiver)
 *
 * ONE transaction. Auth: governance = deployer.
 *
 * Effect: grants REPORTER_ROLE, ACTION_ROLE, PAUSE_COORDINATOR_ROLE to NVDADemoReceiver
 *         (transferController), then revokes each of those three roles from the deployer
 *         (3 × revokeRole). Deployer keeps GOVERNANCE_ROLE.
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
  "function GOVERNANCE_ROLE() external view returns (bytes32)",
  "function hasRole(bytes32 role, address account) external view returns (bool)",
  "function transferController(address newController) external",
  "function revokeRole(bytes32 role, address account) external",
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
  console.log("        Deployer has those three roles revoked (keeps GOVERNANCE_ROLE).");
  console.log();

  const deployerAddr = wallet.address;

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

  // Revoke the three operational roles from the deployer — transferController only
  // adds roles to the receiver; it never removes them from the previous holder.
  console.log();
  console.log("Revoking deployer operational roles...");
  const OPERATIONAL = [
    { name: "REPORTER_ROLE",          hash: reporterRole },
    { name: "ACTION_ROLE",            hash: actionRole   },
    { name: "PAUSE_COORDINATOR_ROLE", hash: pauseRole    },
  ];
  for (const role of OPERATIONAL) {
    const has = await registry.hasRole(role.hash, deployerAddr);
    if (!has) { console.log("  skip (not held):", role.name); continue; }
    process.stdout.write(`  revokeRole(${role.name})... `);
    const rtx = await registry.revokeRole(role.hash, deployerAddr);
    process.stdout.write(`tx: ${rtx.hash}  `);
    await rtx.wait();
    console.log("confirmed.");
  }

  // Post-revoke verification
  const [rDep, aDep, pDep] = await Promise.all([
    registry.hasRole(reporterRole, deployerAddr),
    registry.hasRole(actionRole,   deployerAddr),
    registry.hasRole(pauseRole,    deployerAddr),
  ]);
  console.log();
  console.log(!rDep ? "✓" : "✗", "deployer does NOT have REPORTER_ROLE");
  console.log(!aDep ? "✓" : "✗", "deployer does NOT have ACTION_ROLE");
  console.log(!pDep ? "✓" : "✗", "deployer does NOT have PAUSE_COORDINATOR_ROLE");

  if (rDep || aDep || pDep) { console.error("Revoke verification failed."); process.exitCode = 1; return; }
  console.log();
  console.log("Next: run 07-wire-ledger-coordinator.mjs");
}

main().catch(err => { console.error(err); process.exitCode = 1; });
