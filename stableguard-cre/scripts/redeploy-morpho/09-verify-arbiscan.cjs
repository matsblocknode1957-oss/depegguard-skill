"use strict";
/**
 * 09-verify-arbiscan.cjs  —  Verify new MorphoCREReceiver on Arbiscan (Arbitrum Sepolia).
 *
 * Calls Hardhat's built-in verify task with the exact constructor args used in
 * 02-deploy-receiver.mjs.  No on-chain transactions are sent.
 *
 * Run from project root:
 *   npx hardhat run stableguard-cre/scripts/redeploy-morpho/09-verify-arbiscan.cjs --network arbitrumSepolia
 *
 * Requires in stableguard-cre/.env:
 *   ARBISCAN_API_KEY  (or ETHERSCAN_API_KEY)  — read by hardhat.config.js
 */

const { run } = require("hardhat");

// ── Deployment target ─────────────────────────────────────────────────────────

const RECEIVER_ADDRESS = "0xB7C7450FB4C3624Ef21054d044B8d208AdE4da6b";

// Constructor args in the exact order used by 02-deploy-receiver.mjs:
//   forwarder, exposureRegistry, eventRegistry, vault,
//   chainSelector (uint64), holdLedger, maxReportAge (uint256)
//
// chainSelector exceeds Number.MAX_SAFE_INTEGER — BigInt literal is required.
const CONSTRUCTOR_ARGS = [
  "0xD41263567DdfeAd91504199b8c6c87371e83ca5d",   // forwarder        (keystoneForwarder)
  "0xc961c43a86b101017900045e6Fc3a73F649C295C",   // exposureRegistry
  "0x7fC227856Ca02DF2B27aAAab2e709104e6b18385",   // eventRegistry    (MorphoDepegEventRegistry)
  "0xcBFB408cCB3eDEA21005b6caB521c6a8Cf4c2DfC",   // vault            (MockMorphoVaultV2)
  3478487238524512106n,                             // chainSelector    (uint64)
  "0x89eDAaa3Fc34B70d97A01BdC28b9CC7d985A882A",   // holdLedger       (MorphoHoldLedger)
  3600,                                             // maxReportAge     (uint256, seconds)
];

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log("══════════════════════════════════════════════════════════");
  console.log("09-verify-arbiscan — Verify new MorphoCREReceiver on Arbiscan");
  console.log("══════════════════════════════════════════════════════════");
  console.log("Address:", RECEIVER_ADDRESS);
  console.log();

  try {
    await run("verify:verify", {
      address:              RECEIVER_ADDRESS,
      constructorArguments: CONSTRUCTOR_ARGS,
      contract:             "stableguard-cre/contracts/StableGuardCREReceiver.sol:StableGuardCREReceiver",
    });
    console.log();
    console.log("✓  Verified — https://sepolia.arbiscan.io/address/" + RECEIVER_ADDRESS + "#code");
  } catch (err) {
    if (/already verified/i.test(err.message)) {
      console.log("✓  Already verified — https://sepolia.arbiscan.io/address/" + RECEIVER_ADDRESS + "#code");
    } else {
      console.error("✗  Verification failed:", err.message);
      process.exitCode = 1;
    }
  }
}

main();
