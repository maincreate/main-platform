# MCP context efficiency

MCP discovery and list operations now return compact paginated records by default. Use a specific resource and query, then inspect the returned ID for full capability schemas or runner details. Default pages are five records (20 for explicit capability discovery). The pagination map reports the number of records available in the controller's existing bounded history, not an all-time total. Use the returned next_offset with the same resource/query; offsets may shift as new records arrive.

Job get and job inspection retain status, progress, steps, asset IDs and errors. Successful logs are omitted; failed jobs include the last 1,000 characters when present. The logs action returns the last 1,200 characters by default. Use log_offset and log_limit (up to 8,000 characters) for explicit slices. Logs and assets are retained under the existing storage policy. Asset list returns newest stored entries first; explicitly read or inspect the artifact when its digest is required. Existing asset byte offsets are unchanged.

Compact lists use structuredContent and a short text summary. For older text-only clients or callers requiring the previous unpaginated payload, request detail=full (without limit/offset). The full view deliberately retains the original JSON text fallback. Existing portal/controller contracts and internal camera workflows are not changed.

This is a payload-size optimization, not a guarantee of ChatGPT token savings. Regression tests run with npm test. Reconnect or refresh the MCP tool catalog to expose new parameters where necessary.
