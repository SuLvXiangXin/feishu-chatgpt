import type {
  ApprovalPolicy,
  ApprovalRequest,
  InboundMessage,
  SandboxMode,
  ThreadSummary,
  TurnResult,
} from "../types.js";

export interface FeishuPort {
  addReaction(
    profile: string,
    messageId: string,
    emojiType: string,
  ): Promise<string>;
  removeReaction(
    profile: string,
    messageId: string,
    reactionId: string,
  ): Promise<void>;
  replyText(
    profile: string,
    messageId: string,
    text: string,
    idempotencyKey: string,
  ): Promise<void>;
  replyMarkdown(
    profile: string,
    messageId: string,
    markdown: string,
    idempotencyKey: string,
  ): Promise<void>;
}

export interface StartThreadOptions {
  cwd: string;
  name: string;
  sandbox: SandboxMode;
  approvalPolicy: ApprovalPolicy;
  model?: string;
  effort?: string;
  skipGitRepoCheck?: boolean;
}

export interface RunTurnOptions {
  threadId: string;
  prompt: string;
  cwd: string;
  sandbox: SandboxMode;
  approvalPolicy: ApprovalPolicy;
  model?: string;
  effort?: string;
  localImages?: string[];
  timeoutMs: number;
  signal: AbortSignal;
  onApproval: (request: ApprovalRequest) => Promise<"approved" | "denied">;
}

export interface CodexPort {
  startThread(options: StartThreadOptions): Promise<ThreadSummary>;
  resumeThread(threadId: string): Promise<ThreadSummary>;
  runTurn(options: RunTurnOptions): Promise<TurnResult>;
  interrupt(threadId: string, turnId?: string): Promise<void>;
  steer(threadId: string, prompt: string): Promise<void>;
  listThreads(cwd: string): Promise<ThreadSummary[]>;
  renameThread(threadId: string, name: string): Promise<void>;
  archiveThread(threadId: string): Promise<void>;
}

export interface ThreadRecord extends ThreadSummary {
  projectId: string;
  cwd: string;
}

export interface StatePort {
  claimEvent(message: InboundMessage): Promise<boolean>;
  completeEvent(eventId: string): Promise<void>;
  failEvent(eventId: string, code: string): Promise<void>;
  getCurrentThread(projectId: string): Promise<ThreadRecord | undefined>;
  setCurrentThread(
    projectId: string,
    thread: ThreadSummary,
    cwd: string,
  ): Promise<void>;
  clearCurrentThread(projectId: string): Promise<void>;
  listProjectThreads(projectId: string): Promise<ThreadRecord[]>;
  ownsThread(projectId: string, threadId: string): Promise<boolean>;
  recordTurn(
    projectId: string,
    eventId: string,
    result: TurnResult,
  ): Promise<void>;
}

export interface BridgeServiceOptions {
  model?: string;
  effort?: string;
  approvalTimeoutMs: number;
}
