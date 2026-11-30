/**
 * 08-wire-vault-role.mjs  —  NVDADemoVault.grantRole(PAUSE_COORDINATOR_ROLE, NVDADemoReceiver)
 *
 * ONE transaction. Auth: GOVERNANCE_ROLE on vault = deployer.
 *
 * Run from project root:
 *   node stableguard-cre/scripts/weekend-risk/08-wire-vault-role.mjs
 */

import { ethers }   from "ethers";
import { fileURLToPath } from "url";
import { dirname, resolve } from "path";
import { RPC, loadEnv, loadWR, guardTarget } from "./_shared.mjs";

const __filename = fileURLToPath(import.meta.url);
const ROOT       = resolve(dirname(__filename), "../../..");

const PAUSE_COORDINATOR_ROLE = ethers.id("PAUSE_COORDINATOR_ROLE");

const VAULT_ABI = [
  "function PAUSE_COORDINATOR_ROLE() external view returns (bytes32)",
  "function hasRole(bytes32 role, address account) external view returns (bool)",
  "function grantRole(bytes32 role, address account) external",
  "function paused() external view returns (bool)",
  "function depositsFrozen() external view returns (bool)",
];

async function main() {
  const env = loadEnv(ROOT);
  const pk  = env.CRE_ETH_PRIVATE_KEY;
  if (!pk) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const wr = loadWR(ROOT);
  const vaultAddr    = wr.contracts.NVDADemoVault;
  const receiverAddr = wr.contracts.NVDADemoReceiver;

  if (!vaultAddr)    throw new Error("NVDADemoVault missing — run 03 first");
  if (!receiverAddr) throw new Error("NVDADemoReceiver missing — run 04 first");

  guardTarget(ROOT, vaultAddr,    "NVDADemoVault");
  guardTarget(ROOT, receiverAddr, "NVDADemoReceiver");

  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet   = new ethers.Wallet(pk.startsWith("0x") ? pk : `0x${pk}`, provider);

  console.log("══════════════════════════════════════════════════════════");
  console.log("08-wire-vault-role");
  console.log("   NVDADemoVault.grantRole(PAUSE_COORDINATOR_ROLE, NVDADemoReceiver)");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Caller (governance): ", wallet.address);
  console.log("NVDADemoVault:       ", vaultAddr);
  console.log("NVDADemoReceiver:    ", receiverAddr);
  console.log("PAUSE_COORDINATOR:   ", PAUSE_COORDINATOR_ROLE);
  console.log();

  const vault = new ethers.Contract(vaultAddr, VAULT_ABI, wallet);

  const before = await vault.hasRole(PAUSE_COORDINATOR_ROLE, receiverAddr);
  console.log("receiver has PAUSE_COORDINATOR_ROLE before:", before);

  if (before) {
    console.log("Role already granted — nothing to do.");
    return;
  }

  console.log("Sending grantRole...");
  const tx = await vault.grantRole(PAUSE_COORDINATOR_ROLE, receiverAddr);
  console.log("Tx hash:", tx.hash);
  await tx.wait();

  const after = await vault.hasRole(PAUSE_COORDINATOR_ROLE, receiverAddr);
  console.log();
  console.log(after ? "✓" : "✗", "receiver has PAUSE_COORDINATOR_ROLE after:", after);
  if (!after) { console.error("Role grant failed."); process.exitCode = 1; return; }

  const [paused, depFrozen] = await Promise.all([vault.paused(), vault.depositsFrozen()]);
  console.log("vault.paused():         ", paused, " (expected false)");
  console.log("vault.depositsFrozen(): ", depFrozen, " (expected false)");
  console.log();
  console.log("Next: run 09-wire-exposure-register.mjs");
}

main().catch(err => { console.error(err); process.exitCode = 1; });
