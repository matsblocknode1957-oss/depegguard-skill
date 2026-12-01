/**
 * chain-check-deployer-roles.mjs  —  Read-only: check deployer roles on existing registries.
 *
 * Checks whether deployer 0x770825801589815E4B558844199feb878B3d1561 still holds
 * REPORTER_ROLE, ACTION_ROLE, PAUSE_COORDINATOR_ROLE, or GOVERNANCE_ROLE on:
 *   - DepegEventRegistry        0xFd7B8e800b7e550422661feDaCb43fE19F705DaF  (arbitrum-sepolia.json)
 *   - MorphoDepegEventRegistry  0x7fC227856Ca02DF2B27aAAab2e709104e6b18385  (arbitrum-sepolia-demo.json)
 *
 * No .env, no wallet, no transactions.
 *
 * Run from project root:
 *   node scripts/chain-check-deployer-roles.mjs
 */

import { ethers } from "ethers";

const RPC      = "https://sepolia-rollup.arbitrum.io/rpc";
const DEPLOYER = "0x770825801589815E4B558844199feb878B3d1561";

const TARGETS = [
  { label: "DepegEventRegistry",       addr: "0xFd7B8e800b7e550422661feDaCb43fE19F705DaF" },
  { label: "MorphoDepegEventRegistry", addr: "0x7fC227856Ca02DF2B27aAAab2e709104e6b18385" },
];

const REGISTRY_ABI = [
  "function REPORTER_ROLE() external view returns (bytes32)",
  "function ACTION_ROLE() external view returns (bytes32)",
  "function PAUSE_COORDINATOR_ROLE() external view returns (bytes32)",
  "function GOVERNANCE_ROLE() external view returns (bytes32)",
  "function hasRole(bytes32 role, address account) external view returns (bool)",
];

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC);

  console.log("══════════════════════════════════════════════════════════");
  console.log("chain-check-deployer-roles — read-only");
  console.log("Deployer:", DEPLOYER);
  console.log("══════════════════════════════════════════════════════════");
  console.log();

  for (const { label, addr } of TARGETS) {
    console.log(`${label}: ${addr}`);
    const reg = new ethers.Contract(addr, REGISTRY_ABI, provider);

    const [reporterRole, actionRole, pauseRole, govRole] = await Promise.all([
      reg.REPORTER_ROLE(),
      reg.ACTION_ROLE(),
      reg.PAUSE_COORDINATOR_ROLE(),
      reg.GOVERNANCE_ROLE(),
    ]);

    const [hasReporter, hasAction, hasPause, hasGov] = await Promise.all([
      reg.hasRole(reporterRole, DEPLOYER),
      reg.hasRole(actionRole,   DEPLOYER),
      reg.hasRole(pauseRole,    DEPLOYER),
      reg.hasRole(govRole,      DEPLOYER),
    ]);

    function row(name, has, isGov = false) {
      const marker = has ? (isGov ? "  (governance — intentional)" : "  ← leftover") : "";
      return `  ${has ? "YES" : " no"}  deployer has ${name}${marker}`;
    }
    console.log(row("REPORTER_ROLE",          hasReporter));
    console.log(row("ACTION_ROLE",            hasAction));
    console.log(row("PAUSE_COORDINATOR_ROLE", hasPause));
    console.log(row("GOVERNANCE_ROLE",        hasGov, true));
    console.log();
  }
}

main().catch(err => { console.error(err); process.exitCode = 1; });
