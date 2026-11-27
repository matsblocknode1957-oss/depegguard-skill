require("@nomicfoundation/hardhat-toolbox");
require("dotenv").config({ path: "./stableguard-cre/.env" });

const SEPOLIA_RPC_URL     = process.env.SEPOLIA_RPC_URL     ?? "";
const CRE_ETH_PRIVATE_KEY = process.env.CRE_ETH_PRIVATE_KEY ?? "";
const MAINNET_RPC_URL     = process.env.MAINNET_RPC_URL     ?? "";

const ARB_SEPOLIA_RPC_URL = "https://sepolia-rollup.arbitrum.io/rpc";

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
    solidity: {
        version: "0.8.24",
        settings: {
            evmVersion: "cancun",
            optimizer: {
                enabled: true,
                runs: 200,
            },
            viaIR: true,
        },
    },
    networks: {
        hardhat: {
            forking: {
                url:     ARB_SEPOLIA_RPC_URL,
                enabled: process.env.FORK === "1",
            },
            chains: {
                421614: {
                    hardforkHistory: {
                        cancun: 0,
                    },
                },
            },
        },
        sepolia: {
            url:      SEPOLIA_RPC_URL,
            accounts: CRE_ETH_PRIVATE_KEY ? [`0x${CRE_ETH_PRIVATE_KEY}`] : [],
            chainId:  11155111,
        },
        arbitrumSepolia: {
            url:      ARB_SEPOLIA_RPC_URL,
            accounts: CRE_ETH_PRIVATE_KEY ? [`0x${CRE_ETH_PRIVATE_KEY}`] : [],
            chainId:  421614,
        },
    },
    etherscan: {
        apiKey: process.env.ETHERSCAN_API_KEY || process.env.ARBISCAN_API_KEY || "",
    },
    sourcify: {
        enabled: false,
    },
    paths: {
        sources:   "./stableguard-cre/contracts",
        tests:     "./test",
        cache:     "./cache",
        artifacts: "./artifacts",
    },
};
