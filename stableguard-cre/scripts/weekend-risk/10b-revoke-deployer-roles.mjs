/**
 * 10b-revoke-deployer-roles.mjs  —  Revoke leftover deployer operational roles
 *                                   on NVDADemoEventRegistry.
 *
 * The constructor grants REPORTER+ACTION+KEEPER+PAUSE_COORDINATOR to the initial
 * governance address (deployer). transferController (step 06) grants them to the
 * receiver but does NOT revoke from the deployer — this script closes that gap.
 *
 * ONE tx per leftover role; roles the deployer no longer holds are skipped.
 * Deployer retains GOVERNANCE_ROLE throughout.
 * Auth: governance = deployer.
 *
 * Guard: aborts if the registry address appears in the existing protected stack
 *        (arbitrum-sepolia.json + demo.json + demo-v2.json). This script is
 *        strictly NVDADemoEventRegistry-only.
 *
 * Run from project root:
 *   node stableguard-cre/scripts/weekend-risk/10b-revoke-deployer-roles.mjs
 */

import { ethers }        from "ethers";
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
  "function revokeRole(bytes32 role, address account) external",
];

async function main() {
  const env = loadEnv(ROOT);
  const pk  = env.CRE_ETH_PRIVATE_KEY;
  if (!pk) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const wr           = loadWR(ROOT);
  const registryAddr = wr.contracts.NVDADemoEventRegistry;
  const deployerAddr = wr.deployer;

  if (!registryAddr) throw new Error("NVDADemoEventRegistry missing — run 01 first");

  // Guard: refuse if registry matches any address from the existing protected stacks.
  guardTarget(ROOT, registryAddr, "NVDADemoEventRegistry");

  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet   = new ethers.Wallet(pk.startsWith("0x") ? pk : `0x${pk}`, provider);

  if (wallet.address.toLowerCase() !== deployerAddr.toLowerCase()) {
    throw new Error(`Key mismatch: wallet=${wallet.address}, expected deployer=${deployerAddr}`);
  }

  console.log("══════════════════════════════════════════════════════════");
  console.log("10b-revoke-deployer-roles");
  console.log("   Revoke leftover deployer operational roles on NVDADemoEventRegistry");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Caller (governance): ", wallet.address);
  console.log("NVDADemoEventRegistry:", registryAddr);
  console.log();

  const registry = new ethers.Contract(registryAddr, REGISTRY_ABI, wallet);
  const [reporterRole, actionRole, pauseRole, govRole] = await Promise.all([
    registry.REPORTER_ROLE(),
    registry.ACTION_ROLE(),
    registry.PAUSE_COORDINATOR_ROLE(),
    registry.GOVERNANCE_ROLE(),
  ]);

  const OPERATIONAL = [
    { name: "REPORTER_ROLE",          hash: reporterRole },
    { name: "ACTION_ROLE",            hash: actionRole   },
    { name: "PAUSE_COORDINATOR_ROLE", hash: pauseRole    },
  ];

  console.log("── Before ─────────────────────────────────────────────────");
  const before = await Promise.all(
    OPERATIONAL.map(r => registry.hasRole(r.hash, deployerAddr))
  );
  for (let i = 0; i < OPERATIONAL.length; i++) {
    console.log(`  ${before[i] ? "YES" : " no"}  deployer has ${OPERATIONAL[i].name}`);
  }
  const govBefore = await registry.hasRole(govRole, deployerAddr);
  console.log(`  ${govBefore ? "YES" : " no"}  deployer has GOVERNANCE_ROLE (always kept)`);
  console.log();

  const toRevoke = OPERATIONAL.filter((_, i) => before[i]);
  if (toRevoke.length === 0) {
    console.log("Nothing to revoke — deployer already holds no operational roles.");
    return;
  }

  console.log("── Revoking ───────────────────────────────────────────────");
  for (const role of toRevoke) {
    process.stdout.write(`  revokeRole(${role.name}, deployer)... `);
    const tx = await registry.revokeRole(role.hash, deployerAddr);
    process.stdout.write(`tx: ${tx.hash}  `);
    await tx.wait();
    console.log("confirmed.");
  }
  console.log();

  console.log("── After ──────────────────────────────────────────────────");
  const after = await Promise.all(
    OPERATIONAL.map(r => registry.hasRole(r.hash, deployerAddr))
  );
  let pass = true;
  for (let i = 0; i < OPERATIONAL.length; i++) {
    const ok = !after[i];
    console.log(`  ${ok ? "✓" : "✗"}  deployer does NOT have ${OPERATIONAL[i].name}`);
    if (!ok) pass = false;
  }
  const govAfter = await registry.hasRole(govRole, deployerAddr);
  const govOk = govAfter;
  console.log(`  ${govOk ? "✓" : "✗"}  deployer still has GOVERNANCE_ROLE`);
  if (!govOk) pass = false;
  console.log();

  if (!pass) {
    console.error("One or more post-revoke checks failed.");
    process.exitCode = 1;
    return;
  }
  console.log("All deployer operational roles revoked. GOVERNANCE_ROLE retained.");
  console.log("Next: run 11-verify.mjs");
}

main().catch(err => { console.error(err); process.exitCode = 1; });
