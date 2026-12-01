/**
 * 10-revoke-deployer-roles.mjs  —  Revoke leftover deployer roles from MorphoDepegEventRegistry.
 *
 * Removes REPORTER_ROLE, ACTION_ROLE, and PAUSE_COORDINATOR_ROLE from the deployer wallet
 * on MorphoDepegEventRegistry.  GOVERNANCE_ROLE is intentionally left untouched — it is
 * the authority required to call revokeRole and must remain.
 *
 * Safety:
 *   • Hard guard: refuses to run against any registry address other than the one below.
 *   • Read-only pre-flight: confirms the current MorphoCREReceiver already holds all
 *     three roles before revoking any of them from the deployer.  If the receiver is
 *     missing any role the script aborts without sending a single transaction.
 *   • Per-role before/after checks: each revokeRole tx is verified on-chain.
 *
 * Run from project root:
 *   node stableguard-cre/scripts/redeploy-morpho/10-revoke-deployer-roles.mjs
 */

import { ethers } from "ethers";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join, resolve } from "path";

const __filename = fileURLToPath(import.meta.url);
const __dir     = dirname(__filename);
const ROOT      = resolve(__dir, "../../..");

// Hard-coded guard — refuse any other registry address.
const REGISTRY_GUARD = "0x7fC227856Ca02DF2B27aAAab2e709104e6b18385";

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
  "function REPORTER_ROLE()          external view returns (bytes32)",
  "function ACTION_ROLE()            external view returns (bytes32)",
  "function PAUSE_COORDINATOR_ROLE() external view returns (bytes32)",
  "function GOVERNANCE_ROLE()        external view returns (bytes32)",
  "function hasRole(bytes32 role, address account) external view returns (bool)",
  "function revokeRole(bytes32 role, address account) external",
];

async function main() {
  const env  = loadEnv();
  const demo = JSON.parse(readFileSync(join(ROOT, "deployments", "arbitrum-sepolia-demo.json"), "utf8"));

  const privateKey    = env.CRE_ETH_PRIVATE_KEY;
  if (!privateKey) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const provider      = new ethers.JsonRpcProvider(RPC);
  const wallet        = new ethers.Wallet(
    privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`,
    provider
  );
  const deployer      = wallet.address;

  const registryAddr  = demo.contracts.MorphoDepegEventRegistry;
  const receiverAddr  = demo.contracts.MorphoCREReceiver;

  // ── Hard guard ────────────────────────────────────────────────────────────
  if (registryAddr.toLowerCase() !== REGISTRY_GUARD.toLowerCase()) {
    throw new Error(
      `ABORT: registry address in deployment JSON is ${registryAddr}, ` +
      `expected ${REGISTRY_GUARD}.  Refusing to run against an unexpected contract.`
    );
  }

  console.log("══════════════════════════════════════════════════════════");
  console.log("10-revoke-deployer-roles — revoke leftover deployer roles");
  console.log("══════════════════════════════════════════════════════════");
  console.log("MorphoDepegEventRegistry:", registryAddr);
  console.log("MorphoCREReceiver (must have all roles before revoke):", receiverAddr);
  console.log("Deployer (target of revoke):", deployer);
  console.log();

  const registry = new ethers.Contract(registryAddr, REGISTRY_ABI, wallet);

  const [reporterRole, actionRole, pauseRole] = await Promise.all([
    registry.REPORTER_ROLE(),
    registry.ACTION_ROLE(),
    registry.PAUSE_COORDINATOR_ROLE(),
  ]);

  const ROLES = [
    { name: "REPORTER_ROLE",          id: reporterRole },
    { name: "ACTION_ROLE",            id: actionRole   },
    { name: "PAUSE_COORDINATOR_ROLE", id: pauseRole    },
  ];

  // ── Read-only pre-flight: receiver must hold all three roles ──────────────
  console.log("── Pre-flight: confirming receiver holds all three roles ──────");
  const receiverChecks = await Promise.all(
    ROLES.map(r => registry.hasRole(r.id, receiverAddr))
  );
  const missing = ROLES.filter((_, i) => !receiverChecks[i]);
  if (missing.length > 0) {
    const names = missing.map(r => r.name).join(", ");
    throw new Error(
      `ABORT: MorphoCREReceiver is missing ${names} on the registry.\n` +
      `Revoking the deployer's roles would leave the registry with no active holder.\n` +
      `Grant the missing roles to the receiver first, then re-run this script.`
    );
  }
  for (let i = 0; i < ROLES.length; i++) {
    console.log(`  ✓  receiver has ${ROLES[i].name}`);
  }
  console.log();

  // ── Per-role revoke ────────────────────────────────────────────────────────
  const deployerBefore = await Promise.all(
    ROLES.map(r => registry.hasRole(r.id, deployer))
  );

  let revoked = 0;
  for (let i = 0; i < ROLES.length; i++) {
    const { name, id } = ROLES[i];
    if (!deployerBefore[i]) {
      console.log(`  –  deployer does not have ${name} — already revoked or never granted`);
      continue;
    }

    console.log(`── revokeRole(${name}, deployer) ───────────────────────────`);
    console.log(`   before: deployer has ${name} = true`);

    const tx = await registry.revokeRole(id, deployer);
    console.log(`   tx:     ${tx.hash}`);
    await tx.wait();

    const stillHas = await registry.hasRole(id, deployer);
    if (stillHas) {
      throw new Error(`revokeRole did not take effect — deployer still has ${name}`);
    }
    console.log(`   after:  deployer has ${name} = false  ✓`);
    console.log();
    revoked++;
  }

  // ── Summary ───────────────────────────────────────────────────────────────
  console.log("══════════════════════════════════════════════════════════");
  if (revoked === 0) {
    console.log("All three roles were already absent from the deployer — nothing to do.");
  } else {
    console.log(`Revoked ${revoked} role(s) from deployer.`);
  }
  console.log("GOVERNANCE_ROLE was not touched (intentional — authority for revokeRole).");
  console.log("══════════════════════════════════════════════════════════");
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
