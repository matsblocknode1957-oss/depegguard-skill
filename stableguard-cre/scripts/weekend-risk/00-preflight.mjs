/**
 * 00-preflight.mjs  —  Read-only pre-deploy checks for NVDA weekend-risk demo.
 *
 * Checks:
 *   • Deployer has ≥ 0.02 ETH on Arbitrum Sepolia (enough for ~11 txs).
 *   • MockKeystoneForwarder has code at the expected address.
 *   • ExposureRegistry has code and deployer is admin.
 *   • Contract artifacts exist (compiled).
 *   • No existing arbitrum-sepolia-weekend-risk.json (warns, does not abort).
 *
 * Run from project root:
 *   node stableguard-cre/scripts/weekend-risk/00-preflight.mjs
 */

import { ethers } from "ethers";
import { readFileSync, existsSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join, resolve } from "path";

const __filename = fileURLToPath(import.meta.url);
const __dir     = dirname(__filename);
const ROOT      = resolve(__dir, "../../..");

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

const EXPOSURE_ABI = [
  "function admin() external view returns (address)",
];

const ARTIFACTS = [
  "DepegEventRegistry.sol/DepegEventRegistry.json",
  "ProtectionHoldLedger.sol/ProtectionHoldLedger.json",
  "StableGuardVault.sol/StableGuardVault.json",
  "StableGuardCREReceiver.sol/StableGuardCREReceiver.json",
];

async function main() {
  const env  = loadEnv();
  const core = JSON.parse(readFileSync(join(ROOT, "deployments", "arbitrum-sepolia.json"), "utf8"));

  const privateKey = env.CRE_ETH_PRIVATE_KEY;
  if (!privateKey) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet   = new ethers.Wallet(
    privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`,
    provider
  );

  const forwarderAddr  = core.params.keystoneForwarder;
  const exposureAddr   = core.contracts.ExposureRegistry;

  console.log("══════════════════════════════════════════════════════════");
  console.log("00-preflight — NVDA weekend-risk demo pre-deploy checks");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Deployer:            ", wallet.address);
  console.log("MockKeystoneForwarder:", forwarderAddr);
  console.log("ExposureRegistry:    ", exposureAddr);
  console.log();

  let pass = true;
  function check(label, ok, detail = "") {
    const sym = ok ? "✓" : "✗";
    console.log(`  ${sym}  ${label}${detail ? "  (" + detail + ")" : ""}`);
    if (!ok) pass = false;
  }

  // ── 1. Deployer balance ──────────────────────────────────────────────────────
  console.log("1. Deployer balance");
  const bal    = await provider.getBalance(wallet.address);
  const balEth = parseFloat(ethers.formatEther(bal));
  check(
    `Balance: ${balEth.toFixed(4)} ETH`,
    balEth >= 0.02,
    balEth < 0.02 ? "NEED >= 0.02 ETH for ~11 deploy+wire txs" : "sufficient"
  );
  console.log();

  // ── 2. MockKeystoneForwarder ─────────────────────────────────────────────────
  console.log("2. MockKeystoneForwarder");
  const fwdCode = await provider.getCode(forwarderAddr);
  check("Has code at forwarder address", fwdCode !== "0x", forwarderAddr);
  console.log();

  // ── 3. ExposureRegistry ──────────────────────────────────────────────────────
  console.log("3. ExposureRegistry");
  const expCode = await provider.getCode(exposureAddr);
  check("Has code at ExposureRegistry", expCode !== "0x", exposureAddr);
  if (expCode !== "0x") {
    const expReg = new ethers.Contract(exposureAddr, EXPOSURE_ABI, provider);
    const admin  = await expReg.admin();
    check(
      `deployer is admin: ${admin}`,
      admin.toLowerCase() === wallet.address.toLowerCase(),
      admin.toLowerCase() === wallet.address.toLowerCase() ? "matches deployer" : "MISMATCH"
    );
  }
  console.log();

  // ── 4. Contract artifacts ────────────────────────────────────────────────────
  console.log("4. Contract artifacts (run npx hardhat compile if any are missing)");
  for (const artifact of ARTIFACTS) {
    const p = join(ROOT, "artifacts", "stableguard-cre", "contracts", artifact);
    check(artifact.split("/")[0], existsSync(p), p);
  }
  console.log();

  // ── 5. Existing weekend-risk deployment ─────────────────────────────────────
  console.log("5. Existing weekend-risk deployment");
  const wrPath = join(ROOT, "deployments", "arbitrum-sepolia-weekend-risk.json");
  if (existsSync(wrPath)) {
    const wr = JSON.parse(readFileSync(wrPath, "utf8"));
    console.log("  ⚠  arbitrum-sepolia-weekend-risk.json already exists.");
    console.log("     Existing addresses:", JSON.stringify(wr.contracts ?? {}, null, 6));
    console.log("     Deploy scripts will append to / overwrite individual fields.");
    console.log("     Delete the file to start a fresh deploy from scratch.");
  } else {
    console.log("  ✓  No existing deployment — scripts will create a fresh file.");
  }
  console.log();

  console.log("══════════════════════════════════════════════════════════");
  if (pass) {
    console.log("RESULT: ALL CHECKS PASSED — safe to proceed with 01-deploy-event-registry.mjs");
  } else {
    console.log("RESULT: ONE OR MORE CHECKS FAILED — resolve before proceeding");
    process.exitCode = 1;
  }
  console.log("══════════════════════════════════════════════════════════");
}

main().catch(err => { console.error(err); process.exitCode = 1; });
