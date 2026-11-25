"use strict";

const { ethers } = require("hardhat");
const { expect }  = require("chai");
const { anyValue } = require("@nomicfoundation/hardhat-chai-matchers/withArgs");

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
