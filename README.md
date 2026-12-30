# DSH Dot Bridge

Source snapshot and offline package for the DSH Dot Chat & Subagents integration (0.13.1).

- `packages/dsh-dot-bridge/`: DSH plugin, including the authenticated MCP server and event contract.
- `connectors/dsh-dot-events/`: ChatGPT / Codex custom MCP connection setup and non-secret configuration example.
- `releases/`: the exact locally tested offline package and SHA-256 checksum.

The integration supports owner-bound Dot conversations, scoped native tools and native subagent delegation. It does not implement a general-purpose model inference API or expand subscription/permission limits. Native DSH and Dot approvals remain in force. The 0.13.1 history change uses model-free local checkpoints for safely completed historical fragments while keeping original durable records. Active turns remain bounded.

## Install

Install the `.tgz` via DSH's local plugin installer, then enable the plugin and configure the connection in its settings. For compatibility, consult the package manifest and [Chinese documentation](packages/dsh-dot-bridge/README.zh.md). See [connector setup](connectors/dsh-dot-events/README.md).

Do not copy existing account credentials, state, subscription records or conversation logs to this repository.
