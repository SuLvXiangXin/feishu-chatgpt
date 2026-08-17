import { z } from "zod";

const openId = z
  .string()
  .regex(
    /^ou_[A-Za-z0-9][A-Za-z0-9_-]*$/,
    "must be a Feishu open_id beginning with ou_",
  );

const chatId = z
  .string()
  .regex(
    /^oc_[A-Za-z0-9][A-Za-z0-9_-]*$/,
    "must be a Feishu chat_id beginning with oc_",
  );

const sandbox = z.enum(["readOnly", "workspaceWrite"]);
const approvalPolicy = z.enum(["never", "onRequest", "unlessTrusted"]);

export const projectRouteSchema = z
  .object({
    chatId,
    name: z.string().trim().min(1).max(100),
    projectPath: z.string().min(1),
    enabled: z.boolean().default(true),
    allowedUsers: z.array(openId).optional(),
    sandbox: sandbox.optional(),
    approvalPolicy: approvalPolicy.optional(),
    requireMention: z.boolean().default(true),
    turnTimeoutSeconds: z.number().int().min(10).max(86_400).optional(),
    skipGitRepoCheck: z.boolean().default(false).optional(),
  })
  .strict();

export const botSchema = z
  .object({
    id: z
      .string()
      .regex(
        /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
        "must contain lowercase letters, digits, or hyphens",
      ),
    larkProfile: z.string().trim().min(1).max(100),
    enabled: z.boolean().default(true),
    defaultAllowedUsers: z.array(openId).default([]),
    routes: z.array(projectRouteSchema).default([]),
  })
  .strict();

export const bridgeConfigSchema = z
  .object({
    version: z.literal(1),
    service: z
      .object({
        dataDir: z.string().min(1).default("./data"),
        logLevel: z
          .enum(["trace", "debug", "info", "warn", "error"])
          .default("info"),
        maxGlobalConcurrency: z.number().int().min(1).max(64).default(2),
        defaultTurnTimeoutSeconds: z
          .number()
          .int()
          .min(10)
          .max(86_400)
          .default(900),
        configReloadSignal: z.string().min(1).optional(),
      })
      .strict()
      .default({
        dataDir: "./data",
        logLevel: "info",
        maxGlobalConcurrency: 2,
        defaultTurnTimeoutSeconds: 900,
      }),
    codex: z
      .object({
        binary: z.string().min(1).default("codex"),
        transport: z.literal("stdio").default("stdio"),
        defaultSandbox: sandbox.default("workspaceWrite"),
        defaultApprovalPolicy: approvalPolicy.default("never"),
        allowFullAccess: z.literal(false).default(false),
        model: z.string().min(1).optional(),
        effort: z.string().min(1).optional(),
      })
      .strict()
      .default({
        binary: "codex",
        transport: "stdio",
        defaultSandbox: "workspaceWrite",
        defaultApprovalPolicy: "never",
        allowFullAccess: false,
      }),
    bots: z.array(botSchema).default([]),
  })
  .strict();

export type ParsedBridgeConfig = z.output<typeof bridgeConfigSchema>;
