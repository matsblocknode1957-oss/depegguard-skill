"use strict";
/**
 * diagnose-nvda-receiver.js
 *
 * eth_call against NVDADemoReceiver.onReport() with from=forwarder to find the
 * real revert reason.  No keys, no transactions.
 *
 * Run:  node scripts/diagnose-nvda-receiver.js
 */

const { ethers } = require("../node_modules/ethers");

const RPC       = "https://sepolia-rollup.arbitrum.io/rpc";
const RECEIVER  = "0x0a58197964fbEd85613bB056eb5C0FC238aAC8d8";
const FORWARDER = "0xd41263567ddfead91504199b8c6c87371e83ca5d";
const NVDA_COIN = "0x000000000000000000000000000000004e564441";

const RECEIVER_ABI = [
  "function forwarder() external view returns (address)",
  "function maxReportAge() external view returns (uint256)",
  "function expectedWorkflowOwner() external view returns (address)",
  "function expectedWorkflowId() external view returns (bytes32)",
  "function reportCount() external view returns (uint256)",
  "function lastObservedAt() external view returns (uint256)",
  "function lastAcceptedObservedAt(address coin) external view returns (uint256)",
  "function vault() external view returns (address)",
  "function exposureRegistry() external view returns (address)",
  "function eventRegistry() external view returns (address)",
  "function holdLedger() external view returns (address)",
  "function morphoAdapter() external view returns (address)",
];

const ON_REPORT_IFACE = new ethers.Interface([
  "function onReport(bytes calldata metadata, bytes calldata report) external",
  "error UnauthorizedForwarder(address caller)",
  "error ReportTooOld(uint256 observedAt, uint256 blockTimestamp, uint256 maxAge)",
  "error ReportFromFuture(uint256 observedAt, uint256 blockTime)",
  "error DuplicateCoin(address coin)",
  "error InvalidMetadata(uint256 length)",
  "error UnauthorizedWorkflow(address workflowOwner, bytes32 workflowId)",
  "error UnauthorizedAdmin(address caller)",
  "error ZeroAddress()",
  "error Unauthorized()",
]);

function decodeRevert(revertData) {
  if (!revertData || revertData === "0x" || revertData.length < 10) {
    return "(empty revert — panic, out-of-gas, or bare revert())";
  }
  const sel = revertData.slice(0, 10).toLowerCase();

  if (sel === "0x4e487b71") {
    const code = BigInt("0x" + revertData.slice(10, 74));
    const PANIC = {
      0x01n:"assert", 0x11n:"overflow", 0x12n:"div-zero", 0x21n:"invalid enum",
      0x22n:"abi.decode on wrong data", 0x31n:"pop empty", 0x32n:"array bounds",
      0x41n:"too much memory", 0x51n:"zero fn ptr",
    };
    return `Panic(0x${code.toString(16)}): ${PANIC[code] ?? "unknown panic code"}`;
  }
  if (sel === "0x08c379a0") {
    try {
      const [msg] = ethers.AbiCoder.defaultAbiCoder().decode(["string"], "0x" + revertData.slice(10));
      return `Error("${msg}")`;
    } catch {}
  }
  for (const frag of ON_REPORT_IFACE.fragments) {
    if (frag.type !== "error") continue;
    const fragSel = ON_REPORT_IFACE.getError(frag.name)?.selector?.toLowerCase();
    if (fragSel && revertData.toLowerCase().startsWith(fragSel)) {
      try {
        const dec = ON_REPORT_IFACE.decodeErrorResult(frag.name, revertData);
        const args = [...dec].map(v => v.toString());
        return `${frag.name}(${args.join(", ")})`;
      } catch {
        return `${frag.name}(decode failed) — raw: ${revertData.slice(0, 130)}`;
      }
    }
  }
  return `unknown selector ${sel}  full: ${revertData.slice(0, 200)}`;
}

async function tryOnReport(provider, label, metadata, report) {
  const data = ON_REPORT_IFACE.encodeFunctionData("onReport", [
    ethers.hexlify(metadata),
    ethers.hexlify(report),
  ]);
  process.stdout.write(`  [${label}] ... `);
  try {
    const result = await provider.call({ from: FORWARDER, to: RECEIVER, data });
    console.log(`SUCCESS (no revert). Return: ${result.slice(0, 60) || "(empty)"}`);
    return { ok: true };
  } catch (err) {
    const raw = err.data ?? err.info?.error?.data ?? err.info?.error?.error?.data ?? "";
    const decoded = decodeRevert(raw);
    console.log(`REVERTED → ${decoded}`);
    return { ok: false, raw, decoded };
  }
}

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC);
  const block    = await provider.getBlock("latest");
  console.log(`\nArbitrum Sepolia — block ${block.number}  ts=${new Date(block.timestamp * 1000).toISOString()}\n`);

  // ── 1. Receiver configuration ────────────────────────────────────────────────
  console.log("── 1. NVDADemoReceiver configuration ───────────────────────────");
  const rcvr = new ethers.Contract(RECEIVER, RECEIVER_ABI, provider);
  const [
    storedFwd, maxAge, expOwner, expId,
    reportCount, lastObs, lastAccepted,
    vaultAddr, expRegAddr, evRegAddr, holdAddr, morphoAddr,
  ] = await Promise.all([
    rcvr.forwarder(),
    rcvr.maxReportAge(),
    rcvr.expectedWorkflowOwner(),
    rcvr.expectedWorkflowId(),
    rcvr.reportCount(),
    rcvr.lastObservedAt(),
    rcvr.lastAcceptedObservedAt(NVDA_COIN),
    rcvr.vault(),
    rcvr.exposureRegistry(),
    rcvr.eventRegistry(),
    rcvr.holdLedger(),
    rcvr.morphoAdapter(),
  ]);

  const fwdMatch = storedFwd.toLowerCase() === FORWARDER.toLowerCase();
  console.log(`  forwarder():              ${storedFwd}  ${fwdMatch ? "✓ MATCHES" : "✗ MISMATCH"}`);
  console.log(`  maxReportAge():           ${maxAge}s`);
  console.log(`  expectedWorkflowOwner():  ${expOwner}  ${expOwner === ethers.ZeroAddress ? "(zero — check skipped)" : "⚠ ACTIVE CHECK"}`);
  console.log(`  expectedWorkflowId():     ${expId}  ${expId === ethers.ZeroHash ? "(zero — check skipped)" : "⚠ ACTIVE CHECK"}`);
  console.log(`  reportCount():            ${reportCount}`);
  console.log(`  lastObservedAt():         ${new Date(Number(lastObs) * 1000).toISOString()}`);
  console.log(`  lastAcceptedObservedAt(NVDA_COIN): ${lastAccepted} (${new Date(Number(lastAccepted) * 1000).toISOString()})`);
  console.log(`  vault():                  ${vaultAddr}`);
  console.log(`  exposureRegistry():       ${expRegAddr}`);
  console.log(`  eventRegistry():          ${evRegAddr}`);
  console.log(`  holdLedger():             ${holdAddr}`);
  console.log(`  morphoAdapter():          ${morphoAddr}`);
  console.log();

  // ── 2. Build rawReport (CAUTION: level=1, score=1) ──────────────────────────
  console.log("── 2. Build rawReport (CAUTION, level=1, score=1) ──────────────");
  const coder      = ethers.AbiCoder.defaultAbiCoder();
  const level      = 1;
  const score      = 1;
  const price18    = 940_000_000_000_000_000n;
  const devBps     = 600n;
  const observedAt = BigInt(block.timestamp);  // use latest block ts (not future, not stale)

  const rawReport = coder.encode(
    ["address[]","uint256[]","uint256[]","uint8[]","bytes[]","uint8","uint8","uint256"],
    [[NVDA_COIN],[price18],[devBps],[level],["0x"],score,0,observedAt]
  );

  console.log(`  NVDA_COIN:   ${NVDA_COIN}`);
  console.log(`  price18:     ${price18}`);
  console.log(`  devBps:      ${devBps}`);
  console.log(`  level:       ${level}`);
  console.log(`  score:       ${score}`);
  console.log(`  observedAt:  ${observedAt} (block.timestamp — age=0)`);
  console.log(`  rawReport:   ${rawReport.length / 2 - 1} bytes`);
  console.log();

  // Verify our rawReport is itself ABI-decodable
  try {
    coder.decode(
      ["address[]","uint256[]","uint256[]","uint8[]","bytes[]","uint8","uint8","uint256"],
      rawReport
    );
    console.log("  ✓ rawReport is ABI-decodable\n");
  } catch (e) {
    console.log(`  ✗ rawReport ABI decode FAILED: ${e.message}\n`);
  }

  // Also verify lastAccepted comparison (stale-skip guard)
  const nowTs = BigInt(block.timestamp);
  if (observedAt <= lastAccepted) {
    console.log(`  ⚠  lastAcceptedObservedAt(${lastAccepted}) >= observedAt(${observedAt})`);
    console.log("     → coin would be skipped (stale), but this does NOT revert — only emits CoinReportSkippedStale\n");
  } else {
    console.log(`  ✓  observedAt(${observedAt}) > lastAcceptedObservedAt(${lastAccepted}) — stale check passes\n`);
  }

  // ── 3. eth_call: try both arg orderings ─────────────────────────────────────
  console.log("── 3. eth_call against NVDADemoReceiver (from=FORWARDER) ───────");
  console.log("  Trying metadata=\"0x\", report=rawReport  (deployed forwarder swaps → this order):");
  const r1 = await tryOnReport(provider, 'meta="0x", report=rawReport', "0x", rawReport);

  console.log("  Trying metadata=rawReport, report=\"0x\"  (if deployed forwarder passes IN ORDER):");
  const r2 = await tryOnReport(provider, "meta=rawReport, report=\"0x\"", rawReport, "0x");

  console.log();

  // ── 4. Summary ───────────────────────────────────────────────────────────────
  console.log("── 4. Summary ──────────────────────────────────────────────────");
  if (r1.ok) {
    console.log("  ✓ meta=\"0x\", report=rawReport → SUCCESS");
    console.log("    relay-nvda.js encoding is CORRECT. The on-chain revert must have been a timing issue.");
    console.log("    Fixing the preflight to eth_call receiver (from=forwarder) will catch future staleness.");
  } else if (r2.ok) {
    console.log("  ✗ meta=\"0x\", report=rawReport → REVERTED");
    console.log("  ✓ meta=rawReport, report=\"0x\" → SUCCESS");
    console.log("    → deployed forwarder passes args IN ORDER (NOT swapped).");
    console.log("    → relay-nvda.js must pass rawReport as reportContext (3rd arg) instead of 2nd.");
    console.log("    → local MockKeystoneForwarder.sol must be updated to match (do NOT swap).");
  } else {
    console.log(`  ✗ meta="0x", report=rawReport → ${r1.decoded}`);
    console.log(`  ✗ meta=rawReport, report="0x" → ${r2.decoded}`);
    console.log("    → Both orderings fail. The revert is NOT an arg-order problem.");
    if (!fwdMatch) {
      console.log("    → LIKELY CAUSE: UnauthorizedForwarder — stored forwarder ≠ FORWARDER used in eth_call");
    }
  }
  console.log();
}

main().catch(e => { console.error(e); process.exit(1); });
