export type ChatCommand =
  | { type: "help" }
  | { type: "status" }
  | { type: "new"; name?: string }
  | { type: "stop" }
  | { type: "steer"; prompt: string }
  | { type: "threads" }
  | { type: "resume"; thread: string }
  | { type: "rename"; name: string }
  | { type: "archive" }
  | { type: "app" }
  | { type: "readonly" }
  | { type: "workspace" }
  | { type: "approve"; requestId: string }
  | { type: "deny"; requestId: string }
  | { type: "unknown"; name: string };

function withOptionalValue<T extends { type: "new" }>(
  value: string,
  base: T,
): T | (T & { name: string }) {
  return value === "" ? base : { ...base, name: value };
}

export function parseChatCommand(content: string): ChatCommand | undefined {
  const trimmed = content.trim();
  if (!trimmed.startsWith("/")) return undefined;
  const spaceIndex = trimmed.search(/\s/);
  const rawName =
    spaceIndex === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIndex);
  const name = rawName.toLowerCase();
  const value = spaceIndex === -1 ? "" : trimmed.slice(spaceIndex).trim();

  switch (name) {
    case "help":
      return { type: "help" };
    case "status":
      return { type: "status" };
    case "new":
      return withOptionalValue(value, { type: "new" });
    case "stop":
      return { type: "stop" };
    case "steer":
      return value === ""
        ? { type: "unknown", name: "steer requires guidance text" }
        : { type: "steer", prompt: value };
    case "threads":
      return { type: "threads" };
    case "resume":
      return value === ""
        ? { type: "unknown", name: "resume requires a thread id" }
        : { type: "resume", thread: value };
    case "rename":
      return value === ""
        ? { type: "unknown", name: "rename requires a name" }
        : { type: "rename", name: value };
    case "archive":
      return { type: "archive" };
    case "app":
      return { type: "app" };
    case "readonly":
      return { type: "readonly" };
    case "workspace":
      return { type: "workspace" };
    case "approve":
      return value === ""
        ? { type: "unknown", name: "approve requires a request id" }
        : { type: "approve", requestId: value };
    case "deny":
      return value === ""
        ? { type: "unknown", name: "deny requires a request id" }
        : { type: "deny", requestId: value };
    default:
      return { type: "unknown", name };
  }
}

export const HELP_TEXT = `Feishu Codex commands:
/help — show this help
/status — show project, thread, and queue status
/new [name] — start a new Codex thread
/threads — list recent threads for this project
/resume <thread-id> — switch to a project thread
/rename <name> — rename the current thread
/archive — archive the current thread and start fresh on the next message
/app — show how to locate the current task in the desktop app
/stop — interrupt the active turn
/steer <guidance> — redirect the active turn without waiting in the queue
/readonly — use read-only mode for following turns
/workspace — allow writes inside the bound project
/approve <request-id> — approve a pending scoped request
/deny <request-id> — deny a pending request`;
