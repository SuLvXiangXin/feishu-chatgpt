# Repository instructions

## Purpose

This repository builds a local bridge from Feishu bot chats to persisted Codex threads and explicitly bound local project directories.

## Source of truth

- Start with `IMPLEMENTATION_PLAN.md` for scope and phase gates.
- Read `docs/architecture.md` before changing runtime boundaries or thread ownership.
- Read `docs/configuration.md` before changing configuration or secrets handling.
- Treat the current phase documents in `docs/phases/` as acceptance criteria, not as already implemented behavior.

## Project binding requests

- When the user asks to bind, add, configure, discover, inspect, disable, or move a Feishu group/project mapping, use the repository skill `$bind-feishu-project` at `.agents/skills/bind-feishu-project/SKILL.md`.
- Keep the detailed workflow in the skill and `docs/project-binding.md`; do not duplicate it here.
- Never claim a binding succeeded unless the project CLI applied it and configuration validation passed.

## Safety

- Never write or print a Feishu App Secret, access token, Codex token, or OpenAI API key in repository files, diffs, commands, logs, or chat replies.
- Store Feishu credentials in named `lark-cli` profiles and reference only profile names from repository configuration.
- Treat `(larkProfile, chatId)` as the route identity and `sender_id` as the authorization identity; do not authorize by display name.
- Reject project roots that resolve to `/`, the user's home directory, or another overly broad path.
- Do not expose Codex App Server to a public interface. Prefer stdio.
- Do not enable full-access execution by default.
- Do not send test messages or change Feishu group state without an explicit user request.

## Engineering expectations

- Preserve separation between Feishu transport, routing, Codex protocol, state, and rendering.
- Add contract fixtures for external NDJSON/JSON-RPC changes.
- Make event processing idempotent and serialize writes per real project path.
- Use argument arrays for subprocesses; do not build shell commands from Feishu message content.
- Update the relevant plan and user documentation when behavior or configuration changes.
- Run formatting, type checks, tests, configuration validation, and skill validation before declaring implementation work complete once those commands exist.
