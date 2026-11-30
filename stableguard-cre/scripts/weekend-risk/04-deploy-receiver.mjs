/**
 * 04-deploy-receiver.mjs  —  Deploy NVDADemoReceiver (StableGuardCREReceiver).
 *
 * ONE transaction: deploy receiver wired to the fresh NVDA demo stack.
 * expectedWorkflowOwner / expectedWorkflowId guards are left at zero (permissionless
 * forwarder on testnet — consistent with the existing demo receiver).
 *
 * Constructor args (from arbitrum-sepolia-weekend-risk.json + arbitrum-sepolia.json):
 *   forwarder        = MockKeystoneForwarder (core.params.keystoneForwarder)
 *   exposureRegistry = ExposureRegistry      (core.contracts.ExposureRegistry)
 *   eventRegistry    = NVDADemoEventRegistry
 *   vault            = NVDADemoVault
 *   chainSelector    = 3478487238524512106
 *   holdLedger       = NVDADemoHoldLedger
 *   maxReportAge     = 3600
 *
 * Run from project root:
 *   node stableguard-cre/scripts/weekend-risk/04-deploy-receiver.mjs
 */

import { ethers }   from "ethers";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, resolve } from "path";
import {
  RPC, CHAIN_SEL, MAX_REPORT_AGE,
  loadEnv, loadCore, loadWR, saveWR, guardTarget, artifactPath,
} from "./_shared.mjs";

const __filename = fileURLToPath(import.meta.url);
const ROOT       = resolve(dirname(__filename), "../../..");

async function main() {
  const env  = loadEnv(ROOT);
  const pk   = env.CRE_ETH_PRIVATE_KEY;
  if (!pk) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const core = loadCore(ROOT);
  const wr   = loadWR(ROOT);

  if (!wr.contracts.NVDADemoEventRegistry) throw new Error("NVDADemoEventRegistry missing — run 01 first");
  if (!wr.contracts.NVDADemoHoldLedger)    throw new Error("NVDADemoHoldLedger missing — run 02 first");
  if (!wr.contracts.NVDADemoVault)         throw new Error("NVDADemoVault missing — run 03 first");

  const forwarderAddr  = core.params.keystoneForwarder;
  const exposureAddr   = core.contracts.ExposureRegistry;
  const eventRegAddr   = wr.contracts.NVDADemoEventRegistry;
  const vaultAddr      = wr.contracts.NVDADemoVault;
  const holdLedgerAddr = wr.contracts.NVDADemoHoldLedger;

  // Guard: none of these should be in the Morpho protected set
  guardTarget(ROOT, eventRegAddr,   "NVDADemoEventRegistry");
  guardTarget(ROOT, vaultAddr,      "NVDADemoVault");
  guardTarget(ROOT, holdLedgerAddr, "NVDADemoHoldLedger");

  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet   = new ethers.Wallet(pk.startsWith("0x") ? pk : `0x${pk}`, provider);

  console.log("══════════════════════════════════════════════════════════");
  console.log("04-deploy-receiver — Deploy NVDADemoReceiver");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Deployer:         ", wallet.address);
  console.log("forwarder:        ", forwarderAddr);
  console.log("exposureRegistry: ", exposureAddr);
  console.log("eventRegistry:    ", eventRegAddr);
  console.log("vault:            ", vaultAddr);
  console.log("chainSelector:    ", CHAIN_SEL.toString());
  console.log("holdLedger:       ", holdLedgerAddr);
  console.log("maxReportAge:     ", MAX_REPORT_AGE, "s");
  console.log();

  const aPath    = artifactPath(ROOT, "StableGuardCREReceiver");
  const artifact = JSON.parse(readFileSync(aPath, "utf8"));
  const factory  = new ethers.ContractFactory(artifact.abi, artifact.bytecode, wallet);

  console.log("Deploying NVDADemoReceiver...");
  const contract = await factory.deploy(
    forwarderAddr,
    exposureAddr,
    eventRegAddr,
    vaultAddr,
    CHAIN_SEL,
    holdLedgerAddr,
    MAX_REPORT_AGE
  );
  console.log("Tx hash:", contract.deploymentTransaction()?.hash);
  console.log("Waiting for confirmation...");
  await contract.waitForDeployment();

  const addr = await contract.getAddress();
  console.log();
  console.log("✓ NVDADemoReceiver deployed:", addr);

  wr.contracts.NVDADemoReceiver = addr;
  saveWR(ROOT, wr);
  console.log("✓ Address written to deployments/arbitrum-sepolia-weekend-risk.json");
  console.log();
  console.log("All 4 contracts deployed. Next: run 05-wire-registry-holdledger.mjs");
}

main().catch(err => { console.error(err); process.exitCode = 1; });
