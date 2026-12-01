"use strict";
const fs     = require("fs");
const path   = require("path");
const crypto = require("crypto");
/**
 * nvda-demo.test.js
 *
 * Hardhat integration test for the NVDA weekend-risk demo stack.
 * Runs entirely on the local Hardhat network — no testnet needed.
 *
 * Deploys the same contracts as the weekend-risk deploy scripts
 * (DepegEventRegistry with recoveryCooldown=60s, DEPOSIT_ONLY_FREEZE mode)
 * and runs the full detect-to-protect-to-recover cycle.
 */

const { ethers } = require("hardhat");
const { expect } = require("chai");
const { time }   = require("@nomicfoundation/hardhat-network-helpers");

// ── Helpers ───────────────────────────────────────────────────────────────────

const coder = ethers.AbiCoder.defaultAbiCoder();

function findEvent(receipt, iface, name) {
  return receipt.logs
    .map(l => { try { return iface.parseLog(l); } catch { return null; } })
    .filter(e => e && e.name === name);
}

let _ts;
function encodeReport(coin, signalLevel, compositeScore) {
  const observedAt  = ++_ts;
  const price18     = signalLevel > 0 ? 940_000_000_000_000_000n : 1_000_000_000_000_000_000n;
  const deviationBps = signalLevel > 0 ? 600n : 0n;
  return coder.encode(
    ["address[]","uint256[]","uint256[]","uint8[]","bytes[]","uint8","uint8","uint256"],
    [[coin],[price18],[deviationBps],[signalLevel],["0x"],compositeScore,0,observedAt]
  );
}

async function sendReport(forwarder, receiverContract, coin, level, score) {
  const rawReport = encodeReport(coin, level, score);
  const tx = await receiverContract.connect(forwarder).onReport("0x", rawReport);
  return tx.wait();
}

// Header layout constants (must match MockKeystoneForwarder.sol)
const METADATA_LENGTH           = 109;
const FORWARDER_METADATA_LENGTH = 45;

// buildRawReport — prepends the 109-byte Chainlink Keystone metadata header to
// the ABI-encoded report body.  overrideObservedAt allows injecting a stale ts.
function buildRawReport(coin, signalLevel, compositeScore, overrideObservedAt) {
  const observedAt   = overrideObservedAt !== undefined ? overrideObservedAt : ++_ts;
  const price18      = signalLevel > 0 ? 940_000_000_000_000_000n : 1_000_000_000_000_000_000n;
  const deviationBps = signalLevel > 0 ? 600n : 0n;
  const body = coder.encode(
    ["address[]","uint256[]","uint256[]","uint8[]","bytes[]","uint8","uint8","uint256"],
    [[coin],[price18],[deviationBps],[signalLevel],["0x"],compositeScore,0,observedAt]
  );

  // 109-byte header — matches _getMetadata assembly offsets in MockKeystoneForwarder.sol:
  // [0]      version
  // [1:33]   workflowExecutionId (random bytes32)
  // [33:37]  timestamp (uint32 big-endian)
  // [37:45]  donId + donConfigVersion — zero for mock
  // [45:77]  workflowCID (FORWARDER_METADATA_LENGTH starts here)
  // [77:87]  workflowName (bytes10)
  // [87:107] workflowOwner (address) — zero; guard skipped when expectedWorkflowOwner=0
  // [107:109] reportId (bytes2)
  const header = Buffer.alloc(METADATA_LENGTH, 0);
  header[0] = 0x01;
  crypto.randomBytes(32).copy(header, 1);
  const ts = Number(observedAt);
  header[33] = (ts >>> 24) & 0xff;
  header[34] = (ts >>> 16) & 0xff;
  header[35] = (ts >>>  8) & 0xff;
  header[36] = (ts       ) & 0xff;
  Buffer.from(ethers.getBytes(ethers.id("NVDA-relay-v1"))).copy(header, 45);
  Buffer.from("nvda-relay").copy(header, 77);
  header[107] = 0x00;
  header[108] = 0x01;

  return ethers.concat([header, body]);
}

// ── Constants ─────────────────────────────────────────────────────────────────

const NVDA_COIN              = "0x000000000000000000000000000000004e564441";
const NVDA_SYM               = ethers.zeroPadValue(NVDA_COIN, 32);
const PAUSE_COORDINATOR_ROLE = ethers.id("PAUSE_COORDINATOR_ROLE");
const GOVERNANCE_ROLE        = ethers.id("GOVERNANCE_ROLE");
const REPORTER_ROLE          = ethers.id("REPORTER_ROLE");
const ACTION_ROLE            = ethers.id("ACTION_ROLE");

const WATCH_THRESHOLD     = 1;
const CONFIRMED_THRESHOLD = 2;
const STABILITY_WINDOW    = 3;
const EVENT_TTL           = 86400n;
const PENDING_TTL         = 300n;
const RECOVERY_COOLDOWN   = 60n;      // 1 min — matches demo deploy
const MAX_REPORT_AGE      = 604800n;  // 7 days — generous for local tests
const LOCAL_CHAIN_SEL     = 1n;
const FREEZE_MODE_DEPOSIT_ONLY = 1;

// ── Suite ─────────────────────────────────────────────────────────────────────

describe("NVDA Demo — detect-to-protect-to-recover (ERC-4626, DEPOSIT_ONLY_FREEZE)", function () {
  let governance, forwarderSigner, stranger;
  let exposureReg, eventReg, holdLedger, asset, vault, receiver;

  beforeEach(async function () {
    [governance, forwarderSigner, stranger] = await ethers.getSigners();

    _ts = BigInt((await ethers.provider.getBlock("latest")).timestamp) - 1000n;

    // ExposureRegistry
    const ExpRegFactory = await ethers.getContractFactory("ExposureRegistry");
    exposureReg = await ExpRegFactory.deploy(governance.address);

    // DepegEventRegistry (recoveryCooldown=60 — matches demo deploy)
    const DepegRegFactory = await ethers.getContractFactory("DepegEventRegistry");
    eventReg = await DepegRegFactory.deploy(
      governance.address,
      WATCH_THRESHOLD,
      CONFIRMED_THRESHOLD,
      STABILITY_WINDOW,
      EVENT_TTL,
      PENDING_TTL,
      RECOVERY_COOLDOWN
    );

    // ProtectionHoldLedger
    const HoldLedgerFactory = await ethers.getContractFactory("ProtectionHoldLedger");
    holdLedger = await HoldLedgerFactory.deploy(governance.address, governance.address);

    // MockERC20 as vault asset
    const MockERC20Factory = await ethers.getContractFactory("MockERC20");
    asset = await MockERC20Factory.deploy("Mock USDC", "mUSDC", 6);

    // StableGuardVault (sgNVDA)
    const VaultFactory = await ethers.getContractFactory("StableGuardVault");
    vault = await VaultFactory.deploy(
      await asset.getAddress(),
      "StableGuard NVDA Demo Vault",
      "sgNVDA",
      governance.address
    );

    // StableGuardCREReceiver
    const ReceiverFactory = await ethers.getContractFactory("StableGuardCREReceiver");
    receiver = await ReceiverFactory.deploy(
      forwarderSigner.address,
      await exposureReg.getAddress(),
      await eventReg.getAddress(),
      await vault.getAddress(),
      LOCAL_CHAIN_SEL,
      await holdLedger.getAddress(),
      MAX_REPORT_AGE
    );

    // Wire
    await eventReg.connect(governance).setHoldLedger(await holdLedger.getAddress());
    await eventReg.connect(governance).transferController(await receiver.getAddress());
    await holdLedger.connect(governance).transferCoordinator(await receiver.getAddress());
    await vault.connect(governance).grantRole(PAUSE_COORDINATOR_ROLE, await receiver.getAddress());

    // Register NVDA exposure with DEPOSIT_ONLY_FREEZE
    await exposureReg.connect(governance).registerExposure(await vault.getAddress(), NVDA_SYM);
    await exposureReg.connect(governance).setFreezeMode(await vault.getAddress(), FREEZE_MODE_DEPOSIT_ONLY);
  });

  // ── 1. Initial state ─────────────────────────────────────────────────────

  it("vault is fully open before any report", async function () {
    expect(await vault.paused()).to.equal(false, "paused must be false");
    expect(await vault.depositsFrozen()).to.equal(false, "depositsFrozen must be false");
  });

  it("stack is correctly wired after deploy", async function () {
    const receiverAddr = await receiver.getAddress();
    const [rOk, aOk, pOk, coord] = await Promise.all([
      eventReg.hasRole(REPORTER_ROLE,          receiverAddr),
      eventReg.hasRole(ACTION_ROLE,            receiverAddr),
      eventReg.hasRole(PAUSE_COORDINATOR_ROLE, receiverAddr),  // registry-level role
      holdLedger.coordinator(),
    ]);
    expect(rOk).to.equal(true,  "receiver must have REPORTER_ROLE");
    expect(aOk).to.equal(true,  "receiver must have ACTION_ROLE");
    expect(pOk).to.equal(true,  "receiver must have PAUSE_COORDINATOR_ROLE (registry)");
    expect(coord.toLowerCase()).to.equal(
      receiverAddr.toLowerCase(), "holdLedger coordinator must be receiver"
    );
  });

  // ── 2. Report from wrong caller ──────────────────────────────────────────

  it("rejects onReport from non-forwarder address", async function () {
    const rawReport = encodeReport(NVDA_COIN, 3, 3);
    await expect(
      receiver.connect(stranger).onReport("0x", rawReport)
    ).to.be.reverted;
  });

  // ── 2b. Relay arg-order guard ─────────────────────────────────────────────
  //
  // MockKeystoneForwarder.report(receiver, rawReport, reportContext, sigs) calls
  // receiver.onReport(reportContext, rawReport) — the args are SWAPPED.
  // The receiver abi.decodes its SECOND param, so the ABI payload must go into
  // rawReport (arg2) and "0x" into reportContext (arg3).
  //
  // These two tests call onReport directly (bypassing the forwarder) to confirm
  // which arg order the receiver requires.  The forwarder-path test below verifies
  // that relay-nvda.js's forwarder.report(receiver, rawReport, "0x", []) call
  // sends data through correctly end-to-end.

  it("onReport(rawReport, '0x') reverts — wrong receiver arg order", async function () {
    const rawReport = encodeReport(NVDA_COIN, 1, 1);
    await expect(
      receiver.connect(forwarderSigner).onReport(rawReport, "0x")
    ).to.be.reverted;
  });

  it("onReport('0x', rawReport) succeeds — correct receiver arg order", async function () {
    const rawReport = encodeReport(NVDA_COIN, 1, 1);
    await expect(
      receiver.connect(forwarderSigner).onReport("0x", rawReport)
    ).to.not.be.reverted;
    const eventId = await eventReg.getActiveEventId(NVDA_COIN);
    expect(eventId).to.not.equal(ethers.ZeroHash, "event must be created");
  });

  // ── 3. WATCH state — no freeze ───────────────────────────────────────────

  it("1 CRITICAL report opens WATCH event but does not freeze vault", async function () {
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 1, 1);
    expect(await vault.depositsFrozen()).to.equal(false, "WATCH must not freeze");
    expect(await vault.paused()).to.equal(false);
  });

  // ── 4. CONFIRMED_DEPEG → DEPOSIT_ONLY_FREEZE ────────────────────────────

  it("2 CRITICAL reports trigger DEPOSIT_ONLY_FREEZE (depositsFrozen=true, paused=false)", async function () {
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 1, 1); // WATCH
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 3, 3); // CONFIRMED_DEPEG
    expect(await vault.depositsFrozen()).to.equal(true,  "deposits must be frozen");
    expect(await vault.paused()).to.equal(false, "full pause must NOT be set for DEPOSIT_ONLY");
  });

  // ── 5. 3 × STABLE → auto-recovery, vault unpauses ───────────────────────

  it("3 STABLE reports unfreeze vault deposits (auto-recovery, no human action)", async function () {
    // Freeze
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 1, 1);
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 3, 3);
    expect(await vault.depositsFrozen()).to.equal(true);

    // Recover — 3 consecutive stable reports hit stabilityWindow=3
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 0, 0);
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 0, 0);
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 0, 0);

    // Vault unpauses immediately after the 3rd stable report
    expect(await vault.depositsFrozen()).to.equal(false, "deposits must be unfrozen after 3 stable");
  });

  // ── 6. finalizeRecovery + NORMAL after 60s cooldown ─────────────────────

  it("event terminates to NORMAL after 60s cooldown + 1 more stable report", async function () {
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 1, 1);
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 3, 3);

    await sendReport(forwarderSigner, receiver, NVDA_COIN, 0, 0);
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 0, 0);
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 0, 0);
    // vault already unpaused at this point

    // Advance clock past 60s recoveryCooldown
    await time.increase(60);
    _ts = BigInt((await ethers.provider.getBlock("latest")).timestamp) - 10n;

    const receipt = await sendReport(forwarderSigner, receiver, NVDA_COIN, 0, 0);
    const termEvents = findEvent(receipt, eventReg.interface, "EventTerminated");
    expect(termEvents.length).to.equal(1, "EventTerminated must fire");
    expect(termEvents[0].args.terminal).to.equal(7n, "terminal state must be NORMAL (7)");
    expect(await vault.depositsFrozen()).to.equal(false, "vault must still be open at NORMAL");
  });

  // ── 7. Full cycle, then repeat depeg re-freezes ──────────────────────────

  it("second depeg re-freezes vault after full recovery cycle", async function () {
    // Cycle 1: freeze → recover → NORMAL
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 1, 1);
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 3, 3);
    for (let i = 0; i < 3; i++) {
      await sendReport(forwarderSigner, receiver, NVDA_COIN, 0, 0);
    }
    await time.increase(60);
    _ts = BigInt((await ethers.provider.getBlock("latest")).timestamp) - 10n;
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 0, 0); // NORMAL
    expect(await vault.depositsFrozen()).to.equal(false, "cycle 1 must leave vault open");

    // Cycle 2: new depeg re-freezes
    _ts = BigInt((await ethers.provider.getBlock("latest")).timestamp) - 1n;
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 1, 1);
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 3, 3);
    expect(await vault.depositsFrozen()).to.equal(true, "cycle 2 must re-freeze deposits");
  });

  // ── 8. CAUTION report (level=1) opens WATCH, does not freeze ─────────────

  it("CAUTION-level report (signalLevel=1, compositeScore=1) opens WATCH without freezing", async function () {
    // A single level-1 report opens WATCH (watchThreshold=1) but needs
    // compositeScore >= confirmedThreshold=2 to advance to CONFIRMED_DEPEG.
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 1, 1); // WATCH
    expect(await vault.depositsFrozen()).to.equal(false);
  });

  // ── 9. hold count returns to zero after recovery ──────────────────────────

  it("active hold count is 0 before depeg and 0 after recovery", async function () {
    expect(await holdLedger.activeHoldCount(await vault.getAddress())).to.equal(0n);

    await sendReport(forwarderSigner, receiver, NVDA_COIN, 1, 1);
    await sendReport(forwarderSigner, receiver, NVDA_COIN, 3, 3);
    expect(await holdLedger.activeHoldCount(await vault.getAddress())).to.equal(1n);

    for (let i = 0; i < 3; i++) {
      await sendReport(forwarderSigner, receiver, NVDA_COIN, 0, 0);
    }
    // Hold released during auto-recovery
    expect(await holdLedger.activeHoldCount(await vault.getAddress())).to.equal(0n);
  });
});

// ── Guard — protected address set ─────────────────────────────────────────────
//
// Duplicates _shared.mjs buildProtectedSet logic without ESM import.

describe("Guard — buildProtectedSet covers all existing stacks", function () {
  const ROOT = path.resolve(__dirname, "..");

  function buildProtectedSet() {
    const core = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "arbitrum-sepolia.json"), "utf8"));
    const demo = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "arbitrum-sepolia-demo.json"), "utf8"));
    const v2   = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "arbitrum-sepolia-demo-v2.json"), "utf8"));
    const addrs = new Set();
    for (const v of Object.values(core.contracts)) addrs.add(v.toLowerCase());
    for (const v of Object.values(demo.contracts)) addrs.add(v.toLowerCase());
    for (const v of Object.values(v2.contracts))   addrs.add(v.toLowerCase());
    addrs.delete(core.contracts.ExposureRegistry.toLowerCase());
    return addrs;
  }

  // addresses that MUST be blocked
  const BLOCKED = {
    "USDC StableGuardCREReceiver":  "0x22a8588Bbe66Bc393187DA8ce06229551803106b",
    "USDC DepegEventRegistry":      "0xFd7B8e800b7e550422661feDaCb43fE19F705DaF",
    "USDC ProtectionHoldLedger":    "0xbE3C970230b3D6A12a52a7D06Fa6EBA5de19037A",
    "USDC StableGuardVault":        "0x85f5506f55C4c8f2F61DE1D5A833E3d58Dcf6bE9",
    "Morpho MorphoCREReceiver (v2)":"0xB7C7450FB4C3624Ef21054d044B8d208AdE4da6b",
    "Morpho MorphoCREReceiver (v1)":"0x9E44d655c8958Cbb080030047948BA2857b10458",
    "Morpho MorphoSentinelAdapter": "0xe940A8E01DbD27414eFB28e13625E126aA382C89",
    "Morpho DepegEventRegistry":    "0x7fC227856Ca02DF2B27aAAab2e709104e6b18385",
  };

  // addresses that MUST be allowed (shared call targets, never protected)
  const ALLOWED = {
    "ExposureRegistry (shared admin target)": "0xc961c43a86b101017900045e6Fc3a73F649C295C",
    "MockKeystoneForwarder (params, not contracts)": "0xd41263567ddfead91504199b8c6c87371e83ca5d",
  };

  for (const [label, addr] of Object.entries(BLOCKED)) {
    it(`blocks ${label}`, function () {
      const set = buildProtectedSet();
      expect(set.has(addr.toLowerCase()), `${label} must be in protected set`).to.equal(true);
    });
  }

  for (const [label, addr] of Object.entries(ALLOWED)) {
    it(`allows ${label}`, function () {
      const set = buildProtectedSet();
      expect(set.has(addr.toLowerCase()), `${label} must NOT be in protected set`).to.equal(false);
    });
  }
});

// ── MockKeystoneForwarder forwarder-path tests ────────────────────────────────
//
// The earlier NVDA Demo suite calls receiver.onReport() directly and skips the
// forwarder entirely.  These tests send through MockKeystoneForwarder.report()
// using the same encoding that relay-nvda.js uses, confirming that the
// forwarder-to-receiver plumbing is correct end-to-end.
//
// Source: smartcontractkit/chainlink-evm contracts/cre/src/dev/MockKeystoneForwarder.sol
// rawReport = 109-byte Keystone metadata header + ABI body.
// report() slices: metadata = rawReport[45:109], validatedReport = rawReport[109:]
// then calls receiver.onReport(metadata, validatedReport).
// Passing rawReport < 109 bytes reverts with InvalidReport().

describe("NVDA Demo — MockKeystoneForwarder forwarder-path", function () {
  let governance, alice;
  let exposureReg, eventReg, holdLedger, asset, vault, receiver, mockForwarder;

  beforeEach(async function () {
    [governance, alice] = await ethers.getSigners();
    _ts = BigInt((await ethers.provider.getBlock("latest")).timestamp) - 1000n;

    const MockFwdFactory    = await ethers.getContractFactory("MockKeystoneForwarder");
    mockForwarder = await MockFwdFactory.deploy();

    const ExpRegFactory     = await ethers.getContractFactory("ExposureRegistry");
    exposureReg = await ExpRegFactory.deploy(governance.address);

    const DepegRegFactory   = await ethers.getContractFactory("DepegEventRegistry");
    eventReg = await DepegRegFactory.deploy(
      governance.address, WATCH_THRESHOLD, CONFIRMED_THRESHOLD,
      STABILITY_WINDOW, EVENT_TTL, PENDING_TTL, RECOVERY_COOLDOWN
    );

    const HoldLedgerFactory = await ethers.getContractFactory("ProtectionHoldLedger");
    holdLedger = await HoldLedgerFactory.deploy(governance.address, governance.address);

    const MockERC20Factory  = await ethers.getContractFactory("MockERC20");
    asset = await MockERC20Factory.deploy("Mock USDC", "mUSDC", 6);

    const VaultFactory      = await ethers.getContractFactory("StableGuardVault");
    vault = await VaultFactory.deploy(
      await asset.getAddress(), "StableGuard NVDA Demo Vault", "sgNVDA", governance.address
    );

    // Receiver wired to the local MockKeystoneForwarder
    const ReceiverFactory   = await ethers.getContractFactory("StableGuardCREReceiver");
    receiver = await ReceiverFactory.deploy(
      await mockForwarder.getAddress(),
      await exposureReg.getAddress(),
      await eventReg.getAddress(),
      await vault.getAddress(),
      LOCAL_CHAIN_SEL,
      await holdLedger.getAddress(),
      MAX_REPORT_AGE
    );

    await eventReg.connect(governance).setHoldLedger(await holdLedger.getAddress());
    await eventReg.connect(governance).transferController(await receiver.getAddress());
    await holdLedger.connect(governance).transferCoordinator(await receiver.getAddress());
    await vault.connect(governance).grantRole(PAUSE_COORDINATOR_ROLE, await receiver.getAddress());
    await exposureReg.connect(governance).registerExposure(await vault.getAddress(), NVDA_SYM);
    await exposureReg.connect(governance).setFreezeMode(await vault.getAddress(), FREEZE_MODE_DEPOSIT_ONLY);
  });

  it("CAUTION report opens WATCH via forwarder.report(receiver, rawReport, '0x', [])", async function () {
    // rawReport = 109-byte header + ABI body, matching relay-nvda.js buildRawReport()
    const rawReport = buildRawReport(NVDA_COIN, 1, 1);
    await mockForwarder.connect(alice).report(
      await receiver.getAddress(),
      rawReport,
      "0x",
      []
    );

    const eventId = await eventReg.getActiveEventId(NVDA_COIN);
    expect(eventId).to.not.equal(ethers.ZeroHash, "WATCH event must be opened on CAUTION");
  });

  it("short rawReport (< 109 bytes) reverts with InvalidReport()", async function () {
    // The forwarder requires rawReport.length >= METADATA_LENGTH (109).
    // An empty rawReport is rejected before the receiver is ever called.
    await expect(
      mockForwarder.connect(alice).report(
        await receiver.getAddress(),
        "0x",   // 0 bytes — rejected immediately with InvalidReport()
        "0x",
        []
      )
    ).to.be.revertedWithCustomError(mockForwarder, "InvalidReport");
  });

  it("CAUTION report: ReportProcessed emits success=true and reportCount increments to 1", async function () {
    // Explicit check that would have caught the on-chain failure where ReportProcessed
    // emitted success=false because rawReport had no metadata header and the forwarder
    // passed misaligned bytes to onReport, triggering Panic(0x22) in abi.decode.
    const rawReport = buildRawReport(NVDA_COIN, 1, 1);
    const tx      = await mockForwarder.connect(alice).report(
      await receiver.getAddress(), rawReport, "0x", []
    );
    const receipt = await tx.wait();

    const fwdAddr = (await mockForwarder.getAddress()).toLowerCase();
    const rpLog   = receipt.logs.find(l => l.address.toLowerCase() === fwdAddr);
    expect(rpLog, "ReportProcessed log must exist").to.not.be.undefined;
    const decoded = mockForwarder.interface.parseLog(rpLog);
    expect(decoded.name).to.equal("ReportProcessed");
    expect(decoded.args.result, "receiver must accept report (result=true)").to.equal(true);

    const count = await receiver.reportCount();
    expect(count).to.equal(1n, "reportCount must be 1 after one accepted report");
  });

  it("stale report: ReportProcessed success=false, reportCount stays 0 (old staticCall preflight would have missed this)", async function () {
    // Deploy a receiver with maxReportAge=1s to easily trigger ReportTooOld.
    // This demonstrates why the preflight must eth_call the RECEIVER directly
    // rather than staticCall the forwarder: the forwarder try/catch absorbs the
    // receiver revert, so staticCall on the forwarder always returns without throwing.
    const ReceiverFactory = await ethers.getContractFactory("StableGuardCREReceiver");
    const tightReceiver   = await ReceiverFactory.deploy(
      await mockForwarder.getAddress(),
      await exposureReg.getAddress(),
      await eventReg.getAddress(),
      await vault.getAddress(),
      LOCAL_CHAIN_SEL,
      await holdLedger.getAddress(),
      1n                 // maxReportAge = 1 second
    );

    const blockTs        = BigInt((await ethers.provider.getBlock("latest")).timestamp);
    const staleObsAt     = blockTs - 2n;  // 2 seconds old → exceeds maxReportAge=1
    const staleRawReport = buildRawReport(NVDA_COIN, 1, 1, staleObsAt);

    // Old preflight: staticCall on forwarder — passes silently even though receiver will
    // reject with ReportTooOld.  The forwarder catches the revert in assembly call(),
    // stores success=false, and returns without throwing.
    await expect(
      mockForwarder.report.staticCall(await tightReceiver.getAddress(), staleRawReport, "0x", [])
    ).not.to.be.reverted;

    // Actual send: forwarder emits ReportProcessed(success=false) — receiver reverted
    const tx      = await mockForwarder.connect(alice).report(
      await tightReceiver.getAddress(), staleRawReport, "0x", []
    );
    const receipt = await tx.wait();

    const fwdAddr = (await mockForwarder.getAddress()).toLowerCase();
    const rpLog   = receipt.logs.find(l => l.address.toLowerCase() === fwdAddr);
    expect(rpLog, "ReportProcessed log must exist").to.not.be.undefined;
    const decoded = mockForwarder.interface.parseLog(rpLog);
    expect(decoded.args.result, "stale report must be rejected (result=false)").to.equal(false);

    const count = await tightReceiver.reportCount();
    expect(count).to.equal(0n, "reportCount must be 0 — receiver never ran reportCount++");
  });

  it("DO_NOT_TRUST: too-low gasLimit gives result=false; relay-computed gasLimit gives result=true and freezes vault", async function () {
    // Mirror the on-chain scenario: CAUTION first (opens WATCH event), then DO_NOT_TRUST.
    await mockForwarder.connect(alice).report(
      await receiver.getAddress(), buildRawReport(NVDA_COIN, 1, 1), "0x", []
    );

    // ── Estimate receiver gas now that WATCH event is open ─────────────────────
    // Estimate against the current state (WATCH open) so both gas limits are
    // computed against the actual DO_NOT_TRUST execution path.
    const rcIface = new ethers.Interface([
      "function onReport(bytes calldata metadata, bytes calldata report) external",
    ]);
    const dntReport1   = buildRawReport(NVDA_COIN, 3, 3);
    const dntBytes1    = ethers.getBytes(dntReport1);
    const metaHex1     = ethers.hexlify(dntBytes1.slice(FORWARDER_METADATA_LENGTH, METADATA_LENGTH));
    const bodyHex1     = ethers.hexlify(dntBytes1.slice(METADATA_LENGTH));
    const rcData1      = rcIface.encodeFunctionData("onReport", [metaHex1, bodyHex1]);
    const receiverGas  = await ethers.provider.estimateGas({
      from: await mockForwarder.getAddress(),
      to:   await receiver.getAddress(),
      data: rcData1,
    });

    // ── Part A: too-low gasLimit → result=false, vault untouched ──────────────
    // Give the receiver only 40% of what it needs (via the double 63/64 path).
    // The 250k base covers: report() overhead + this.route() cold storage writes
    // (s_transmissions slot cold SSTORE = 20k) + ERC165 check + route() return path.
    // The forwarder catches the OOG in assembly call() and emits result=false.
    const tooLow  = 250_000n + BigInt(Math.ceil(Number(receiverGas) * 0.4));
    const fwdAddr = (await mockForwarder.getAddress()).toLowerCase();

    const txLow   = await mockForwarder.connect(alice).report(
      await receiver.getAddress(), dntReport1, "0x", [], { gasLimit: tooLow }
    );
    const rcptLow = await txLow.wait();
    const rpLow   = rcptLow.logs.find(l => l.address.toLowerCase() === fwdAddr);
    expect(rpLow, "ReportProcessed must be emitted even on OOG").to.not.be.undefined;
    const decLow  = mockForwarder.interface.parseLog(rpLow);
    expect(decLow.args.result, "too-low gas: result must be false").to.equal(false);
    expect(await vault.depositsFrozen(), "vault must not be frozen after OOG report").to.equal(false);

    // ── Part B: relay-computed gasLimit → result=true, vault frozen ────────────
    // Same formula as relay-nvda.js: (receiverGas + 100k overhead) × 1.5, min 1.5M.
    // Fresh rawReport with a new _ts so lastAcceptedObservedAt check passes.
    const dntReport2 = buildRawReport(NVDA_COIN, 3, 3);
    const FORWARDER_OVERHEAD = 100_000n;
    const MIN_GAS_LIMIT      = 1_500_000n;
    const estimated  = BigInt(Math.ceil(Number(receiverGas + FORWARDER_OVERHEAD) * 1.5));
    const gasLimitOk = estimated < MIN_GAS_LIMIT ? MIN_GAS_LIMIT : estimated;

    const txOk    = await mockForwarder.connect(alice).report(
      await receiver.getAddress(), dntReport2, "0x", [], { gasLimit: gasLimitOk }
    );
    const rcptOk  = await txOk.wait();
    const rpOk    = rcptOk.logs.find(l => l.address.toLowerCase() === fwdAddr);
    expect(rpOk, "ReportProcessed must exist").to.not.be.undefined;
    const decOk   = mockForwarder.interface.parseLog(rpOk);
    expect(decOk.args.result, "relay gasLimit: result must be true").to.equal(true);
    expect(await vault.depositsFrozen(), "vault must be frozen after DO_NOT_TRUST").to.equal(true);
  });
});
