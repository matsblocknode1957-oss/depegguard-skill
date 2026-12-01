// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * MockKeystoneForwarder
 *
 * Minimal mock of the Chainlink KeystoneForwarder deployed at
 * 0xd41263567ddfead91504199b8c6c87371e83ca5d on Arbitrum Sepolia.
 * Skips DON signature verification (testnet use only).
 *
 * Argument mapping to onReport:
 *   report(receiver, rawReport, reportContext, signatures)
 *   → receiver.onReport(reportContext, rawReport)
 *
 * rawReport is validated non-empty before the receiver call.
 * If rawReport is empty the call reverts with InvalidReport() (selector 0xb55ac754).
 *
 * Callers must therefore put the ABI-encoded report payload in rawReport (arg2)
 * and any metadata (or "0x") in reportContext (arg3).
 */
interface IReceiver {
    function onReport(bytes calldata metadata, bytes calldata report) external;
}

contract MockKeystoneForwarder {
    error InvalidReport();

    // Matches the deployed mock's event topic:
    // keccak256("ReportProcessed(address,bytes32,bytes2,bool)")
    // = 0x3617b009e9785c42daebadb6d3fb553243a4bf586d07ea72d65d80013ce116b5
    event ReportProcessed(
        address indexed receiver,
        bytes32 indexed workflowExecutionId,
        bytes2  indexed reportId,
        bool    success
    );

    function report(
        address         receiver,
        bytes  calldata rawReport,
        bytes  calldata reportContext,
        bytes[] calldata /* signatures — skipped in mock */
    ) external {
        if (rawReport.length == 0) revert InvalidReport();

        bool success;
        try IReceiver(receiver).onReport(reportContext, rawReport) {
            success = true;
        } catch {
            success = false;
        }

        emit ReportProcessed(receiver, bytes32(0), bytes2(0), success);
    }
}
