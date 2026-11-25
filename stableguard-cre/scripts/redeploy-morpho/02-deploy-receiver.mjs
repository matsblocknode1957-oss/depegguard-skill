/**
 * 02-deploy-receiver.mjs  —  Deploy new StableGuardCREReceiver (Morpho v2).
 *
 * ONE transaction: deploy StableGuardCREReceiver with the same constructor args
 * as the old MorphoCREReceiver (read from deployment JSONs).
 *
 * Writes the new address to deployments/arbitrum-sepolia-demo-v2.json.
 * All subsequent redeploy scripts read the new address from that file.
 *
 * Constructor args (identical to old MorphoCREReceiver):
 *   forwarder:        core.params.keystoneForwarder   (MockKeystoneForwarder on Arb Sepolia)
 *   exposureRegistry: core.contracts.ExposureRegistry
 *   eventRegistry:    demo.contracts.MorphoDepegEventRegistry
 *   vault:            demo.contracts.MockMorphoVaultV2
 *   chainSelector:    core.params.chainSelector
 *   holdLedger:       demo.contracts.MorphoHoldLedger
 *   maxReportAge:     3600
 *
 * Run from project root:
 *   node stableguard-cre/scripts/redeploy-morpho/02-deploy-receiver.mjs
 */

import { ethers } from "ethers";
import { readFileSync, writeFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join, resolve } from "path";

const __filename = fileURLToPath(import.meta.url);
const __dir = dirname(__filename);
const ROOT = resolve(__dir, "../../..");

function loadEnv() {
  const raw = readFileSync(join(ROOT, "stableguard-cre", ".env"), "utf8");
  const env = {};
  for (const line of raw.split("\n")) {
    const m = line.match(/^(\w+)\s*=\s*(.*)$/);
    if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return env;
}

const RPC         = "https://sepolia-rollup.arbitrum.io/rpc";
const MAX_REPORT_AGE = 3600;

async function main() {
  const env = loadEnv();
  const core = JSON.parse(readFileSync(join(ROOT, "deployments", "arbitrum-sepolia.json"), "utf8"));
  const demo = JSON.parse(readFileSync(join(ROOT, "deployments", "arbitrum-sepolia-demo.json"), "utf8"));

  const privateKey = env.CRE_ETH_PRIVATE_KEY;
  if (!privateKey) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet   = new ethers.Wallet(privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`, provider);

  const forwarderAddr        = core.params.keystoneForwarder;
  const exposureRegistryAddr = core.contracts.ExposureRegistry;
  const eventRegistryAddr    = demo.contracts.MorphoDepegEventRegistry;
  const vaultAddr            = demo.contracts.MockMorphoVaultV2;
  const chainSelector        = BigInt(core.params.chainSelector);
  const holdLedgerAddr       = demo.contracts.MorphoHoldLedger;

  console.log("══════════════════════════════════════════════════════════");
  console.log("02-deploy-receiver — Deploy new MorphoCREReceiver (v2)");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Deployer:         ", wallet.address);
  console.log("forwarder:        ", forwarderAddr);
  console.log("exposureRegistry: ", exposureRegistryAddr);
  console.log("eventRegistry:    ", eventRegistryAddr);
  console.log("vault:            ", vaultAddr);
  console.log("chainSelector:    ", chainSelector.toString());
  console.log("holdLedger:       ", holdLedgerAddr);
  console.log("maxReportAge:     ", MAX_REPORT_AGE, "s");
  console.log();

  const artifactPath = join(
    ROOT, "artifacts", "stableguard-cre", "contracts",
    "StableGuardCREReceiver.sol", "StableGuardCREReceiver.json"
  );
  const artifact = JSON.parse(readFileSync(artifactPath, "utf8"));

  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, wallet);

  console.log("Deploying...");
  const contract = await factory.deploy(
    forwarderAddr,
    exposureRegistryAddr,
    eventRegistryAddr,
    vaultAddr,
    chainSelector,
    holdLedgerAddr,
    MAX_REPORT_AGE
  );

  console.log("Tx hash:", contract.deploymentTransaction()?.hash);
  console.log("Waiting for confirmation...");
  await contract.waitForDeployment();

  const newReceiverAddr = await contract.getAddress();
  console.log();
  console.log("✓ New MorphoCREReceiver deployed:", newReceiverAddr);

  const v2 = {
    network:      "arbitrumSepolia",
    redeployedAt: new Date().toISOString(),
    deployer:     wallet.address,
    fixes:        ["279fe9a", "f3720cf"],
    contracts: {
      MorphoCREReceiver:     newReceiverAddr,
      MorphoCREReceiverPrev: demo.contracts.MorphoCREReceiver,
    },
  };
  const v2Path = join(ROOT, "deployments", "arbitrum-sepolia-demo-v2.json");
  writeFileSync(v2Path, JSON.stringify(v2, null, 2));
  console.log("✓ Address written to deployments/arbitrum-sepolia-demo-v2.json");

  console.log();
  console.log("Next: run 03-set-morpho-adapter.mjs");
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
