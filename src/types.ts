export type SandboxMode = "readOnly" | "workspaceWrite";
export type ApprovalPolicy = "never" | "onRequest" | "unlessTrusted";

export interface ServiceConfig {
  dataDir: string;
  logLevel: "trace" | "debug" | "info" | "warn" | "error";
  maxGlobalConcurrency: number;
  defaultTurnTimeoutSeconds: number;
  configReloadSignal?: string;
}

export interface CodexConfig {
  binary: string;
  transport: "stdio";
  defaultSandbox: SandboxMode;
  defaultApprovalPolicy: ApprovalPolicy;
  allowFullAccess: false;
  model?: string;
  effort?: string;
}

export interface ProjectRouteConfig {
  chatId: string;
  name: string;
  projectPath: string;
  enabled: boolean;
  allowedUsers?: string[];
  sandbox?: SandboxMode;
  approvalPolicy?: ApprovalPolicy;
  requireMention: boolean;
  turnTimeoutSeconds?: number;
  skipGitRepoCheck?: boolean;
}

export interface BotConfig {
  id: string;
  larkProfile: string;
  enabled: boolean;
  defaultAllowedUsers: string[];
  routes: ProjectRouteConfig[];
}

export interface BridgeConfig {
  version: 1;
  service: ServiceConfig;
  codex: CodexConfig;
  bots: BotConfig[];
}

export interface InboundMessage {
  profile: string;
  botId: string;
  eventId: string;
  messageId: string;
  chatId: string;
  chatType: "p2p" | "group";
  senderId: string;
  messageType: string;
  content: string;
  createTime: string;
  receivedAt: number;
  /** Local, short-lived image paths materialized by the trusted transport. */
  localImages?: string[];
}

export interface ResolvedProjectRoute {
  projectId: string;
  botId: string;
  larkProfile: string;
  chatId: string;
  name: string;
  projectPath: string;
  realProjectPath: string;
  allowedUsers: string[];
  sandbox: SandboxMode;
  approvalPolicy: ApprovalPolicy;
  requireMention: boolean;
  turnTimeoutSeconds: number;
  skipGitRepoCheck: boolean;
}

export interface TurnResult {
  threadId: string;
  turnId: string;
  status: "completed" | "interrupted" | "failed";
  finalResponse: string;
  error?: string;
}

export interface ThreadSummary {
  id: string;
  name?: string;
  preview?: string;
  createdAt?: number;
  updatedAt?: number;
  status?: unknown;
}

export interface ApprovalRequest {
  requestId: string | number;
  method: string;
  threadId?: string;
  turnId?: string;
  params: unknown;
}

export interface HealthComponent {
  name: string;
  ok: boolean;
  detail: string;
  remediation?: string;
}
