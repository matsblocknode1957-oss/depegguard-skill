/**
 * 10-wire-exposure-mode.mjs  —  ExposureRegistry.setFreezeMode(NVDADemoVault, DEPOSIT_ONLY_FREEZE)
 *
 * ONE transaction. Auth: ExposureRegistry admin = deployer.
 *
 * Sets DEPOSIT_ONLY_FREEZE (1) so the receiver calls pauseDeposits() (not pause())
 * when protecting the vault — withdrawals remain open during a depeg event.
 *
 * Run from project root:
 *   node stableguard-cre/scripts/weekend-risk/10-wire-exposure-mode.mjs
 */

import { ethers }   from "ethers";
import { fileURLToPath } from "url";
import { dirname, resolve } from "path";
import { RPC, FREEZE_MODE_DEPOSIT_ONLY, loadEnv, loadCore, loadWR, guardTarget } from "./_shared.mjs";

const __filename = fileURLToPath(import.meta.url);
const ROOT       = resolve(dirname(__filename), "../../..");

const EXPOSURE_ABI = [
  "function admin() external view returns (address)",
  "function vaultFreezeMode(address vault) external view returns (uint8)",
  "function setFreezeMode(address vault, uint8 mode) external",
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
  console.log("10-wire-exposure-mode");
  console.log("   ExposureRegistry.setFreezeMode(NVDADemoVault, DEPOSIT_ONLY_FREEZE=1)");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Caller (admin):     ", wallet.address);
  console.log("ExposureRegistry:   ", exposureAddr);
  console.log("NVDADemoVault:      ", vaultAddr);
  console.log("FreezeMode:          1 = DEPOSIT_ONLY_FREEZE");
  console.log("Effect:              receiver calls pauseDeposits(); withdrawals stay open");
  console.log();

  const expReg = new ethers.Contract(exposureAddr, EXPOSURE_ABI, wallet);

  const before = await expReg.vaultFreezeMode(vaultAddr);
  console.log("vaultFreezeMode before:", before, "(0=FULL_FREEZE, 1=DEPOSIT_ONLY_FREEZE)");

  if (Number(before) === FREEZE_MODE_DEPOSIT_ONLY) {
    console.log("✓ Already set to DEPOSIT_ONLY_FREEZE — nothing to do.");
    return;
  }

  console.log("Sending setFreezeMode...");
  const tx = await expReg.setFreezeMode(vaultAddr, FREEZE_MODE_DEPOSIT_ONLY);
  console.log("Tx hash:", tx.hash);
  await tx.wait();

  const after = await expReg.vaultFreezeMode(vaultAddr);
  const ok    = Number(after) === FREEZE_MODE_DEPOSIT_ONLY;
  console.log();
  console.log(ok ? "✓" : "✗", "vaultFreezeMode after:", after);
  if (!ok) { console.error("setFreezeMode did not apply."); process.exitCode = 1; return; }
  console.log();
  console.log("All 10 wiring steps complete.");
  console.log("Next: run 11-verify.mjs to confirm the full stack is wired correctly.");
}

main().catch(err => { console.error(err); process.exitCode = 1; });
