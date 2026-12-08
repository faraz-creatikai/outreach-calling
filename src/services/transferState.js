// Calls for which the AI asked for a transfer (consumed by /api/plivo/transfer after the stream disconnects)
export const pendingTransfers = new Set();