/**
 * 02-deploy-hold-ledger.mjs  —  Deploy NVDADemoHoldLedger.
 *
 * ONE transaction: deploy ProtectionHoldLedger.
 * governance = deployer, coordinator = deployer (transferred in step 07).
 *
 * Run from project root:
 *   node stableguard-cre/scripts/weekend-risk/02-deploy-hold-ledger.mjs
 */

import { ethers }   from "ethers";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, resolve } from "path";
import { RPC, loadEnv, loadWR, saveWR, artifactPath } from "./_shared.mjs";

const __filename = fileURLToPath(import.meta.url);
const ROOT       = resolve(dirname(__filename), "../../..");

async function main() {
  const env = loadEnv(ROOT);
  const pk  = env.CRE_ETH_PRIVATE_KEY;
  if (!pk) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet   = new ethers.Wallet(pk.startsWith("0x") ? pk : `0x${pk}`, provider);

  const wr = loadWR(ROOT);

  console.log("══════════════════════════════════════════════════════════");
  console.log("02-deploy-hold-ledger — Deploy NVDADemoHoldLedger");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Deployer:   ", wallet.address);
  console.log("governance: ", wallet.address);
  console.log("coordinator:", wallet.address, "(transferred to receiver in step 07)");
  console.log();

  const aPath    = artifactPath(ROOT, "ProtectionHoldLedger");
  const artifact = JSON.parse(readFileSync(aPath, "utf8"));
  const factory  = new ethers.ContractFactory(artifact.abi, artifact.bytecode, wallet);

  console.log("Deploying NVDADemoHoldLedger...");
  const contract = await factory.deploy(wallet.address, wallet.address);
  console.log("Tx hash:", contract.deploymentTransaction()?.hash);
  console.log("Waiting for confirmation...");
  await contract.waitForDeployment();

  const addr = await contract.getAddress();
  console.log();
  console.log("✓ NVDADemoHoldLedger deployed:", addr);

  wr.contracts.NVDADemoHoldLedger = addr;
  saveWR(ROOT, wr);
  console.log("✓ Address written to deployments/arbitrum-sepolia-weekend-risk.json");
  console.log();
  console.log("Next: run 03-deploy-vault.mjs");
}

main().catch(err => { console.error(err); process.exitCode = 1; });
