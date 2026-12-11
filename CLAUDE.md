# frond-ear — notes for Claude sessions working in this repo

frond-ear is a Discord Gateway daemon with three targets: a thin stdio MCP channel shim that pushes events to Claude Code, the same shim as pull-only tools for Codex CLI, and a Copilot CLI extension. Replies go back out through tools. Codex receives no pushed event; it reads `inbox` and has separate hook/letter behavior.

- Direction and rationale: `docs/spike/2026-09-claude-channel-gateway.md`.
- Operating it: `docs/runbook.md`.

## Stack and conventions

- **Runtime.** Node ≥ 22.18. CI runs 22, 24 and 26; operators currently run 26. TypeScript runs through Node's built-in type stripping, so there is **no build step**.
  - Source imports use `.ts` extensions.
  - Only erasable syntax is allowed. No `enum`, no `namespace`, no constructor parameter properties. `tsc` enforces this with `erasableSyntaxOnly`.
- **Dependencies.** The daemon and shim have **zero runtime dependencies**. They use `node:sqlite`, the global `WebSocket` and `fetch`, and `node:net`.
  - Dev dependencies are `typescript`, `@types/node`, `prettier`, and `@modelcontextprotocol/sdk`. The SDK is used only as a conformance client in tests.
- **Tests.** `node:test` with fakes: `FakeClock`, `FakeSocket`, the fake REST client, and a fake shim over a real socket. Tests never touch real Discord or a real Claude session.
- **Checks.** `pnpm check` runs, in order:
  1. `format:check`
  2. `typecheck`
  3. `test`
  4. `scan:credentials`

  Run it before pushing. CI runs the same thing.

- **Secrets.**
  - The bot token only ever comes from `DISCORD_BOT_TOKEN` or `DISCORD_BOT_TOKEN_FILE`.
  - Never log it or pass it to the shim.
  - Never commit real IDs or tokens. Fixtures use placeholder IDs.

## Invariants to preserve

- **Where trust comes from.** A trust class comes only from the verified Discord author ID and is carried in channel `meta`, never in message content. Message text is always rendered quoted (`> `) under a header the daemon writes.
- **How the shim delivers.** The shim never pretends to be user input, and it negotiates a pinned MCP protocol version. Revision `2026-07-28` breaks Claude channel registration. Codex uses its MCP tools without a channel registration or push.
- **Ledger states.** Events move `context|queued → offered → seen`, or `stored → seen` for silent channels. Only tool activity from the model marks events `seen`. A tool action acknowledges only confirmed batches up to the `batch_id` it names, or up to the latest confirmed batch when the call starts. A batch offered later stays unseen. Admission (insert, schedule, caps) is one transaction.
- **Read-back after a fresh Gateway session.** Each chat's anchor is the newest message heard there. It only moves forward, and for an admitted message only inside the admission transaction. On READY, before the session's first dispatch, every anchored chat is owed a read-back from its anchor. A chat stays owed until a read-back whose history request came after the latest READY settles it. A page that may have left messages out is reported to the session in a `catch_up` event, never dropped silently. Ledger order (batches, context expiry, caps, `inbox`) follows message ids, because read-back messages are admitted after newer ones heard live.
- **Outbound IDs.** Every Discord ID from a tool is validated as a snowflake, and every REST path segment is URL-encoded. `edit_message` only edits messages frond-ear sent in that same chat.
- **Bot token.** It exists only in the daemon.
- **The claude.ai connector** (`src/connector/`, #53). It listens on loopback only, takes secrets only from 0600 files, and never logs tool arguments or credentials. The echo step has no Discord access; the facade will get its own bot token, never an ear's.
