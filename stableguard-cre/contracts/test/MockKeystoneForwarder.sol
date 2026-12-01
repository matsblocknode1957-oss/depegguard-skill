// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Source: smartcontractkit/chainlink-evm contracts/cre/src/dev/MockKeystoneForwarder.sol
// Adapted: removed external @chainlink/@openzeppelin imports; ERC165 check inlined.
// Behaviour identical to the deployed contract at 0xD41263567DdfeAd91504199b8c6c87371e83ca5d.

interface IReceiver {
    function onReport(bytes calldata metadata, bytes calldata report) external;
}

interface IERC165Bare {
    function supportsInterface(bytes4 interfaceId) external view returns (bool);
}

contract MockKeystoneForwarder {
    error InvalidReport();

    struct Transmission {
        address transmitter;
        bool    invalidReceiver;
        bool    success;
        uint80  gasLimit;
    }

    event ReportProcessed(
        address indexed receiver,
        bytes32 indexed workflowExecutionId,
        bytes2  indexed reportId,
        bool    result
    );

    uint256 internal constant METADATA_LENGTH           = 109;
    uint256 internal constant FORWARDER_METADATA_LENGTH = 45;

    bytes4 internal constant IRECEIVER_ID = 0x805f2132; // keccak256("onReport(bytes,bytes)")[0:4]
    bytes4 internal constant IERC165_ID   = 0x01ffc9a7;

    mapping(bytes32 => Transmission) internal s_transmissions;

    function getTransmissionId(address receiver, bytes32 workflowExecutionId, bytes2 reportId)
        public pure returns (bytes32)
    {
        return keccak256(bytes.concat(bytes20(uint160(receiver)), workflowExecutionId, reportId));
    }

    function route(
        bytes32        transmissionId,
        address        transmitter,
        address        receiver,
        bytes calldata metadata,
        bytes calldata validatedReport
    ) public returns (bool) {
        s_transmissions[transmissionId].transmitter = transmitter;
        s_transmissions[transmissionId].gasLimit    = uint80(gasleft());

        if (!_supportsIReceiver(receiver)) {
            s_transmissions[transmissionId].invalidReceiver = true;
            return false;
        }

        bool success;
        bytes memory payload = abi.encodeCall(IReceiver.onReport, (metadata, validatedReport));
        assembly {
            success := call(gas(), receiver, 0, add(payload, 0x20), mload(payload), 0x0, 0x0)
        }
        s_transmissions[transmissionId].success = success;
        return success;
    }

    function report(
        address          receiver,
        bytes   calldata rawReport,
        bytes   calldata,   // reportContext — unused
        bytes[] calldata    // signatures — skipped
    ) external {
        if (rawReport.length < METADATA_LENGTH) revert InvalidReport();

        bytes32 workflowExecutionId;
        bytes2  reportId;
        {
            uint64 configId;
            (workflowExecutionId, configId, reportId) = _getMetadata(rawReport);
        }

        bool success = this.route(
            getTransmissionId(receiver, workflowExecutionId, reportId),
            msg.sender,
            receiver,
            rawReport[FORWARDER_METADATA_LENGTH:METADATA_LENGTH], // bytes 45–108
            rawReport[METADATA_LENGTH:]                            // bytes 109+
        );

        emit ReportProcessed(receiver, workflowExecutionId, reportId, success);
    }

    function _getMetadata(bytes memory rawReport)
        internal pure
        returns (bytes32 workflowExecutionId, uint64 configId, bytes2 reportId)
    {
        assembly {
            workflowExecutionId := mload(add(rawReport, 33))
            configId            := shr(mul(24, 8), mload(add(rawReport, 69)))
            reportId            := mload(add(rawReport, 139))
        }
    }

    function _supportsIReceiver(address receiver) internal view returns (bool) {
        try IERC165Bare(receiver).supportsInterface(IERC165_ID) returns (bool ok) {
            if (!ok) return false;
        } catch { return false; }
        try IERC165Bare(receiver).supportsInterface(0xffffffff) returns (bool ok) {
            if (ok) return false;
        } catch { }
        try IERC165Bare(receiver).supportsInterface(IRECEIVER_ID) returns (bool ok) {
            return ok;
        } catch { return false; }
    }

    function getTransmission(bytes32 transmissionId)
        external view
        returns (address transmitter, bool invalidReceiver, bool success, uint80 gasLimit)
    {
        Transmission storage t = s_transmissions[transmissionId];
        return (t.transmitter, t.invalidReceiver, t.success, t.gasLimit);
    }
}
