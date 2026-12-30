# DSH Dot Events — ChatGPT / Codex connection setup

This repository contains the actual MCP server and event contract in `packages/dsh-dot-bridge/service.mjs` and `rpc.mjs`. The ChatGPT-side custom MCP connection is hosted configuration, not separately exportable executable plugin code. Set up the connection in your own account rather than transferring the original account, tunnel, subscriptions, keys, or session IDs.

1. Install the DSH package and enable Dot Chat & Subagents.
2. Create your own authorized MCP tunnel in ChatGPT custom MCP settings; connect it to the bridge using its supported tunnel configuration.
3. In DSH plugin settings, enter the tunnel ID, restricted runtime API key and verified tunnel-client binary location. Credentials are managed locally by the plugin (Windows DPAPI). Do not store them in this repository.
4. Start the bridge and verify the connection. Add or refresh the custom MCP server named **DSH-Dot-Events** in ChatGPT. The server advertises its tools and event schema through MCP discovery; support depends on your account and platform.
5. Use DSH's session menu to bind a conversation, then explicitly provide the binding ID in your private Dot chat when requesting a direct turn. For native subagent tasks, use the ordinary DSH `subagent_dot` workflow and authorized event subscription. Respect native and platform permissions and service limits.

The example JSON is documentation only; it is deliberately not a copy of live configuration. The local authenticated MCP endpoint is not intended for unauthenticated public exposure. Never commit credentials, state, session data or connector auth records.
