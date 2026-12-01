"use strict";
/**
 * demo-status.js  —  Read-only status of the NVDA demo stack.
 *
 * Shows:
 *   • Current vault freeze state (deposits open / frozen / fully paused).
 *   • Active NVDA depeg event and state machine name.
 *   • Active hold count.
 *   • If event is in RECOVERY_PENDING: cooldown remaining in seconds.
 *   • Arbiscan links for all contracts.
 *
 * Run from project root:
 *   node stableguard-cre/scripts/weekend-risk/demo-status.js
 */

const { ethers } = require("ethers");
const path       = require("path");
const fs         = require("fs");

const ROOT       = path.resolve(__dirname, "../../..");
const RPC        = "https://sepolia-rollup.arbitrum.io/rpc";
const NVDA_COIN  = "0x000000000000000000000000000000004e564441";

const STATE_NAMES = [
  "WATCH","CONFIRMED_DEPEG","PROTECTION_PENDING","PARTIALLY_PROTECTED","PROTECTED",
  "RECOVERY_PENDING","PARTIALLY_RECOVERED","NORMAL","EXPIRED","FAILED","SUPERSEDED",
];

const REGISTRY_ABI = [
  "function getActiveEventId(address coin) external view returns (bytes32)",
  "function getDepegEvent(bytes32 eventId) external view returns (tuple(address coin, bytes32 rootIncidentId, uint8 state, uint8 compositeScore, uint8 stableCount, bytes32 evidenceRoot, uint256 createdAt, uint256 observedAt, uint256 protectionInitiatedAt, uint256 recoveryInitiatedAt, tuple(uint64 chainSelector, address vault, uint8 state)[] destinations))",
  "function recoveryCooldown() external view returns (uint256)",
];

const LEDGER_ABI = [
  "function activeHoldCount(address vault) external view returns (uint256)",
];

const VAULT_ABI = [
  "function paused() external view returns (bool)",
  "function depositsFrozen() external view returns (bool)",
];

function arbiscan(addr) {
  return `https://sepolia.arbiscan.io/address/${addr}`;
}

async function main() {
  const core = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "arbitrum-sepolia.json"), "utf8"));
  const wr   = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "arbitrum-sepolia-weekend-risk.json"), "utf8"));

  const { NVDADemoEventRegistry, NVDADemoHoldLedger, NVDADemoVault, NVDADemoReceiver } = wr.contracts;

  const provider = new ethers.JsonRpcProvider(RPC);
  const registry = new ethers.Contract(NVDADemoEventRegistry, REGISTRY_ABI, provider);
  const ledger   = new ethers.Contract(NVDADemoHoldLedger,    LEDGER_ABI,   provider);
  const vault    = new ethers.Contract(NVDADemoVault,         VAULT_ABI,    provider);

  const now = BigInt(Math.floor(Date.now() / 1000));

  const [paused, depFrozen, holdCount, cooldown, eventId, latestBlock] = await Promise.all([
    vault.paused(),
    vault.depositsFrozen(),
    ledger.activeHoldCount(NVDADemoVault),
    registry.recoveryCooldown(),
    registry.getActiveEventId(NVDA_COIN),
    provider.getBlockNumber(),
  ]);

  console.log("══════════════════════════════════════════════════════════");
  console.log("NVDA Demo Stack — Status");
  console.log("══════════════════════════════════════════════════════════");
  console.log();

  // Vault
  let vaultState;
  if (paused)      vaultState = "FULLY PAUSED (deposits + withdrawals blocked)";
  else if (depFrozen) vaultState = "DEPOSITS FROZEN (withdrawals remain open)";
  else             vaultState = "OPEN (normal operation)";

  console.log(`Vault freeze state:   ${vaultState}`);
  console.log(`Active hold count:    ${holdCount}`);
  console.log();

  // Event
  if (eventId === ethers.ZeroHash) {
    console.log("NVDA depeg event:     none (no active event)");

    // Show the most recent terminated event for NVDA_COIN
    const TERM_TOPIC  = ethers.id("EventTerminated(bytes32,address,uint8)");
    const COIN_TOPIC  = ethers.zeroPadValue(NVDA_COIN, 32);
    let lastLog = null;
    try {
      const logs = await provider.getLogs({
        address:   NVDADemoEventRegistry,
        topics:    [TERM_TOPIC, null, COIN_TOPIC],
        fromBlock: Math.max(0, latestBlock - 2_000_000),
        toBlock:   "latest",
      });
      if (logs.length > 0) lastLog = logs[logs.length - 1];
    } catch { /* RPC range rejected — skip history */ }

    if (lastLog) {
      const [terminal] = ethers.AbiCoder.defaultAbiCoder().decode(["uint8"], lastLog.data);
      const stateName  = STATE_NAMES[Number(terminal)] ?? `unknown(${terminal})`;
      const lastId     = lastLog.topics[1];
      const blk        = await provider.getBlock(lastLog.blockNumber);
      const closedAt   = new Date(Number(blk.timestamp) * 1000).toISOString();
      console.log(`Last event:           ${lastId.slice(0, 18)}… closed ${stateName} at ${closedAt}`);
    }
  } else {
    const ev        = await registry.getDepegEvent(eventId);
    const stateName = STATE_NAMES[Number(ev.state)] ?? `unknown(${ev.state})`;
    const stableBar = `${"█".repeat(Number(ev.stableCount))}${"░".repeat(3 - Math.min(3, Number(ev.stableCount)))} ${ev.stableCount}/3`;

    console.log(`NVDA depeg event:     ${eventId.slice(0, 18)}…`);
    console.log(`  state:              ${ev.state} (${stateName})`);
    console.log(`  compositeScore:     ${ev.compositeScore}`);
    console.log(`  stableCount:        ${stableBar}`);

    if (Number(ev.state) === 5) { // RECOVERY_PENDING
      const initiatedAt = BigInt(ev.recoveryInitiatedAt);
      const elapsed     = now - initiatedAt;
      const remaining   = cooldown > elapsed ? cooldown - elapsed : 0n;
      if (remaining > 0n) {
        console.log(`  cooldown remaining: ${remaining}s until finalizeRecovery can succeed`);
      } else {
        console.log(`  cooldown elapsed:   finalizeRecovery can be called`);
      }
    }

    if (ev.destinations.length > 0) {
      const DS = ["PENDING","COMPLETE","SUPERSEDED","FAILED","HOLD_PAUSED"];
      ev.destinations.forEach((d, i) => {
        const ds = DS[Number(d.state)] ?? `unknown(${d.state})`;
        console.log(`  destination[${i}]:    state=${d.state} (${ds})`);
      });
    }
  }

  console.log();
  console.log("Contracts:");
  console.log(`  NVDADemoEventRegistry: ${arbiscan(NVDADemoEventRegistry)}`);
  console.log(`  NVDADemoHoldLedger:    ${arbiscan(NVDADemoHoldLedger)}`);
  console.log(`  NVDADemoVault:         ${arbiscan(NVDADemoVault)}`);
  console.log(`  NVDADemoReceiver:      ${arbiscan(NVDADemoReceiver)}`);
  console.log("══════════════════════════════════════════════════════════");
}

main().catch(err => { console.error(err); process.exitCode = 1; });
