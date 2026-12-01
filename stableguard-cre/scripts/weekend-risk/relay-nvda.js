"use strict";
/**
 * relay-nvda.js  —  Relay RWA Watch verdict to NVDADemoReceiver via MockKeystoneForwarder.
 *
 * Usage:
 *   node relay-nvda.js                           dry run (prints report, no tx)
 *   node relay-nvda.js --send                    send once using live /api/check verdict
 *   node relay-nvda.js --simulate DO_NOT_TRUST   dry run, forced verdict
 *   node relay-nvda.js --simulate CAUTION        dry run, forced verdict (score=1, WATCH only)
 *   node relay-nvda.js --simulate OK             dry run, forced verdict
 *   node relay-nvda.js --simulate DO_NOT_TRUST --send  send once, forced verdict
 *   node relay-nvda.js --simulate CAUTION --send       send once, forced verdict (score=1, WATCH only)
 *   node relay-nvda.js --simulate OK --send            send once, forced verdict
 *
 * Env vars (from stableguard-cre/.env):
 *   CRE_ETH_PRIVATE_KEY   relay wallet private key (testnet only)
 *   ARB_SEPOLIA_RPC       optional RPC override (default: public Arb Sepolia endpoint)
 *
 * Reads:  deployments/arbitrum-sepolia-weekend-risk.json (receiver address)
 *         deployments/arbitrum-sepolia.json              (forwarder address)
 *
 * Run from project root.
 */

const { ethers }  = require("ethers");
const https       = require("https");
const path        = require("path");
const fs          = require("fs");
const crypto      = require("crypto");

// ── Constants ────────────────────────────────────────────────────────────────

const ROOT           = path.resolve(__dirname, "../../..");
const DEFAULT_RPC    = "https://sepolia-rollup.arbitrum.io/rpc";
const RWA_WATCH_URL  = "https://rwa-watch.netlify.app/api/check?asset=NVDA";
const NVDA_COIN      = "0x000000000000000000000000000000004e564441";

// Chainlink Keystone forwarder header constants (must match MockKeystoneForwarder.sol)
const METADATA_LENGTH           = 109;
const FORWARDER_METADATA_LENGTH = 45;

// signal level per verdict
const VERDICT_MAP = {
  DO_NOT_TRUST: { level: 3, score: 3, label: "CRITICAL" },
  CAUTION:      { level: 1, score: 1, label: "WATCH"    },
  OK:           { level: 0, score: 0, label: "STABLE"   },
};

const FORWARDER_ABI = [
  "function report(address receiver, bytes calldata rawReport, bytes calldata reportContext, bytes[] calldata signatures) external",
];

const VAULT_ABI = [
  "function paused() external view returns (bool)",
  "function depositsFrozen() external view returns (bool)",
];

const REGISTRY_ABI = [
  "function getActiveEventId(address coin) external view returns (bytes32)",
  "function getDepegEvent(bytes32 eventId) external view returns (tuple(address coin, bytes32 rootIncidentId, uint8 state, uint8 compositeScore, uint8 stableCount, bytes32 evidenceRoot, uint256 createdAt, uint256 observedAt, uint256 protectionInitiatedAt, uint256 recoveryInitiatedAt, tuple(uint64 chainSelector, address vault, uint8 state)[] destinations))",
];

// keccak256("ReportProcessed(address,bytes32,bytes2,bool)")
const REPORT_PROCESSED_TOPIC =
  "0x3617b009e9785c42daebadb6d3fb553243a4bf586d07ea72d65d80013ce116b5";

const STATE_NAMES = [
  "WATCH","CONFIRMED_DEPEG","PROTECTION_PENDING","PARTIALLY_PROTECTED","PROTECTED",
  "RECOVERY_PENDING","PARTIALLY_RECOVERED","NORMAL","EXPIRED","FAILED","SUPERSEDED",
];

// ── Helpers ──────────────────────────────────────────────────────────────────

function loadEnv() {
  const raw = fs.readFileSync(path.join(ROOT, "stableguard-cre", ".env"), "utf8");
  const env = {};
  for (const line of raw.split("\n")) {
    const m = line.match(/^(\w+)\s*=\s*(.*)$/);
    if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return env;
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      let body = "";
      res.on("data", d => body += d);
      res.on("end", () => {
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error(`Failed to parse response: ${body.slice(0, 200)}`)); }
      });
    }).on("error", reject);
  });
}

function buildRawReport(coin, level, score, walletAddr) {
  const coder      = ethers.AbiCoder.defaultAbiCoder();
  const price18    = level > 0 ? 940_000_000_000_000_000n : 1_000_000_000_000_000_000n;
  const devBps     = level > 0 ? 600n : 0n;
  const observedAt = BigInt(Math.floor(Date.now() / 1000));
  const body = coder.encode(
    ["address[]","uint256[]","uint256[]","uint8[]","bytes[]","uint8","uint8","uint256"],
    [[coin],[price18],[devBps],[level],["0x"],score,0,observedAt]
  );

  // 109-byte Chainlink Keystone metadata header (matches _getMetadata assembly offsets)
  // [0]      version
  // [1:33]   workflowExecutionId (bytes32)
  // [33:37]  timestamp (uint32 big-endian)
  // [37:41]  donId (uint32) — zero for mock
  // [41:45]  donConfigVersion (uint32) — zero for mock
  // [45:77]  workflowCID (bytes32) — FORWARDER_METADATA_LENGTH starts here
  // [77:87]  workflowName (bytes10)
  // [87:107] workflowOwner (address, 20 bytes)
  // [107:109] reportId (bytes2)
  const header = Buffer.alloc(METADATA_LENGTH, 0);
  header[0] = 0x01; // version

  const wfExecId = crypto.randomBytes(32);
  wfExecId.copy(header, 1); // [1:33]

  const ts = Math.floor(Date.now() / 1000);
  header[33] = (ts >>> 24) & 0xff; // [33:37] timestamp uint32 BE
  header[34] = (ts >>> 16) & 0xff;
  header[35] = (ts >>>  8) & 0xff;
  header[36] = (ts       ) & 0xff;

  // [37:45] donId + donConfigVersion — already zero

  const wfCID = Buffer.from(ethers.getBytes(ethers.id("NVDA-relay-v1")));
  wfCID.copy(header, 45); // [45:77] workflowCID

  Buffer.from("nvda-relay").copy(header, 77); // [77:87] workflowName (10 bytes)

  const ownerBytes = Buffer.from(ethers.getBytes(walletAddr));
  ownerBytes.copy(header, 87); // [87:107] workflowOwner

  header[107] = 0x00; // [107:109] reportId = 0x0001
  header[108] = 0x01;

  return ethers.concat([header, body]);
}

async function vaultStateStr(vault) {
  const [paused, frozen] = await Promise.all([vault.paused(), vault.depositsFrozen()]);
  if (paused)  return "FULLY PAUSED (deposits + withdrawals)";
  if (frozen)  return "DEPOSITS FROZEN (withdrawals open)";
  return "OPEN";
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  // Parse args
  const args       = process.argv.slice(2);
  const shouldSend = args.includes("--send");
  const simIdx     = args.indexOf("--simulate");
  const simVerdict = simIdx >= 0 ? args[simIdx + 1]?.toUpperCase() : null;

  if (simVerdict && !["DO_NOT_TRUST", "CAUTION", "OK"].includes(simVerdict)) {
    console.error(`--simulate must be DO_NOT_TRUST, CAUTION, or OK. Got: ${simVerdict}`);
    process.exitCode = 1;
    return;
  }

  // Load config
  const env  = loadEnv();
  const pk   = env.CRE_ETH_PRIVATE_KEY;
  if (!pk) throw new Error("CRE_ETH_PRIVATE_KEY not set in stableguard-cre/.env");

  const rpc  = env.ARB_SEPOLIA_RPC || DEFAULT_RPC;
  const core = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "arbitrum-sepolia.json"), "utf8"));
  const wr   = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "arbitrum-sepolia-weekend-risk.json"), "utf8"));

  const receiverAddr  = wr.contracts.NVDADemoReceiver;
  const vaultAddr     = wr.contracts.NVDADemoVault;
  const forwarderAddr = core.params.keystoneForwarder;

  if (!receiverAddr) throw new Error("NVDADemoReceiver not in weekend-risk.json — run deploy scripts first");

  const provider  = new ethers.JsonRpcProvider(rpc);
  const wallet    = new ethers.Wallet(pk.startsWith("0x") ? pk : `0x${pk}`, provider);
  const forwarder = new ethers.Contract(forwarderAddr, FORWARDER_ABI, wallet);
  const vault     = new ethers.Contract(vaultAddr, VAULT_ABI, provider);

  // ── Fetch verdict ──────────────────────────────────────────────────────────
  let verdict, reason;
  if (simVerdict) {
    verdict = simVerdict;
    reason  = "(simulated)";
  } else {
    console.log(`Fetching ${RWA_WATCH_URL} ...`);
    const data = await fetchJson(RWA_WATCH_URL);
    verdict    = data.verdict;
    reason     = data.reason ?? "";
    console.log(`RWA Watch response: verdict=${verdict}  gap_pct=${data.gap_pct ?? "n/a"}`);
    console.log(`Reason: ${reason}`);
  }
  console.log();

  // ── Simulation banner ──────────────────────────────────────────────────────
  if (simVerdict) {
    console.log("┌─────────────────────────────────────────┐");
    console.log(`│  *** SIMULATED VERDICT (demo): ${simVerdict.padEnd(12)} ***  │`);
    console.log("└─────────────────────────────────────────┘");
    console.log();
  }

  // ── Map verdict → signal ───────────────────────────────────────────────────
  const mapping = VERDICT_MAP[verdict];
  if (!mapping) {
    console.log(`Verdict "${verdict}" → no report sent (UNKNOWN or NO_ORACLE — skip).`);
    return;
  }

  const { level, score, label } = mapping;
  const rawReport = buildRawReport(NVDA_COIN, level, score, wallet.address);

  // ── Vault state before ─────────────────────────────────────────────────────
  const stateBefore = await vaultStateStr(vault);
  console.log(`Vault state BEFORE:  ${stateBefore}`);
  console.log();

  // ── Report summary ─────────────────────────────────────────────────────────
  console.log(`Report to send:`);
  console.log(`  coin:        ${NVDA_COIN}`);
  console.log(`  verdict:     ${verdict}  →  signalLevel=${level} (${label})`);
  console.log(`  receiver:    ${receiverAddr}`);
  console.log(`  forwarder:   ${forwarderAddr}`);
  console.log(`  dry run:     ${!shouldSend}`);
  if (simVerdict) {
    console.log("  *** SIMULATED VERDICT (demo) ***");
  }
  console.log();

  if (!shouldSend) {
    console.log("DRY RUN — no transaction sent. Add --send to actually submit.");
    return;
  }

  // ── Receiver sanity-check ──────────────────────────────────────────────────
  if (receiverAddr.toLowerCase() !== wr.contracts.NVDADemoReceiver.toLowerCase()) {
    console.error("\nABORT: receiver address mismatch.");
    console.error(`  Expected (from JSON): ${wr.contracts.NVDADemoReceiver}`);
    console.error(`  About to send to:     ${receiverAddr}`);
    process.exitCode = 1;
    return;
  }

  // ── Pre-flight simulation ──────────────────────────────────────────────────
  // Two-stage preflight matching exactly what the real forwarder does on-chain:
  //   Stage 1: eth_call forwarder.report (from=wallet) — catches InvalidReport
  //            (rawReport < 109 bytes) before we waste gas.
  //   Stage 2: eth_call receiver.onReport(metadata, body) (from=forwarder) —
  //            catches every receiver revert: ReportTooOld, UnauthorizedForwarder,
  //            Panic(0x22) abi.decode, etc.  The forwarder wraps onReport in
  //            assembly call() so it never re-throws, making a staticCall on the
  //            forwarder useless; we must call the receiver directly.
  const KNOWN_SELS = {
    [ethers.id("UnauthorizedForwarder(address)").slice(0,10).toLowerCase()]:
      "UnauthorizedForwarder — receiver does not recognise this forwarder",
    [ethers.id("ReportTooOld(uint256,uint256,uint256)").slice(0,10).toLowerCase()]:
      "ReportTooOld — observedAt too old; report will be stale when mined",
    [ethers.id("ReportFromFuture(uint256,uint256)").slice(0,10).toLowerCase()]:
      "ReportFromFuture — observedAt is too far ahead of block timestamp",
    [ethers.id("DuplicateCoin(address)").slice(0,10).toLowerCase()]:
      "DuplicateCoin — same coin address listed twice in report",
    [ethers.id("InvalidMetadata(uint256)").slice(0,10).toLowerCase()]:
      "InvalidMetadata — workflow metadata too short",
    [ethers.id("InvalidReport()").slice(0,10).toLowerCase()]:
      "InvalidReport — rawReport < 109 bytes (missing Keystone metadata header)",
  };
  function decodeRevertMsg(err) {
    const data = err.data ?? err.info?.error?.data ?? err.info?.error?.error?.data;
    if (data && data.length >= 10) {
      const sel = data.slice(0, 10).toLowerCase();
      if (sel === "0x4e487b71") {
        const code = data.length >= 74 ? BigInt("0x" + data.slice(10, 74)) : -1n;
        return code === 0x22n
          ? "Panic(0x22) — abi.decode failed on report body (header/body split wrong?)"
          : `Panic(0x${code.toString(16)})`;
      }
      return KNOWN_SELS[sel] ?? `custom error ${data.slice(0, 10)}`;
    }
    return (err.shortMessage ?? err.message ?? String(err)).slice(0, 200);
  }

  // rawReport is a Uint8Array (from ethers.concat); slice into header+body parts
  const rawBytes    = ethers.getBytes(rawReport);
  const metadataHex = ethers.hexlify(rawBytes.slice(FORWARDER_METADATA_LENGTH, METADATA_LENGTH));
  const bodyHex     = ethers.hexlify(rawBytes.slice(METADATA_LENGTH));

  // Stage 1: call forwarder.report (from=wallet)
  console.log("Pre-flight stage 1: eth_call forwarder.report (from=wallet)...");
  {
    const fwdIface = new ethers.Interface([
      "function report(address receiver, bytes calldata rawReport, bytes calldata reportContext, bytes[] calldata signatures) external",
    ]);
    const fwdData = fwdIface.encodeFunctionData("report", [receiverAddr, rawReport, "0x", []]);
    try {
      await provider.call({ from: wallet.address, to: forwarderAddr, data: fwdData });
      console.log("  Stage 1 OK");
    } catch (err) {
      console.error(`  Stage 1 FAILED: ${decodeRevertMsg(err)}`);
      console.error("Transaction not sent.");
      process.exitCode = 1;
      return;
    }
  }

  // Stage 2: call receiver.onReport(metadata, body) (from=forwarder)
  // Also estimate gas at this stage — we cannot rely on estimateGas on forwarder.report()
  // because the forwarder swallows receiver reverts, making the outer tx always succeed.
  // estimateGas binary-searches for minimum gas where the OUTER tx doesn't revert, which
  // may be far less than what the receiver needs to complete (it just has to not OOG at
  // the forwarder level).  Instead we estimate directly on the receiver, then add overhead
  // for the two 63/64 EIP-150 gas reductions from report() → this.route() → call(gas()).
  let gasLimit;
  console.log("Pre-flight stage 2: eth_call + estimateGas receiver.onReport (from=forwarder)...");
  {
    const rcIface   = new ethers.Interface([
      "function onReport(bytes calldata metadata, bytes calldata report) external",
    ]);
    const rcData = rcIface.encodeFunctionData("onReport", [metadataHex, bodyHex]);
    try {
      await provider.call({ from: forwarderAddr, to: receiverAddr, data: rcData });
      console.log("  Stage 2 OK");
    } catch (err) {
      console.error(`  Stage 2 FAILED: ${decodeRevertMsg(err)}`);
      console.error("Transaction not sent.");
      process.exitCode = 1;
      return;
    }
    const receiverGas = await provider.estimateGas({ from: forwarderAddr, to: receiverAddr, data: rcData });
    // Add 100k overhead for: (a) two 63/64 EIP-150 reductions in the call chain
    // (report→this.route external call, then route→assembly call), (b) forwarder opcodes,
    // (c) ERC165 supportsInterface check in route().  Multiply by 1.5 for headroom.
    const FORWARDER_OVERHEAD = 100_000n;
    const MIN_GAS_LIMIT      = 1_500_000n;
    const estimated = BigInt(Math.ceil(Number(receiverGas + FORWARDER_OVERHEAD) * 1.5));
    gasLimit = estimated < MIN_GAS_LIMIT ? MIN_GAS_LIMIT : estimated;
    console.log(`  Receiver estimateGas: ${receiverGas.toString()}`);
    console.log(`  Sending with gasLimit: ${gasLimit.toString()} (receiver + overhead × 1.5, min 1,500,000)`);
  }
  console.log();

  // ── Send ───────────────────────────────────────────────────────────────────
  console.log("Sending via MockKeystoneForwarder.report(receiver, rawReport, '0x', [])...");
  if (simVerdict) {
    console.log("*** SIMULATED VERDICT (demo) — sending forced report ***");
  }
  const tx = await forwarder.report(receiverAddr, rawReport, "0x", [], { gasLimit });
  console.log("Tx hash:", tx.hash);
  console.log("Waiting for confirmation...");
  const receipt = await tx.wait();
  console.log(`Confirmed.  Block: ${receipt.blockNumber}`);
  console.log();

  // ── Decode ReportProcessed from forwarder log ──────────────────────────────
  const rpLog = receipt.logs.find(
    l => l.address.toLowerCase() === forwarderAddr.toLowerCase()
      && l.topics[0] === REPORT_PROCESSED_TOPIC
  );

  let reportAccepted;
  if (!rpLog) {
    reportAccepted = false;
    console.error("No ReportProcessed log found in receipt (forwarder did not emit).");
  } else {
    [reportAccepted] = ethers.AbiCoder.defaultAbiCoder().decode(["bool"], rpLog.data);
  }

  if (!reportAccepted) {
    console.error("╔═════════════════════════════════════════════════════════════╗");
    console.error("║  REPORT REJECTED BY RECEIVER — result=false                 ║");
    console.error("║  The receiver reverted; the forwarder swallowed the error.  ║");
    console.error("║  No event was created or advanced. Vault is unchanged.      ║");
    console.error("╚═════════════════════════════════════════════════════════════╝");
  } else {
    console.log("✓ Report accepted by receiver (result=true).");
  }
  console.log();

  // ── NVDA event state ───────────────────────────────────────────────────────
  const registry = new ethers.Contract(wr.contracts.NVDADemoEventRegistry, REGISTRY_ABI, provider);
  const eventId  = await registry.getActiveEventId(NVDA_COIN);
  if (eventId === ethers.ZeroHash) {
    console.log("NVDA event state:    none (no active event)");
  } else {
    const ev        = await registry.getDepegEvent(eventId);
    const stateName = STATE_NAMES[Number(ev.state)] ?? `unknown(${ev.state})`;
    console.log(`NVDA event state:    ${stateName}  (${eventId.slice(0, 18)}…)`);
  }
  console.log();

  // ── Vault state after ──────────────────────────────────────────────────────
  const stateAfter = await vaultStateStr(vault);
  console.log(`Vault state AFTER:   ${stateAfter}`);

  if (!reportAccepted) {
    process.exitCode = 1;
  }

  if (simVerdict) {
    console.log();
    console.log("*** SIMULATED VERDICT (demo) — report sent with forced verdict ***");
  }
}

main().catch(err => { console.error(err); process.exitCode = 1; });
