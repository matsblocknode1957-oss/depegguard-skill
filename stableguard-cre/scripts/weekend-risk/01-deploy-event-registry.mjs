/**
 * 01-deploy-event-registry.mjs  —  Deploy NVDADemoEventRegistry.
 *
 * ONE transaction: deploy DepegEventRegistry with camera-friendly recoveryCooldown=60s.
 *
 * Constructor args:
 *   governance        = deployer
 *   watchThreshold    = 1
 *   confirmedThreshold = 2
 *   stabilityWindow   = 3
 *   eventTTL          = 86400  (1 day)
 *   pendingTTL        = 300    (5 min)
 *   recoveryCooldown  = 60     (1 min — fast recovery for demo)
 *
 * Writes address to deployments/arbitrum-sepolia-weekend-risk.json (creates file).
 *
 * Run from project root:
 *   node stableguard-cre/scripts/weekend-risk/01-deploy-event-registry.mjs
 */

import { ethers }   from "ethers";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, resolve } from "path";
import {
  RPC, WATCH_THRESHOLD, CONFIRMED_THRESHOLD, STABILITY_WINDOW,
  EVENT_TTL, PENDING_TTL, RECOVERY_COOLDOWN,
  loadEnv, initWR, saveWR, artifactPath,
} from "./_shared.mjs";

const __filename = fileURLToPath(import.meta.url);
const ROOT       = resolve(dirname(__filename), "../../..");

async function main() {
  const env  = loadEnv(ROOT);
  const pk   = env.CRE_ETH_PRIVATE_KEY;
  if (!pk) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet   = new ethers.Wallet(pk.startsWith("0x") ? pk : `0x${pk}`, provider);

  console.log("══════════════════════════════════════════════════════════");
  console.log("01-deploy-event-registry — Deploy NVDADemoEventRegistry");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Deployer:          ", wallet.address);
  console.log("governance:        ", wallet.address);
  console.log("watchThreshold:    ", WATCH_THRESHOLD);
  console.log("confirmedThreshold:", CONFIRMED_THRESHOLD);
  console.log("stabilityWindow:   ", STABILITY_WINDOW);
  console.log("eventTTL:          ", EVENT_TTL, "s");
  console.log("pendingTTL:        ", PENDING_TTL, "s");
  console.log("recoveryCooldown:  ", RECOVERY_COOLDOWN, "s  ← camera-friendly (1 min)");
  console.log();

  const aPath    = artifactPath(ROOT, "DepegEventRegistry");
  const artifact = JSON.parse(readFileSync(aPath, "utf8"));
  const factory  = new ethers.ContractFactory(artifact.abi, artifact.bytecode, wallet);

  console.log("Deploying NVDADemoEventRegistry...");
  const contract = await factory.deploy(
    wallet.address,
    WATCH_THRESHOLD,
    CONFIRMED_THRESHOLD,
    STABILITY_WINDOW,
    EVENT_TTL,
    PENDING_TTL,
    RECOVERY_COOLDOWN
  );
  console.log("Tx hash:", contract.deploymentTransaction()?.hash);
  console.log("Waiting for confirmation...");
  await contract.waitForDeployment();

  const addr = await contract.getAddress();
  console.log();
  console.log("✓ NVDADemoEventRegistry deployed:", addr);

  const wr = initWR(ROOT, wallet.address);
  wr.contracts.NVDADemoEventRegistry = addr;
  wr.deployedAt = new Date().toISOString();
  saveWR(ROOT, wr);
  console.log("✓ Address written to deployments/arbitrum-sepolia-weekend-risk.json");
  console.log();
  console.log("Next: run 02-deploy-hold-ledger.mjs");
}

main().catch(err => { console.error(err); process.exitCode = 1; });
