export type JsonRpcId = string | number;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface ClientRequest {
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface ClientNotification {
  method: string;
  params?: unknown;
}

export interface ServerResponse {
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export interface ServerRequest {
  id: JsonRpcId;
  method: string;
  params: unknown;
}

export interface ServerNotification {
  method: string;
  params: unknown;
  emittedAtMs?: number;
}

export type WireMessage = ServerResponse | ServerRequest | ServerNotification;

export type WireApprovalPolicy = "untrusted" | "on-request" | "never";
export type ApprovalPolicyInput =
  WireApprovalPolicy | "onRequest" | "unlessTrusted";

export type WireSandboxMode =
  "read-only" | "workspace-write" | "danger-full-access";
export type SafeSandboxModeInput =
  | Exclude<WireSandboxMode, "danger-full-access">
  | "readOnly"
  | "workspaceWrite";

export interface ClientInfo {
  name: string;
  title: string;
  version: string;
}

export interface InitializeCapabilities {
  experimentalApi?: boolean;
  optOutNotificationMethods?: string[];
  requestAttestation?: boolean;
  mcpServerOpenaiFormElicitation?: boolean;
}

export interface InitializeResult {
  userAgent?: string;
  platformFamily?: string;
  platformOs?: string;
  [key: string]: unknown;
}

export interface CodexThread {
  id: string;
  sessionId?: string;
  name?: string | null;
  preview?: string;
  ephemeral?: boolean;
  modelProvider?: string;
  createdAt?: number;
  updatedAt?: number;
  cwd?: string;
  status?: unknown;
  turns?: CodexTurn[];
  [key: string]: unknown;
}

export interface CodexTurnError {
  message: string;
  codexErrorInfo?: unknown;
  additionalDetails?: string | null;
  [key: string]: unknown;
}

export type CodexTurnStatus =
  "inProgress" | "completed" | "interrupted" | "failed";

export interface CodexTurn {
  id: string;
  status: CodexTurnStatus;
  items?: unknown[];
  error?: CodexTurnError | null;
  [key: string]: unknown;
}

export interface ThreadStartOptions {
  cwd: string;
  model?: string;
  approvalPolicy?: ApprovalPolicyInput;
  sandbox?: SafeSandboxModeInput;
  serviceName?: string;
  personality?: string;
  ephemeral?: boolean;
  skipGitRepoCheck?: boolean;
}

export interface ThreadResumeOptions {
  threadId: string;
  cwd?: string;
  model?: string;
  approvalPolicy?: ApprovalPolicyInput;
  sandbox?: SafeSandboxModeInput;
  personality?: string;
}

export interface ThreadListOptions {
  cursor?: string | null;
  limit?: number;
  sortKey?: "created_at" | "updated_at" | "recency_at";
  sortDirection?: "asc" | "desc";
  modelProviders?: string[];
  sourceKinds?: string[];
  archived?: boolean;
  cwd?: string | string[];
  useStateDbOnly?: boolean;
  searchTerm?: string;
}

export interface ThreadListResult {
  data: CodexThread[];
  nextCursor: string | null;
  backwardsCursor?: string | null;
}

export type UserInput =
  | { type: "text"; text: string }
  | { type: "image"; url: string }
  | { type: "localImage"; path: string };

export interface WorkspaceWriteSandboxPolicy {
  type: "workspaceWrite";
  writableRoots?: string[];
  networkAccess?: boolean;
  [key: string]: unknown;
}

export interface ReadOnlySandboxPolicy {
  type: "readOnly";
  access?: unknown;
  [key: string]: unknown;
}

export type SandboxPolicy = WorkspaceWriteSandboxPolicy | ReadOnlySandboxPolicy;

export interface TurnStartOptions {
  threadId: string;
  input: UserInput[];
  clientUserMessageId?: string;
  cwd?: string;
  approvalPolicy?: ApprovalPolicyInput;
  sandboxPolicy?: SandboxPolicy;
  model?: string;
  effort?: string;
  summary?: string;
  personality?: string;
  outputSchema?: unknown;
}

export interface TurnCompletion {
  threadId: string;
  turnId: string;
  status: Exclude<CodexTurnStatus, "inProgress">;
  finalResponse: string;
  error?: string;
  turn: CodexTurn;
}

export interface TurnHandle {
  threadId: string;
  turnId: string;
  turn: CodexTurn;
  completion: Promise<TurnCompletion>;
}

export interface AgentMessageDelta {
  threadId: string;
  turnId: string;
  itemId: string;
  delta: string;
}

export type ApprovalDecision =
  | "accept"
  | "acceptForSession"
  | "decline"
  | "cancel"
  | { acceptWithExecpolicyAmendment: { execpolicy_amendment: string[] } };

export interface ApprovalRequest {
  id: JsonRpcId;
  method: string;
  params: unknown;
  threadId?: string;
  turnId?: string;
}

export type ServerRequestHandler = (request: ServerRequest) => unknown;

export function normalizeApprovalPolicy(
  value: ApprovalPolicyInput,
): WireApprovalPolicy {
  if (value === "onRequest") return "on-request";
  if (value === "unlessTrusted") return "untrusted";
  return value;
}

export function normalizeSandboxMode(
  value: SafeSandboxModeInput,
): Exclude<WireSandboxMode, "danger-full-access"> {
  if (value === "readOnly") return "read-only";
  if (value === "workspaceWrite") return "workspace-write";
  return value;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || typeof value === "number";
}

export function parseWireMessage(value: unknown): WireMessage | undefined {
  if (!isRecord(value)) return undefined;
  const hasId = isJsonRpcId(value.id);
  const hasMethod = typeof value.method === "string";

  if (hasId && hasMethod) {
    return {
      id: value.id as JsonRpcId,
      method: value.method as string,
      params: value.params,
    };
  }

  if (hasMethod && !hasId) {
    const notification: ServerNotification = {
      method: value.method as string,
      params: value.params,
    };
    if (typeof value.emittedAtMs === "number") {
      notification.emittedAtMs = value.emittedAtMs;
    }
    return notification;
  }

  if (hasId && ("result" in value || "error" in value)) {
    const response: ServerResponse = { id: value.id as JsonRpcId };
    if ("result" in value) response.result = value.result;
    if (isRecord(value.error)) {
      response.error = {
        code: typeof value.error.code === "number" ? value.error.code : -32603,
        message:
          typeof value.error.message === "string"
            ? value.error.message
            : "Unknown app-server error",
        ...(value.error.data === undefined ? {} : { data: value.error.data }),
      };
    }
    return response;
  }

  return undefined;
}

export function isServerResponse(
  message: WireMessage,
): message is ServerResponse {
  return "id" in message && !("method" in message);
}

export function isServerRequest(
  message: WireMessage,
): message is ServerRequest {
  return "id" in message && "method" in message;
}
