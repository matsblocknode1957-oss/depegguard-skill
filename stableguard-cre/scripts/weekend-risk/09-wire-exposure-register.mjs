/**
 * 09-wire-exposure-register.mjs  —  ExposureRegistry.registerExposure(NVDADemoVault, NVDA_SYM)
 *
 * ONE transaction. Auth: ExposureRegistry admin = deployer.
 *
 * NVDA_SYM = bytes32(uint256(uint160(NVDA_COIN)))
 *           = zeroPadValue("0x000000000000000000000000000000004e564441", 32)
 *
 * Run from project root:
 *   node stableguard-cre/scripts/weekend-risk/09-wire-exposure-register.mjs
 */

import { ethers }   from "ethers";
import { fileURLToPath } from "url";
import { dirname, resolve } from "path";
import { RPC, NVDA_COIN, NVDA_SYM, loadEnv, loadCore, loadWR, guardTarget } from "./_shared.mjs";

const __filename = fileURLToPath(import.meta.url);
const ROOT       = resolve(dirname(__filename), "../../..");

const EXPOSURE_ABI = [
  "function admin() external view returns (address)",
  "function isExposed(address vault, bytes32 symbol) external view returns (bool)",
  "function registerExposure(address vault, bytes32 symbol) external",
];

async function main() {
  const env  = loadEnv(ROOT);
  const pk   = env.CRE_ETH_PRIVATE_KEY;
  if (!pk) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const core       = loadCore(ROOT);
  const wr         = loadWR(ROOT);
  const exposureAddr = core.contracts.ExposureRegistry;
  const vaultAddr    = wr.contracts.NVDADemoVault;

  if (!vaultAddr) throw new Error("NVDADemoVault missing — run 03 first");

  guardTarget(ROOT, vaultAddr, "NVDADemoVault");

  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet   = new ethers.Wallet(pk.startsWith("0x") ? pk : `0x${pk}`, provider);

  console.log("══════════════════════════════════════════════════════════");
  console.log("09-wire-exposure-register");
  console.log("   ExposureRegistry.registerExposure(NVDADemoVault, NVDA_SYM)");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Caller (admin): ", wallet.address);
  console.log("ExposureRegistry:", exposureAddr);
  console.log("NVDADemoVault:  ", vaultAddr);
  console.log("NVDA_COIN:      ", NVDA_COIN);
  console.log("NVDA_SYM:       ", NVDA_SYM);
  console.log();

  const expReg = new ethers.Contract(exposureAddr, EXPOSURE_ABI, wallet);

  const admin = await expReg.admin();
  if (admin.toLowerCase() !== wallet.address.toLowerCase()) {
    console.error(`ABORT: ExposureRegistry admin is ${admin}, not deployer ${wallet.address}`);
    process.exitCode = 1;
    return;
  }

  const alreadyExposed = await expReg.isExposed(vaultAddr, NVDA_SYM);
  if (alreadyExposed) {
    console.log("✓ NVDADemoVault already exposed for NVDA_SYM — nothing to do.");
    return;
  }

  console.log("Sending registerExposure...");
  const tx = await expReg.registerExposure(vaultAddr, NVDA_SYM);
  console.log("Tx hash:", tx.hash);
  await tx.wait();

  const after = await expReg.isExposed(vaultAddr, NVDA_SYM);
  console.log();
  console.log(after ? "✓" : "✗", "isExposed(NVDADemoVault, NVDA_SYM):", after);
  if (!after) { console.error("registerExposure did not set exposure."); process.exitCode = 1; return; }
  console.log();
  console.log("Next: run 10-wire-exposure-mode.mjs");
}

main().catch(err => { console.error(err); process.exitCode = 1; });
