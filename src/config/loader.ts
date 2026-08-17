import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

import { parse as parseYaml } from "yaml";
import { ZodError } from "zod";

import { BridgeError } from "../errors.js";
import type { BridgeConfig, ResolvedProjectRoute } from "../types.js";
import { normalizeProjectPath, type ProjectPathOptions } from "./paths.js";
import { bridgeConfigSchema } from "./schema.js";

function isForbiddenKey(key: string): boolean {
  const normalized = key.toLowerCase().replaceAll(/[_-]/g, "");
  return (
    normalized.endsWith("secret") ||
    normalized.endsWith("accesstoken") ||
    normalized.endsWith("refreshtoken") ||
    normalized.endsWith("apikey")
  );
}

export interface LoadConfigOptions extends ProjectPathOptions {
  baseDir?: string;
  validateProjectPaths?: boolean;
}

export interface LoadedBridgeConfig {
  config: BridgeConfig;
  sourcePath?: string;
  configHash: string;
  resolvedRoutes: ResolvedProjectRoute[];
  warnings: string[];
}

function findForbiddenField(
  value: unknown,
  path = "config",
): string | undefined {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const result = findForbiddenField(value[index], `${path}[${index}]`);
      if (result !== undefined) return result;
    }
  } else if (value !== null && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      if (isForbiddenKey(key)) return `${path}.${key}`;
      const result = findForbiddenField(nested, `${path}.${key}`);
      if (result !== undefined) return result;
    }
  }
  return undefined;
}

function assertUnique(config: BridgeConfig): void {
  const botIds = new Set<string>();
  const profiles = new Set<string>();
  const routes = new Set<string>();
  for (const bot of config.bots) {
    if (botIds.has(bot.id))
      throw new BridgeError(
        "CONFIG_DUPLICATE_BOT",
        `Duplicate bot id: ${bot.id}`,
      );
    botIds.add(bot.id);
    if (profiles.has(bot.larkProfile)) {
      throw new BridgeError(
        "CONFIG_DUPLICATE_PROFILE",
        `lark-cli profile is assigned more than once: ${bot.larkProfile}`,
      );
    }
    profiles.add(bot.larkProfile);
    if (
      new Set(bot.defaultAllowedUsers).size !== bot.defaultAllowedUsers.length
    ) {
      throw new BridgeError(
        "CONFIG_DUPLICATE_ALLOWED_USER",
        `Bot ${bot.id} contains duplicate defaultAllowedUsers`,
      );
    }
    const names = new Set<string>();
    for (const route of bot.routes) {
      const routeKey = `${bot.larkProfile}\u0000${route.chatId}`;
      if (routes.has(routeKey)) {
        throw new BridgeError(
          "CONFIG_DUPLICATE_ROUTE",
          `Duplicate route for profile ${bot.larkProfile} and chat ${route.chatId}`,
        );
      }
      routes.add(routeKey);
      if (names.has(route.name)) {
        throw new BridgeError(
          "CONFIG_DUPLICATE_ROUTE_NAME",
          `Duplicate route name for bot ${bot.id}: ${route.name}`,
        );
      }
      names.add(route.name);
      const allowedUsers = route.allowedUsers ?? bot.defaultAllowedUsers;
      if (allowedUsers.length === 0) {
        throw new BridgeError(
          "CONFIG_ROUTE_WITHOUT_ALLOWED_USERS",
          `Route ${bot.id}/${route.name} must define allowedUsers or inherit defaultAllowedUsers`,
        );
      }
      if (new Set(allowedUsers).size !== allowedUsers.length) {
        throw new BridgeError(
          "CONFIG_DUPLICATE_ALLOWED_USER",
          `Route ${bot.id}/${route.name} contains duplicate allowedUsers`,
        );
      }
    }
  }
}

export function parseBridgeConfigText(text: string): BridgeConfig {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch {
    // YAML parser errors can include the source line. Do not retain them because a
    // malformed line may contain a credential that must never reach logs.
    throw new BridgeError(
      "CONFIG_YAML_INVALID",
      "Configuration is not valid YAML",
    );
  }
  const secretPath = findForbiddenField(raw);
  if (secretPath !== undefined) {
    throw new BridgeError(
      "CONFIG_SECRET_FIELD",
      `Secret-like field is forbidden in repository configuration: ${secretPath}`,
    );
  }
  try {
    const config = bridgeConfigSchema.parse(raw) as BridgeConfig;
    assertUnique(config);
    return config;
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    if (error instanceof ZodError) {
      const details = error.issues
        .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`)
        .join("; ");
      throw new BridgeError(
        "CONFIG_SCHEMA_INVALID",
        `Configuration validation failed: ${details}`,
        error,
      );
    }
    throw error;
  }
}

export async function validateBridgeConfig(
  config: BridgeConfig,
  options: LoadConfigOptions = {},
): Promise<Omit<LoadedBridgeConfig, "sourcePath" | "configHash">> {
  // Re-parse cloned data so callers cannot bypass strict runtime validation with a type assertion.
  let validated: BridgeConfig;
  try {
    validated = bridgeConfigSchema.parse(
      structuredClone(config),
    ) as BridgeConfig;
    assertUnique(validated);
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    if (error instanceof ZodError) {
      const details = error.issues
        .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`)
        .join("; ");
      throw new BridgeError(
        "CONFIG_SCHEMA_INVALID",
        `Configuration validation failed: ${details}`,
        error,
      );
    }
    throw error;
  }
  const baseDir = resolve(options.baseDir ?? process.cwd());
  const dataDir = isAbsolute(validated.service.dataDir)
    ? resolve(validated.service.dataDir)
    : resolve(baseDir, validated.service.dataDir);
  const normalizedConfig: BridgeConfig = {
    ...validated,
    service: { ...validated.service, dataDir },
  };

  const resolvedRoutes: ResolvedProjectRoute[] = [];
  const warnings: string[] = [];
  const realPathRoutes = new Map<string, string[]>();
  for (const bot of normalizedConfig.bots) {
    for (const route of bot.routes) {
      const normalized =
        options.validateProjectPaths === false
          ? { realPath: resolve(route.projectPath) }
          : await normalizeProjectPath(route.projectPath, {
              ...(options.homeDir === undefined
                ? {}
                : { homeDir: options.homeDir }),
              ...(options.forbiddenPaths === undefined
                ? {}
                : { forbiddenPaths: options.forbiddenPaths }),
              requireWriteAccess:
                (route.sandbox ?? normalizedConfig.codex.defaultSandbox) ===
                "workspaceWrite",
              skipGitRepoCheck: route.skipGitRepoCheck ?? false,
            });
      const projectId = `project_${createHash("sha256")
        .update(`${bot.larkProfile}\u0000${route.chatId}`)
        .digest("hex")
        .slice(0, 20)}`;
      resolvedRoutes.push({
        projectId,
        botId: bot.id,
        larkProfile: bot.larkProfile,
        chatId: route.chatId,
        name: route.name,
        projectPath: route.projectPath,
        realProjectPath: normalized.realPath,
        allowedUsers: route.allowedUsers ?? bot.defaultAllowedUsers,
        sandbox: route.sandbox ?? normalizedConfig.codex.defaultSandbox,
        approvalPolicy:
          route.approvalPolicy ?? normalizedConfig.codex.defaultApprovalPolicy,
        requireMention: route.requireMention,
        turnTimeoutSeconds:
          route.turnTimeoutSeconds ??
          normalizedConfig.service.defaultTurnTimeoutSeconds,
        skipGitRepoCheck: route.skipGitRepoCheck ?? false,
      });
      const labels = realPathRoutes.get(normalized.realPath) ?? [];
      labels.push(`${bot.larkProfile}/${route.chatId}`);
      realPathRoutes.set(normalized.realPath, labels);
    }
  }
  for (const [realPath, labels] of realPathRoutes) {
    if (labels.length > 1)
      warnings.push(
        `Routes ${labels.join(", ")} share the same real project path: ${realPath}`,
      );
  }
  return { config: normalizedConfig, resolvedRoutes, warnings };
}

export async function loadBridgeConfig(
  path: string,
  options: LoadConfigOptions = {},
): Promise<LoadedBridgeConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new BridgeError(
      "CONFIG_READ_FAILED",
      `Could not read configuration: ${path}`,
      error,
    );
  }
  const config = parseBridgeConfigText(text);
  const validated = await validateBridgeConfig(config, options);
  return {
    ...validated,
    sourcePath: resolve(path),
    configHash: createHash("sha256").update(text).digest("hex"),
  };
}
