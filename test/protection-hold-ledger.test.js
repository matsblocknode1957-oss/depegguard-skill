"use strict";

const { ethers } = require("hardhat");
const { expect }  = require("chai");
const { anyValue } = require("@nomicfoundation/hardhat-chai-matchers/withArgs");
const { time }    = require("@nomicfoundation/hardhat-network-helpers");

const ASSET_A = ethers.keccak256(ethers.toUtf8Bytes("USDC"));
const ASSET_B = ethers.keccak256(ethers.toUtf8Bytes("USDT"));
const ROOT_A  = ethers.keccak256(ethers.toUtf8Bytes("incident-A"));
const ROOT_B  = ethers.keccak256(ethers.toUtf8Bytes("incident-B"));

// Mirrors ProtectionHoldLedger.FreezeMode enum values
const FREEZE_MODE_FULL_FREEZE         = 0n;
const FREEZE_MODE_DEPOSIT_ONLY_FREEZE = 1n;

describe("ProtectionHoldLedger", function () {
    let ledger;
    let governance, coordinator, other;
    let vaultA, vaultB;

    beforeEach(async function () {
        [governance, coordinator, other, vaultA, vaultB] = await ethers.getSigners();
        const Factory = await ethers.getContractFactory("ProtectionHoldLedger");
        ledger = await Factory.deploy(governance.address, coordinator.address);
    });

    // Parse holdId from HoldAcquired event log
    async function acquireHold(vault, root = ROOT_A, asset = ASSET_A, mode = FREEZE_MODE_FULL_FREEZE) {
        const tx = await ledger.connect(coordinator).acquire(vault.address, root, asset, mode);
        const receipt = await tx.wait();
        const parsed = receipt.logs
            .map(l => { try { return ledger.interface.parseLog(l); } catch { return null; } })
            .find(e => e && e.name === "HoldAcquired");
        return parsed.args.holdId;
    }

    // ── constructor ────────────────────────────────────────────────────────────

    describe("constructor", function () {
        it("sets coordinator", async function () {
            expect(await ledger.coordinator()).to.equal(coordinator.address);
        });

        it("sets governance", async function () {
            expect(await ledger.governance()).to.equal(governance.address);
        });

        it("reverts with zero coordinator address", async function () {
            const Factory = await ethers.getContractFactory("ProtectionHoldLedger");
            await expect(Factory.deploy(governance.address, ethers.ZeroAddress))
                .to.be.revertedWithCustomError(ledger, "ZeroAddress");
        });

        it("reverts with zero governance address", async function () {
            const Factory = await ethers.getContractFactory("ProtectionHoldLedger");
            await expect(Factory.deploy(ethers.ZeroAddress, coordinator.address))
                .to.be.revertedWithCustomError(ledger, "ZeroAddress");
        });
    });

    // ── acquire ────────────────────────────────────────────────────────────────

    describe("acquire", function () {
        it("returns a non-zero holdId via emitted event", async function () {
            const holdId = await acquireHold(vaultA);
            expect(holdId).to.not.equal(ethers.ZeroHash);
        });

        it("writes all struct fields correctly", async function () {
            const holdId = await acquireHold(vaultA);
            const h = await ledger.holds(holdId);
            expect(h.holdId).to.equal(holdId);
            expect(h.rootIncidentId).to.equal(ROOT_A);
            expect(h.assetId).to.equal(ASSET_A);
            expect(h.vault).to.equal(vaultA.address);
            expect(h.requiredMode).to.equal(FREEZE_MODE_FULL_FREEZE);
            expect(h.active).to.equal(true);
        });

        it("writes DEPOSIT_ONLY_FREEZE mode correctly", async function () {
            const holdId = await acquireHold(vaultA, ROOT_A, ASSET_A, FREEZE_MODE_DEPOSIT_ONLY_FREEZE);
            const h = await ledger.holds(holdId);
            expect(h.requiredMode).to.equal(FREEZE_MODE_DEPOSIT_ONLY_FREEZE);
        });

        it("increments activeHoldCount for the vault", async function () {
            expect(await ledger.activeHoldCount(vaultA.address)).to.equal(0);
            await acquireHold(vaultA, ROOT_A, ASSET_A);
            expect(await ledger.activeHoldCount(vaultA.address)).to.equal(1);
            await acquireHold(vaultA, ROOT_B, ASSET_B);
            expect(await ledger.activeHoldCount(vaultA.address)).to.equal(2);
        });

        it("different vaults have independent counts", async function () {
            await acquireHold(vaultA, ROOT_A, ASSET_A);
            await acquireHold(vaultB, ROOT_B, ASSET_B);
            expect(await ledger.activeHoldCount(vaultA.address)).to.equal(1);
            expect(await ledger.activeHoldCount(vaultB.address)).to.equal(1);
        });

        it("produces unique holdIds for distinct calls", async function () {
            const idFirst  = await acquireHold(vaultA, ROOT_A, ASSET_A);
            const idSecond = await acquireHold(vaultA, ROOT_B, ASSET_B);
            expect(idFirst).to.not.equal(idSecond);
        });

        it("emits HoldAcquired with correct args", async function () {
            await expect(ledger.connect(coordinator).acquire(vaultA.address, ROOT_A, ASSET_A, FREEZE_MODE_FULL_FREEZE))
                .to.emit(ledger, "HoldAcquired")
                .withArgs(anyValue, ROOT_A, ASSET_A, vaultA.address, FREEZE_MODE_FULL_FREEZE);
        });

        it("reverts from non-coordinator", async function () {
            await expect(
                ledger.connect(other).acquire(vaultA.address, ROOT_A, ASSET_A, FREEZE_MODE_FULL_FREEZE)
            ).to.be.revertedWithCustomError(ledger, "Unauthorized");
        });

        it("reverts with zero vault address", async function () {
            await expect(
                ledger.connect(coordinator).acquire(ethers.ZeroAddress, ROOT_A, ASSET_A, FREEZE_MODE_FULL_FREEZE)
            ).to.be.revertedWithCustomError(ledger, "ZeroAddress");
        });
    });

    // ── release ────────────────────────────────────────────────────────────────

    describe("release", function () {
        it("marks the hold as inactive", async function () {
            const holdId = await acquireHold(vaultA);
            await ledger.connect(coordinator).release(holdId);
            const h = await ledger.holds(holdId);
            expect(h.active).to.equal(false);
        });

        it("decrements activeHoldCount for the vault", async function () {
            const holdId = await acquireHold(vaultA);
            expect(await ledger.activeHoldCount(vaultA.address)).to.equal(1);
            await ledger.connect(coordinator).release(holdId);
            expect(await ledger.activeHoldCount(vaultA.address)).to.equal(0);
        });

        it("returns true (vaultFullyReleased) when the last hold on a vault is released", async function () {
            const holdId = await acquireHold(vaultA);
            const fully = await ledger.connect(coordinator).release.staticCall(holdId);
            expect(fully).to.equal(true);
        });

        it("returns false when another hold remains on the same vault", async function () {
            const holdId1 = await acquireHold(vaultA, ROOT_A, ASSET_A);
            await acquireHold(vaultA, ROOT_B, ASSET_B);
            const fully = await ledger.connect(coordinator).release.staticCall(holdId1);
            expect(fully).to.equal(false);
        });

        it("count is 1 after releasing one of two holds, then 0 after releasing the second", async function () {
            const holdId1 = await acquireHold(vaultA, ROOT_A, ASSET_A);
            const holdId2 = await acquireHold(vaultA, ROOT_B, ASSET_B);
            await ledger.connect(coordinator).release(holdId1);
            expect(await ledger.activeHoldCount(vaultA.address)).to.equal(1);
            await ledger.connect(coordinator).release(holdId2);
            expect(await ledger.activeHoldCount(vaultA.address)).to.equal(0);
        });

        it("releasing one vault's hold does not affect another vault's count", async function () {
            const holdIdA = await acquireHold(vaultA, ROOT_A, ASSET_A);
            await acquireHold(vaultB, ROOT_B, ASSET_B);
            await ledger.connect(coordinator).release(holdIdA);
            expect(await ledger.activeHoldCount(vaultA.address)).to.equal(0);
            expect(await ledger.activeHoldCount(vaultB.address)).to.equal(1);
        });

        it("emits HoldReleased with vaultFullyReleased=true on last hold", async function () {
            const holdId = await acquireHold(vaultA);
            await expect(ledger.connect(coordinator).release(holdId))
                .to.emit(ledger, "HoldReleased")
                .withArgs(holdId, vaultA.address, true);
        });

        it("emits HoldReleased with vaultFullyReleased=false when a hold remains", async function () {
            const holdId1 = await acquireHold(vaultA, ROOT_A, ASSET_A);
            await acquireHold(vaultA, ROOT_B, ASSET_B);
            await expect(ledger.connect(coordinator).release(holdId1))
                .to.emit(ledger, "HoldReleased")
                .withArgs(holdId1, vaultA.address, false);
        });

        it("reverts from non-coordinator", async function () {
            const holdId = await acquireHold(vaultA);
            await expect(
                ledger.connect(other).release(holdId)
            ).to.be.revertedWithCustomError(ledger, "Unauthorized");
        });

        it("reverts HoldNotFound for an unknown holdId", async function () {
            await expect(
                ledger.connect(coordinator).release(ethers.ZeroHash)
            ).to.be.revertedWithCustomError(ledger, "HoldNotFound")
              .withArgs(ethers.ZeroHash);
        });

        it("reverts HoldAlreadyReleased on double-release", async function () {
            const holdId = await acquireHold(vaultA);
            await ledger.connect(coordinator).release(holdId);
            await expect(
                ledger.connect(coordinator).release(holdId)
            ).to.be.revertedWithCustomError(ledger, "HoldAlreadyReleased")
              .withArgs(holdId);
        });

        // Hold identity: the struct fields from holds[holdId] survive release correctly
        it("released hold retains correct identity fields with active=false", async function () {
            const holdId = await acquireHold(vaultA);
            await ledger.connect(coordinator).release(holdId);
            const h = await ledger.holds(holdId);
            expect(h.holdId).to.equal(holdId);
            expect(h.rootIncidentId).to.equal(ROOT_A);
            expect(h.assetId).to.equal(ASSET_A);
            expect(h.vault).to.equal(vaultA.address);
            expect(h.active).to.equal(false);
        });
    });

    // ── transferCoordinator ────────────────────────────────────────────────────

    describe("transferCoordinator", function () {
        it("transfers the coordinator role", async function () {
            await ledger.connect(coordinator).transferCoordinator(other.address);
            expect(await ledger.coordinator()).to.equal(other.address);
        });

        it("new coordinator can acquire holds; old coordinator cannot", async function () {
            await ledger.connect(coordinator).transferCoordinator(other.address);
            await expect(
                ledger.connect(coordinator).acquire(vaultA.address, ROOT_A, ASSET_A, FREEZE_MODE_FULL_FREEZE)
            ).to.be.revertedWithCustomError(ledger, "Unauthorized");
            await expect(
                ledger.connect(other).acquire(vaultA.address, ROOT_A, ASSET_A, FREEZE_MODE_FULL_FREEZE)
            ).to.emit(ledger, "HoldAcquired");
        });

        it("emits CoordinatorTransferred", async function () {
            await expect(ledger.connect(coordinator).transferCoordinator(other.address))
                .to.emit(ledger, "CoordinatorTransferred")
                .withArgs(coordinator.address, other.address);
        });

        it("reverts from non-coordinator", async function () {
            await expect(
                ledger.connect(other).transferCoordinator(other.address)
            ).to.be.revertedWithCustomError(ledger, "Unauthorized");
        });

        it("reverts with zero address", async function () {
            await expect(
                ledger.connect(coordinator).transferCoordinator(ethers.ZeroAddress)
            ).to.be.revertedWithCustomError(ledger, "ZeroAddress");
        });
    });

    // ── forceTransferCoordinator ───────────────────────────────────────────────

    describe("forceTransferCoordinator", function () {
        it("governance can force-rotate the coordinator", async function () {
            await ledger.connect(governance).forceTransferCoordinator(other.address);
            expect(await ledger.coordinator()).to.equal(other.address);
        });

        it("non-governance address cannot call forceTransferCoordinator (reverts Unauthorized)", async function () {
            await expect(
                ledger.connect(other).forceTransferCoordinator(other.address)
            ).to.be.revertedWithCustomError(ledger, "Unauthorized");
        });

        it("coordinator itself cannot call forceTransferCoordinator (reverts Unauthorized)", async function () {
            await expect(
                ledger.connect(coordinator).forceTransferCoordinator(other.address)
            ).to.be.revertedWithCustomError(ledger, "Unauthorized");
        });

        it("after force-rotation the old coordinator cannot acquire or release", async function () {
            const holdId = await acquireHold(vaultA);

            await ledger.connect(governance).forceTransferCoordinator(other.address);

            await expect(
                ledger.connect(coordinator).acquire(vaultA.address, ROOT_A, ASSET_A, FREEZE_MODE_FULL_FREEZE)
            ).to.be.revertedWithCustomError(ledger, "Unauthorized");

            await expect(
                ledger.connect(coordinator).release(holdId)
            ).to.be.revertedWithCustomError(ledger, "Unauthorized");
        });

        it("after force-rotation the new coordinator can acquire", async function () {
            await ledger.connect(governance).forceTransferCoordinator(other.address);
            await expect(
                ledger.connect(other).acquire(vaultA.address, ROOT_A, ASSET_A, FREEZE_MODE_FULL_FREEZE)
            ).to.emit(ledger, "HoldAcquired");
        });

        it("reverts with ZeroAddress when newCoordinator is the zero address", async function () {
            await expect(
                ledger.connect(governance).forceTransferCoordinator(ethers.ZeroAddress)
            ).to.be.revertedWithCustomError(ledger, "ZeroAddress");
        });

        it("emits CoordinatorTransferred", async function () {
            await expect(ledger.connect(governance).forceTransferCoordinator(other.address))
                .to.emit(ledger, "CoordinatorTransferred")
                .withArgs(coordinator.address, other.address);
        });
    });

    // ── transferGovernance ─────────────────────────────────────────────────────

    describe("transferGovernance", function () {
        it("transfers governance to a new address", async function () {
            await ledger.connect(governance).transferGovernance(other.address);
            expect(await ledger.governance()).to.equal(other.address);
        });

        it("new governance can call forceTransferCoordinator; old governance cannot", async function () {
            await ledger.connect(governance).transferGovernance(other.address);
            await expect(
                ledger.connect(governance).forceTransferCoordinator(other.address)
            ).to.be.revertedWithCustomError(ledger, "Unauthorized");
            await expect(
                ledger.connect(other).forceTransferCoordinator(coordinator.address)
            ).to.emit(ledger, "CoordinatorTransferred");
        });

        it("emits GovernanceTransferred", async function () {
            await expect(ledger.connect(governance).transferGovernance(other.address))
                .to.emit(ledger, "GovernanceTransferred")
                .withArgs(governance.address, other.address);
        });

        it("reverts from non-governance", async function () {
            await expect(
                ledger.connect(other).transferGovernance(other.address)
            ).to.be.revertedWithCustomError(ledger, "Unauthorized");
        });

        it("reverts with zero address", async function () {
            await expect(
                ledger.connect(governance).transferGovernance(ethers.ZeroAddress)
            ).to.be.revertedWithCustomError(ledger, "ZeroAddress");
        });
    });

    // ── requiredFreezeMode ─────────────────────────────────────────────────────

    describe("requiredFreezeMode", function () {
        it("returns FULL_FREEZE when a FULL_FREEZE hold is active", async function () {
            await acquireHold(vaultA, ROOT_A, ASSET_A, FREEZE_MODE_FULL_FREEZE);
            expect(await ledger.requiredFreezeMode(vaultA.address))
                .to.equal(FREEZE_MODE_FULL_FREEZE);
        });

        it("returns DEPOSIT_ONLY_FREEZE when only a DEPOSIT_ONLY hold is active", async function () {
            await acquireHold(vaultA, ROOT_A, ASSET_A, FREEZE_MODE_DEPOSIT_ONLY_FREEZE);
            expect(await ledger.requiredFreezeMode(vaultA.address))
                .to.equal(FREEZE_MODE_DEPOSIT_ONLY_FREEZE);
        });

        it("reverts NoActiveHolds when called on a vault with zero active holds", async function () {
            await expect(ledger.requiredFreezeMode(vaultA.address))
                .to.be.revertedWithCustomError(ledger, "NoActiveHolds")
                .withArgs(vaultA.address);
        });

        it("FULL_FREEZE dominates when holds of both modes coexist", async function () {
            await acquireHold(vaultA, ROOT_A, ASSET_A, FREEZE_MODE_FULL_FREEZE);
            await acquireHold(vaultA, ROOT_B, ASSET_B, FREEZE_MODE_DEPOSIT_ONLY_FREEZE);
            expect(await ledger.requiredFreezeMode(vaultA.address))
                .to.equal(FREEZE_MODE_FULL_FREEZE);
        });

        it("downgrades to DEPOSIT_ONLY_FREEZE after the FULL_FREEZE hold is released", async function () {
            const fullId    = await acquireHold(vaultA, ROOT_A, ASSET_A, FREEZE_MODE_FULL_FREEZE);
            const depositId = await acquireHold(vaultA, ROOT_B, ASSET_B, FREEZE_MODE_DEPOSIT_ONLY_FREEZE);
            // vaultA has both; mode is FULL_FREEZE
            expect(await ledger.requiredFreezeMode(vaultA.address)).to.equal(FREEZE_MODE_FULL_FREEZE);

            await ledger.connect(coordinator).release(fullId);
            // One hold remains — the DEPOSIT_ONLY one
            expect(await ledger.activeHoldCount(vaultA.address)).to.equal(1);
            expect(await ledger.requiredFreezeMode(vaultA.address))
                .to.equal(FREEZE_MODE_DEPOSIT_ONLY_FREEZE);

            await ledger.connect(coordinator).release(depositId);
            expect(await ledger.activeHoldCount(vaultA.address)).to.equal(0);
        });

        it("stays FULL_FREEZE after a DEPOSIT_ONLY hold is released while a FULL_FREEZE hold remains", async function () {
            const fullId    = await acquireHold(vaultA, ROOT_A, ASSET_A, FREEZE_MODE_FULL_FREEZE);
            const depositId = await acquireHold(vaultA, ROOT_B, ASSET_B, FREEZE_MODE_DEPOSIT_ONLY_FREEZE);

            await ledger.connect(coordinator).release(depositId);
            expect(await ledger.activeHoldCount(vaultA.address)).to.equal(1);
            expect(await ledger.requiredFreezeMode(vaultA.address))
                .to.equal(FREEZE_MODE_FULL_FREEZE);

            await ledger.connect(coordinator).release(fullId);
        });

        it("vaults have independent requiredFreezeMode", async function () {
            await acquireHold(vaultA, ROOT_A, ASSET_A, FREEZE_MODE_FULL_FREEZE);
            await acquireHold(vaultB, ROOT_B, ASSET_B, FREEZE_MODE_DEPOSIT_ONLY_FREEZE);
            expect(await ledger.requiredFreezeMode(vaultA.address)).to.equal(FREEZE_MODE_FULL_FREEZE);
            expect(await ledger.requiredFreezeMode(vaultB.address)).to.equal(FREEZE_MODE_DEPOSIT_ONLY_FREEZE);
        });
    });

    // ── forceReleaseHold ───────────────────────────────────────────────────────

    describe("forceReleaseHold", function () {
        let mockReg;

        beforeEach(async function () {
            const MockRegFactory = await ethers.getContractFactory("MockEventRegistry");
            mockReg = await MockRegFactory.deploy();
            await ledger.connect(governance).setEventRegistry(await mockReg.getAddress());
        });

        it("reverts Unauthorized for non-governance caller", async function () {
            const holdId = await acquireHold(vaultA);
            const h = await ledger.holds(holdId);
            await mockReg.setState(h.rootIncidentId, 8);
            await expect(ledger.connect(other).forceReleaseHold(holdId))
                .to.be.revertedWithCustomError(ledger, "Unauthorized");
        });

        it("reverts Unauthorized for coordinator caller", async function () {
            const holdId = await acquireHold(vaultA);
            const h = await ledger.holds(holdId);
            await mockReg.setState(h.rootIncidentId, 8);
            await expect(ledger.connect(coordinator).forceReleaseHold(holdId))
                .to.be.revertedWithCustomError(ledger, "Unauthorized");
        });

        it("reverts EventRegistryNotSet when eventRegistry is not configured", async function () {
            const Factory = await ethers.getContractFactory("ProtectionHoldLedger");
            const freshLedger = await Factory.deploy(governance.address, coordinator.address);
            const tx = await freshLedger.connect(coordinator).acquire(
                vaultA.address, ROOT_A, ASSET_A, FREEZE_MODE_FULL_FREEZE
            );
            const receipt = await tx.wait();
            const parsed = receipt.logs
                .map(l => { try { return freshLedger.interface.parseLog(l); } catch { return null; } })
                .find(e => e && e.name === "HoldAcquired");
            const holdId = parsed.args.holdId;
            await expect(freshLedger.connect(governance).forceReleaseHold(holdId))
                .to.be.revertedWithCustomError(freshLedger, "EventRegistryNotSet");
        });

        it("reverts EventNotTerminal when event is RECOVERY_PENDING (state 5)", async function () {
            const holdId = await acquireHold(vaultA);
            const h = await ledger.holds(holdId);
            await mockReg.setState(h.rootIncidentId, 5);
            await expect(ledger.connect(governance).forceReleaseHold(holdId))
                .to.be.revertedWithCustomError(ledger, "EventNotTerminal")
                .withArgs(h.rootIncidentId, 5);
        });

        it("reverts EventNotTerminal for every active state (0–6)", async function () {
            for (let s = 0; s <= 6; s++) {
                const root = ethers.id(`root-state-${s}`);
                const holdId = await acquireHold(vaultA, root, ASSET_A);
                const h = await ledger.holds(holdId);
                await mockReg.setState(h.rootIncidentId, s);
                await expect(ledger.connect(governance).forceReleaseHold(holdId))
                    .to.be.revertedWithCustomError(ledger, "EventNotTerminal");
                await ledger.connect(coordinator).release(holdId);
            }
        });

        it("succeeds when event is EXPIRED (state 8) — hold marked inactive", async function () {
            const holdId = await acquireHold(vaultA);
            const h = await ledger.holds(holdId);
            await mockReg.setState(h.rootIncidentId, 8);
            await ledger.connect(governance).forceReleaseHold(holdId);
            expect((await ledger.holds(holdId)).active).to.equal(false);
        });

        it("succeeds when event is FAILED (state 9)", async function () {
            const holdId = await acquireHold(vaultA);
            const h = await ledger.holds(holdId);
            await mockReg.setState(h.rootIncidentId, 9);
            await ledger.connect(governance).forceReleaseHold(holdId);
            expect((await ledger.holds(holdId)).active).to.equal(false);
        });

        it("succeeds when event is NORMAL (state 7)", async function () {
            const holdId = await acquireHold(vaultA);
            const h = await ledger.holds(holdId);
            await mockReg.setState(h.rootIncidentId, 7);
            await ledger.connect(governance).forceReleaseHold(holdId);
            expect((await ledger.holds(holdId)).active).to.equal(false);
        });

        it("activeHoldCount drops to 0 after forceReleaseHold", async function () {
            const holdId = await acquireHold(vaultA);
            const h = await ledger.holds(holdId);
            await mockReg.setState(h.rootIncidentId, 8);
            expect(await ledger.activeHoldCount(vaultA.address)).to.equal(1);
            await ledger.connect(governance).forceReleaseHold(holdId);
            expect(await ledger.activeHoldCount(vaultA.address)).to.equal(0);
        });

        it("emits HoldForceReleased(holdId, vault, caller)", async function () {
            const holdId = await acquireHold(vaultA);
            const h = await ledger.holds(holdId);
            await mockReg.setState(h.rootIncidentId, 8);
            await expect(ledger.connect(governance).forceReleaseHold(holdId))
                .to.emit(ledger, "HoldForceReleased")
                .withArgs(holdId, vaultA.address, governance.address);
        });

        it("reverts HoldAlreadyReleased on second call", async function () {
            const holdId = await acquireHold(vaultA);
            const h = await ledger.holds(holdId);
            await mockReg.setState(h.rootIncidentId, 8);
            await ledger.connect(governance).forceReleaseHold(holdId);
            await expect(ledger.connect(governance).forceReleaseHold(holdId))
                .to.be.revertedWithCustomError(ledger, "HoldAlreadyReleased");
        });
    });

    // ── forceReleaseHold — integration: stranded hold from expired event ────────

    describe("forceReleaseHold — integration: stranded hold from expired event", function () {
        it("governance releases a stranded hold with no subsequent report, restoring vault caps", async function () {
            // 1. Deploy a MockVault; coordinator acquires a hold (simulating a depeg freeze)
            const MockVaultFactory = await ethers.getContractFactory("MockVault");
            const mockVault = await MockVaultFactory.deploy();
            const mockVaultAddr = await mockVault.getAddress();

            const tx = await ledger.connect(coordinator).acquire(
                mockVaultAddr, ROOT_A, ASSET_A, FREEZE_MODE_FULL_FREEZE
            );
            const receipt = await tx.wait();
            const parsed = receipt.logs
                .map(l => { try { return ledger.interface.parseLog(l); } catch { return null; } })
                .find(e => e && e.name === "HoldAcquired");
            const holdId = parsed.args.holdId;

            await mockVault.pause(); // simulate receiver physically pausing the vault
            expect(await ledger.activeHoldCount(mockVaultAddr)).to.equal(1);
            expect(await mockVault.paused()).to.equal(true);

            // 2. Event expires (G13 fires) — hold is now stranded; no CRE report will arrive
            const MockRegFactory = await ethers.getContractFactory("MockEventRegistry");
            const mockReg = await MockRegFactory.deploy();
            await ledger.connect(governance).setEventRegistry(await mockReg.getAddress());
            const h = await ledger.holds(holdId);
            await mockReg.setState(h.rootIncidentId, 8); // EXPIRED

            // 3. Governance breaks the deadlock via forceReleaseHold
            await expect(ledger.connect(governance).forceReleaseHold(holdId))
                .to.emit(ledger, "HoldForceReleased")
                .withArgs(holdId, mockVaultAddr, governance.address);

            // 4. Ledger hold count is 0 — vault is logically released
            expect(await ledger.activeHoldCount(mockVaultAddr)).to.equal(0);
            expect((await ledger.holds(holdId)).active).to.equal(false);

            // 5. requiredFreezeMode now reverts NoActiveHolds — vault caps are restored
            await expect(ledger.requiredFreezeMode(mockVaultAddr))
                .to.be.revertedWithCustomError(ledger, "NoActiveHolds");

            // 6. Vault governance can now physically unfreeze the vault
            await mockVault.unpause();
            expect(await mockVault.paused()).to.equal(false);
        });
    });
});

// ── forceReleaseHold: real registry gate (resume lineage) ─────────────────────
//
// Uses the full stack (DepegEventRegistry + ProtectionHoldLedger +
// StableGuardCREReceiver + MockVault + ExposureRegistry) to test forceReleaseHold's
// ActiveEventExists gate against real state produced by resumeProtectionTracking.

describe("ProtectionHoldLedger — forceReleaseHold: real registry gate", function () {
    let ledger, eventRegistry, receiver, vault, exposureRegistry;
    let governance, forwarder, coinA;
    let holdId;

    const WATCH_THRESHOLD      = 1;
    const CONFIRMED_THRESHOLD  = 2;
    const STABILITY_WINDOW     = 3;
    const EVENT_TTL_SHORT      = 300n;   // 5 min — short so tests can advance past it
    const PENDING_TTL          = 3600n;
    const RECOVERY_COOLDOWN    = 900n;
    const MAX_REPORT_AGE       = 604800n;
    const LOCAL_CHAIN_SELECTOR = 1n;

    let _ts;

    function encodeReport(coins, signalLevels, compositeScore) {
        const observedAt = ++_ts;
        const coder = ethers.AbiCoder.defaultAbiCoder();
        return coder.encode(
            ["address[]", "uint256[]", "uint256[]", "uint8[]", "bytes[]", "uint8", "uint8", "uint256"],
            [
                coins,
                coins.map(() => ethers.parseUnits("0.98", 8)),
                coins.map(() => 200n),
                signalLevels,
                coins.map(() => "0x"),
                compositeScore,
                1,
                observedAt,
            ]
        );
    }

    function addrToBytes32(addr) {
        return ethers.zeroPadValue(addr, 32);
    }

    beforeEach(async function () {
        [governance, forwarder, coinA] = await ethers.getSigners();
        _ts = BigInt((await ethers.provider.getBlock("latest")).timestamp) - 1000n;

        vault = await (await ethers.getContractFactory("MockVault")).deploy();

        ledger = await (await ethers.getContractFactory("ProtectionHoldLedger"))
            .deploy(governance.address, governance.address);

        exposureRegistry = await (await ethers.getContractFactory("ExposureRegistry"))
            .deploy(governance.address);

        eventRegistry = await (await ethers.getContractFactory("DepegEventRegistry"))
            .deploy(
                governance.address,
                WATCH_THRESHOLD,
                CONFIRMED_THRESHOLD,
                STABILITY_WINDOW,
                EVENT_TTL_SHORT,
                PENDING_TTL,
                RECOVERY_COOLDOWN
            );

        receiver = await (await ethers.getContractFactory("StableGuardCREReceiver"))
            .deploy(
                forwarder.address,
                await exposureRegistry.getAddress(),
                await eventRegistry.getAddress(),
                await vault.getAddress(),
                LOCAL_CHAIN_SELECTOR,
                await ledger.getAddress(),
                MAX_REPORT_AGE
            );

        // Wire
        await eventRegistry.connect(governance).setHoldLedger(await ledger.getAddress());
        await eventRegistry.connect(governance).transferController(await receiver.getAddress());
        await ledger.connect(governance).transferCoordinator(await receiver.getAddress());
        await exposureRegistry.connect(governance).registerExposure(
            await vault.getAddress(), addrToBytes32(coinA.address)
        );

        // Point ledger at real registry (required for forceReleaseHold)
        await ledger.connect(governance).setEventRegistry(await eventRegistry.getAddress());

        // Drive coinA to PROTECTED → hold acquired, vault paused
        const rcpt = await (await receiver.connect(forwarder).onReport("0x",
            encodeReport([coinA.address], [2], 2))).wait();
        const ev = rcpt.logs
            .map(l => { try { return ledger.interface.parseLog(l); } catch { return null; } })
            .find(e => e && e.name === "HoldAcquired");
        holdId = ev.args.holdId;
        expect(await ledger.activeHoldCount(await vault.getAddress())).to.equal(1n);
    });

    // Helper: advance past TTL and trigger EXPIRED + resumeProtectionTracking so a new
    // PROTECTED event is active for coinA while the original hold still exists.
    async function driveExpiredThenResume() {
        await time.increase(Number(EVENT_TTL_SHORT) + 1);
        // First post-TTL report: G13 fires → EXPIRED; processReport returns old eventId (non-zero)
        // so the resume block is not entered yet.
        await receiver.connect(forwarder).onReport("0x",
            encodeReport([coinA.address], [0], 0));
        // Second post-TTL report: activeEventId == 0 AND _coinHoldId[coinA] set → resume fires
        // → new PROTECTED event created.
        await receiver.connect(forwarder).onReport("0x",
            encodeReport([coinA.address], [0], 0));
    }

    it("(a) reverts ActiveEventExists when coin has an active resumed event", async function () {
        await driveExpiredThenResume();

        const activeId = await eventRegistry.getActiveEventId(coinA.address);
        expect(activeId).to.not.equal(ethers.ZeroHash,
            "new PROTECTED event must be active after resume");
        expect(await ledger.activeHoldCount(await vault.getAddress())).to.equal(1n,
            "hold must still be active on the resumed event");

        await expect(ledger.connect(governance).forceReleaseHold(holdId))
            .to.be.revertedWithCustomError(ledger, "ActiveEventExists")
            .withArgs(coinA.address, activeId);
    });

    it("(b) reverts HoldAlreadyReleased after resumed event auto-recovers (hold released by normal path)", async function () {
        await driveExpiredThenResume();

        // Drive STABILITY_WINDOW stable reports on the resumed PROTECTED event → auto-recovery
        // releases the hold and unpauses the vault via the normal coordinator path.
        for (let i = 0; i < Number(STABILITY_WINDOW); i++) {
            await receiver.connect(forwarder).onReport("0x",
                encodeReport([coinA.address], [0], 0));
        }

        expect(await ledger.activeHoldCount(await vault.getAddress())).to.equal(0n,
            "hold must be released by normal recovery path");

        // forceReleaseHold is now moot — hold already inactive
        await expect(ledger.connect(governance).forceReleaseHold(holdId))
            .to.be.revertedWithCustomError(ledger, "HoldAlreadyReleased")
            .withArgs(holdId);
    });

    it("(c) reverts EventRegistryNotSet when eventRegistry is not configured on the ledger", async function () {
        const freshLedger = await (await ethers.getContractFactory("ProtectionHoldLedger"))
            .deploy(governance.address, governance.address);
        const freshTx = await freshLedger.connect(governance).acquire(
            await vault.getAddress(), ethers.id("root-c"), ethers.id("asset-c"), 0
        );
        const freshReceipt = await freshTx.wait();
        const freshEv = freshReceipt.logs
            .map(l => { try { return freshLedger.interface.parseLog(l); } catch { return null; } })
            .find(e => e && e.name === "HoldAcquired");
        const freshHoldId = freshEv.args.holdId;

        await expect(freshLedger.connect(governance).forceReleaseHold(freshHoldId))
            .to.be.revertedWithCustomError(freshLedger, "EventRegistryNotSet");
    });
});
