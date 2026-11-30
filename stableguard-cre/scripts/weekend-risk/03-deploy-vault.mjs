/**
 * 03-deploy-vault.mjs  —  Deploy NVDADemoVault (StableGuardVault, sgNVDA).
 *
 * ONE transaction: deploy StableGuardVault backed by Arb Sepolia USDC.
 * PAUSE_COORDINATOR_ROLE is NOT granted here — step 08 does that.
 *
 * Constructor args:
 *   asset_     = ARB_SEPOLIA_USDC (0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d)
 *   name_      = "StableGuard NVDA Demo Vault"
 *   symbol_    = "sgNVDA"
 *   governance = deployer
 *
 * Run from project root:
 *   node stableguard-cre/scripts/weekend-risk/03-deploy-vault.mjs
 */

import { ethers }   from "ethers";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, resolve } from "path";
import { RPC, loadEnv, loadWR, saveWR, artifactPath } from "./_shared.mjs";

const __filename = fileURLToPath(import.meta.url);
const ROOT       = resolve(dirname(__filename), "../../..");

const ARB_SEPOLIA_USDC = "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d";
const VAULT_NAME       = "StableGuard NVDA Demo Vault";
const VAULT_SYMBOL     = "sgNVDA";

async function main() {
  const env = loadEnv(ROOT);
  const pk  = env.CRE_ETH_PRIVATE_KEY;
  if (!pk) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet   = new ethers.Wallet(pk.startsWith("0x") ? pk : `0x${pk}`, provider);

  const wr = loadWR(ROOT);

  console.log("══════════════════════════════════════════════════════════");
  console.log("03-deploy-vault — Deploy NVDADemoVault (sgNVDA)");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Deployer:   ", wallet.address);
  console.log("asset:      ", ARB_SEPOLIA_USDC, "(Arb Sepolia USDC)");
  console.log("name:       ", VAULT_NAME);
  console.log("symbol:     ", VAULT_SYMBOL);
  console.log("governance: ", wallet.address);
  console.log();

  const aPath    = artifactPath(ROOT, "StableGuardVault");
  const artifact = JSON.parse(readFileSync(aPath, "utf8"));
  const factory  = new ethers.ContractFactory(artifact.abi, artifact.bytecode, wallet);

  console.log("Deploying NVDADemoVault...");
  const contract = await factory.deploy(
    ARB_SEPOLIA_USDC,
    VAULT_NAME,
    VAULT_SYMBOL,
    wallet.address
  );
  console.log("Tx hash:", contract.deploymentTransaction()?.hash);
  console.log("Waiting for confirmation...");
  await contract.waitForDeployment();

  const addr = await contract.getAddress();
  console.log();
  console.log("✓ NVDADemoVault (sgNVDA) deployed:", addr);

  wr.contracts.NVDADemoVault = addr;
  saveWR(ROOT, wr);
  console.log("✓ Address written to deployments/arbitrum-sepolia-weekend-risk.json");
  console.log();
  console.log("Next: run 04-deploy-receiver.mjs");
}

main().catch(err => { console.error(err); process.exitCode = 1; });
