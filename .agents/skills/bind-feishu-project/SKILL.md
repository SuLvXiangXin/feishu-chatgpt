---
name: bind-feishu-project
description: Safely discover, inspect, add, validate, disable, or change a Feishu bot group-to-local-project binding in this repository. Use when a user asks to configure a newly created Feishu group or chat ID, bind a bot group to a local Codex project, list existing project routes, or move a route between project directories or lark-cli profiles.
---

# Bind a Feishu project

Follow the repository workflow in `docs/project-binding.md` and schema rules in `docs/configuration.md`.

## Workflow

1. Inspect the repository before acting. Confirm that the built `feishu-codex` project CLI and the selected configuration file exist; run `npm run build` when source changed. Do not treat a missing production configuration as an existing binding.
2. Resolve the requested bot/profile. Use the only enabled profile when it is unambiguous; otherwise ask for the profile. Never ask the user to paste an App Secret.
3. Resolve the group:
   - Accept a supplied `oc_...` chat ID, but verify that the selected bot can access it.
   - When only a group name is provided, use `feishu-codex project discover`.
   - If the built command is unavailable, use `node dist/src/cli/index.js` after a successful build. Do not bypass the CLI by editing YAML directly.
   - Stop and ask the user to choose when multiple groups match.
4. Resolve and validate the local project path. Require an existing absolute directory, show the resolved real path and Git root, and reject `/`, the user's home directory, or an overly broad path.
5. Resolve authorization. Inherit configured `defaultAllowedUsers` when present. Otherwise require explicit user `open_id` values; never authorize by display name.
6. Check current routes for duplicates, path sharing, and rebind conflicts.
7. Use `feishu-codex project add ... --dry-run`. Review the effective profile, chat ID, path, allowlist, sandbox, approval policy, timeout, and file change.
8. Apply the same validated arguments without `--dry-run` when the user's request clearly authorizes adding the local binding and no ambiguity remains. Require explicit confirmation before replacing an existing route with a different path.
9. Run `feishu-codex config validate` and inspect `feishu-codex project list`. Reload the running service only through its supported reload command.
10. Report the final non-secret binding and validation/service status. Do not send a test message or modify the Feishu group unless the user separately asks for that external write.

## Runtime guard

The project CLI is implemented. If `config/bridge.yaml` has not been initialized, the requested lark-cli profile is unavailable, Codex is not logged in, or the service is not running, report that exact prerequisite. Never claim a route is active until `project add`, `config validate`, and `project list` all succeed; report reload as pending when the service is stopped.

## Safety rules

- Keep App Secrets, tokens, Codex credentials, and OpenAI API keys out of files, diffs, command arguments, logs, and replies.
- Use named `lark-cli` profiles and bot identity.
- Treat `(profile, chat_id)` as the route key and `sender_id` as the authorization identity.
- Use subprocess argument arrays; never interpolate Feishu content into a shell command.
- Preserve existing bindings and unrelated user changes.
- Do not expose App Server over a public network or widen Codex to full access as part of project binding.
