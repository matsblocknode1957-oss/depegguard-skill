/**
 * _shared.mjs  —  Common helpers for weekend-risk deploy scripts.
 *
 * Not a runnable script. Imported by 01-11.
 */

import { ethers }                    from "ethers";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { join }                      from "path";

export const RPC         = "https://sepolia-rollup.arbitrum.io/rpc";
export const NVDA_COIN   = "0x000000000000000000000000000000004e564441";
export const NVDA_SYM    = ethers.zeroPadValue(NVDA_COIN, 32);
export const CHAIN_SEL   = 3478487238524512106n;

// Demo DepegEventRegistry constructor params
export const WATCH_THRESHOLD      = 1;
export const CONFIRMED_THRESHOLD  = 2;
export const STABILITY_WINDOW     = 3;
export const EVENT_TTL            = 86400;   // 1 day
export const PENDING_TTL          = 300;     // 5 min
export const RECOVERY_COOLDOWN    = 60;      // 1 min — camera-friendly
export const MAX_REPORT_AGE       = 3600;    // 1 hour

export const FREEZE_MODE_DEPOSIT_ONLY = 1;   // FreezeMode.DEPOSIT_ONLY_FREEZE

export const STATE_NAMES = [
  "WATCH","CONFIRMED_DEPEG","PROTECTION_PENDING","PARTIALLY_PROTECTED","PROTECTED",
  "RECOVERY_PENDING","PARTIALLY_RECOVERED","NORMAL","EXPIRED","FAILED","SUPERSEDED",
];

export function loadEnv(root) {
  const raw = readFileSync(join(root, "stableguard-cre", ".env"), "utf8");
  const env = {};
  for (const line of raw.split("\n")) {
    const m = line.match(/^(\w+)\s*=\s*(.*)$/);
    if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return env;
}

export function loadCore(root) {
  return JSON.parse(readFileSync(join(root, "deployments", "arbitrum-sepolia.json"), "utf8"));
}

export function loadWR(root) {
  const p = join(root, "deployments", "arbitrum-sepolia-weekend-risk.json");
  if (!existsSync(p)) throw new Error("arbitrum-sepolia-weekend-risk.json not found — run 01-deploy-event-registry.mjs first");
  return JSON.parse(readFileSync(p, "utf8"));
}

export function saveWR(root, data) {
  writeFileSync(
    join(root, "deployments", "arbitrum-sepolia-weekend-risk.json"),
    JSON.stringify(data, null, 2)
  );
}

export function initWR(root, deployer) {
  const p = join(root, "deployments", "arbitrum-sepolia-weekend-risk.json");
  if (existsSync(p)) {
    const existing = JSON.parse(readFileSync(p, "utf8"));
    return existing;
  }
  return {
    network:     "arbitrumSepolia",
    deployedAt:  new Date().toISOString(),
    deployer,
    contracts:   {},
    params: {
      nvdaCoin: NVDA_COIN,
      nvdaSym:  NVDA_SYM,
      asset:    "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d",
      watchThreshold:     WATCH_THRESHOLD,
      confirmedThreshold: CONFIRMED_THRESHOLD,
      stabilityWindow:    STABILITY_WINDOW,
      eventTTL:           EVENT_TTL,
      pendingTTL:         PENDING_TTL,
      recoveryCooldown:   RECOVERY_COOLDOWN,
      maxReportAge:       MAX_REPORT_AGE,
    },
  };
}

/**
 * Build the set of protected addresses from all three deployment files.
 * Includes every contract address from arbitrum-sepolia.json,
 * arbitrum-sepolia-demo.json, and arbitrum-sepolia-demo-v2.json.
 * ExposureRegistry is excluded (it is a shared call target, not a protected stack contract).
 * MockKeystoneForwarder lives in params (not contracts) so it is never added.
 */
export function buildProtectedSet(root) {
  const core = JSON.parse(readFileSync(join(root, "deployments", "arbitrum-sepolia.json"), "utf8"));
  const demo = JSON.parse(readFileSync(join(root, "deployments", "arbitrum-sepolia-demo.json"), "utf8"));
  const v2   = JSON.parse(readFileSync(join(root, "deployments", "arbitrum-sepolia-demo-v2.json"), "utf8"));

  const addrs = new Set();
  for (const v of Object.values(core.contracts)) addrs.add(v.toLowerCase());
  for (const v of Object.values(demo.contracts)) addrs.add(v.toLowerCase());
  for (const v of Object.values(v2.contracts))   addrs.add(v.toLowerCase());

  // ExposureRegistry is shared and must remain callable (09, 10 wire scripts).
  addrs.delete(core.contracts.ExposureRegistry.toLowerCase());

  return addrs;
}

/** Abort if addr is in the protected set (USDC stack + Morpho stack). */
export function guardTarget(root, addr, label) {
  const protected_ = buildProtectedSet(root);
  if (protected_.has(addr.toLowerCase())) {
    console.error(`\nABORT: ${label} (${addr}) is a protected existing-stack address.`);
    console.error("       Sources: arbitrum-sepolia.json + arbitrum-sepolia-demo*.json");
    console.error("       Refusing to send transactions to protected addresses.");
    process.exit(1);
  }
}

export function artifactPath(root, name) {
  return join(root, "artifacts", "stableguard-cre", "contracts", `${name}.sol`, `${name}.json`);
}

export function arbiscan(addr) {
  return `https://sepolia.arbiscan.io/address/${addr}`;
}
