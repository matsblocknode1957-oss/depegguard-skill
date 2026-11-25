"use strict";

const hre = require("hardhat");
const fs  = require("fs");
const path = require("path");

// ── Deployment parameters ──────────────────────────────────────────────────────

const ARB_SEPOLIA_USDC           = "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d"; // Circle USDC on Arbitrum Sepolia
const KEYSTONE_FORWARDER         = "0x76c9cf548b4179F8901cda1f8623568b58215E62"; // Production Keystone Forwarder (Arbitrum Sepolia)
const ARB_SEPOLIA_CHAIN_SELECTOR = 3478487238524512106n;                         // Chainlink chain selector for Arbitrum Sepolia

// DepegEventRegistry thresholds — mirrors test constants
const WATCH_THRESHOLD     = 1;
const CONFIRMED_THRESHOLD = 2;
const STABILITY_WINDOW    = 3;
const EVENT_TTL           = 604_800; // 7 days
const PENDING_TTL         =  3_600;  // 1 hour
const RECOVERY_COOLDOWN   =  1_800;  // 30 min

// StableGuardCREReceiver
const MAX_REPORT_AGE = 3_600;        // 1 hour (matches contract NatSpec suggested value)

// StableGuardVault
const VAULT_NAME   = "StableGuard USDC Vault";
const VAULT_SYMBOL = "sgUSDC";

// ── Main ───────────────────────────────────────────────────────────────────────

async function main() {
    const [deployer] = await hre.ethers.getSigners();

    const balance = await hre.ethers.provider.getBalance(deployer.address);
    console.log("Network:  ", hre.network.name);
    console.log("Deployer: ", deployer.address);
    console.log("Balance:  ", hre.ethers.formatEther(balance), "ETH\n");

    if (balance === 0n) {
        throw new Error("Deployer wallet has no ETH — fund it with Arbitrum Sepolia ETH before deploying.");
    }

    // Demo forwarder override — set USE_DEMO_FORWARDER=1 in .env for the demo receiver.
    // WARNING: MockKeystoneForwarder does NOT verify signatures. Testnet only.
    const MOCK_KEYSTONE_FORWARDER_DEMO = "0xd41263567ddfead91504199b8c6c87371e83ca5d";
    const useDemoForwarder = process.env.USE_DEMO_FORWARDER === "1";
    const forwarderAddress = useDemoForwarder ? MOCK_KEYSTONE_FORWARDER_DEMO : KEYSTONE_FORWARDER;
    if (useDemoForwarder) {
        console.log("⚠️  DEMO MODE: using MockKeystoneForwarder (no signature verification)");
        console.log("   Forwarder:", forwarderAddress, "\n");
    }

    // ── 1. ExposureRegistry ──────────────────────────────────────────────────
    console.log("1/5  Deploying ExposureRegistry...");
    const ExposureRegistry = await hre.ethers.getContractFactory("ExposureRegistry");
    const exposureRegistry = await ExposureRegistry.deploy(deployer.address);
    await exposureRegistry.waitForDeployment();
    const exposureAddr = await exposureRegistry.getAddress();
    console.log("     ✓", exposureAddr);

    // ── 2. DepegEventRegistry ────────────────────────────────────────────────
    console.log("2/5  Deploying DepegEventRegistry...");
    const DepegEventRegistry = await hre.ethers.getContractFactory("DepegEventRegistry");
    const eventRegistry = await DepegEventRegistry.deploy(
        deployer.address,
        WATCH_THRESHOLD,
        CONFIRMED_THRESHOLD,
        STABILITY_WINDOW,
        EVENT_TTL,
        PENDING_TTL,
        RECOVERY_COOLDOWN
    );
    await eventRegistry.waitForDeployment();
    const eventAddr = await eventRegistry.getAddress();
    console.log("     ✓", eventAddr);

    // ── 3. ProtectionHoldLedger ──────────────────────────────────────────────
    // coordinator = deployer initially; transferred to receiver in post-deploy wiring
    console.log("3/5  Deploying ProtectionHoldLedger...");
    const ProtectionHoldLedger = await hre.ethers.getContractFactory("ProtectionHoldLedger");
    const holdLedger = await ProtectionHoldLedger.deploy(deployer.address, deployer.address);
    await holdLedger.waitForDeployment();
    const holdAddr = await holdLedger.getAddress();
    console.log("     ✓", holdAddr);

    // ── 4. StableGuardVault ──────────────────────────────────────────────────
    console.log("4/5  Deploying StableGuardVault (asset: Arbitrum Sepolia USDC)...");
    const StableGuardVault = await hre.ethers.getContractFactory("StableGuardVault");
    const vault = await StableGuardVault.deploy(
        ARB_SEPOLIA_USDC,
        VAULT_NAME,
        VAULT_SYMBOL,
        deployer.address
    );
    await vault.waitForDeployment();
    const vaultAddr = await vault.getAddress();
    console.log("     ✓", vaultAddr);

    // ── 5. StableGuardCREReceiver ────────────────────────────────────────────
    console.log("5/5  Deploying StableGuardCREReceiver...");
    const StableGuardCREReceiver = await hre.ethers.getContractFactory("StableGuardCREReceiver");
    const receiver = await StableGuardCREReceiver.deploy(
        forwarderAddress,
        exposureAddr,
        eventAddr,
        vaultAddr,
        ARB_SEPOLIA_CHAIN_SELECTOR,
        holdAddr,
        MAX_REPORT_AGE
    );
    await receiver.waitForDeployment();
    const receiverAddr = await receiver.getAddress();
    console.log("     ✓", receiverAddr);

    // ── Post-deploy wiring ───────────────────────────────────────────────────
    console.log("\nWiring contracts...");

    await (await eventRegistry.setHoldLedger(holdAddr)).wait();
    console.log("  ✓ eventRegistry.setHoldLedger(holdLedger)");

    await (await eventRegistry.transferController(receiverAddr)).wait();
    console.log("  ✓ eventRegistry.transferController(receiver)");

    const REPORTER_ROLE_ID          = await eventRegistry.REPORTER_ROLE();
    const ACTION_ROLE_ID            = await eventRegistry.ACTION_ROLE();
    const PAUSE_COORDINATOR_ROLE_ID = await eventRegistry.PAUSE_COORDINATOR_ROLE();

    await (await eventRegistry.revokeRole(REPORTER_ROLE_ID,          deployer.address)).wait();
    console.log("  ✓ eventRegistry.revokeRole(REPORTER_ROLE, deployer)");

    await (await eventRegistry.revokeRole(ACTION_ROLE_ID,            deployer.address)).wait();
    console.log("  ✓ eventRegistry.revokeRole(ACTION_ROLE, deployer)");

    await (await eventRegistry.revokeRole(PAUSE_COORDINATOR_ROLE_ID, deployer.address)).wait();
    console.log("  ✓ eventRegistry.revokeRole(PAUSE_COORDINATOR_ROLE, deployer)");

    await (await holdLedger.transferCoordinator(receiverAddr)).wait();
    console.log("  ✓ holdLedger.transferCoordinator(receiver)");

    const PAUSE_COORDINATOR_ROLE = await vault.PAUSE_COORDINATOR_ROLE();
    await (await vault.grantRole(PAUSE_COORDINATOR_ROLE, receiverAddr)).wait();
    console.log("  ✓ vault.grantRole(PAUSE_COORDINATOR_ROLE, receiver)");

    // ── Summary ──────────────────────────────────────────────────────────────
    console.log("\n── Deployment complete ──────────────────────────────────────────────");

    const deployment = {
        network:     hre.network.name,
        deployedAt:  new Date().toISOString(),
        deployer:    deployer.address,
        contracts: {
            ExposureRegistry:       exposureAddr,
            DepegEventRegistry:     eventAddr,
            ProtectionHoldLedger:   holdAddr,
            StableGuardVault:       vaultAddr,
            StableGuardCREReceiver: receiverAddr,
        },
        params: {
            asset:             ARB_SEPOLIA_USDC,
            keystoneForwarder: forwarderAddress,
            chainSelector:     ARB_SEPOLIA_CHAIN_SELECTOR.toString(),
            vaultName:         VAULT_NAME,
            vaultSymbol:       VAULT_SYMBOL,
        },
    };

    console.log(JSON.stringify(deployment, null, 2));

    const outPath = path.join(__dirname, "../deployments/arbitrum-sepolia.json");
    fs.writeFileSync(outPath, JSON.stringify(deployment, null, 2));
    console.log(`\nAddresses saved to deployments/arbitrum-sepolia.json`);
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
