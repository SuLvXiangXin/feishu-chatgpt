import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { stringify as stringifyYaml } from "yaml";

import { BridgeError } from "../errors.js";
import type {
  BridgeConfig,
  ProjectRouteConfig,
  ResolvedProjectRoute,
} from "../types.js";
import { withConfigFileLock, writeFileAtomic } from "./atomic.js";
import {
  loadBridgeConfig,
  validateBridgeConfig,
  type LoadConfigOptions,
} from "./loader.js";
import { normalizeProjectPath, type NormalizedProjectPath } from "./paths.js";

export interface ProjectAddInput {
  profile: string;
  chatId: string;
  projectPath: string;
  name: string;
  allowedUsers?: string[];
  sandbox?: ProjectRouteConfig["sandbox"];
  approvalPolicy?: ProjectRouteConfig["approvalPolicy"];
  requireMention?: boolean;
  turnTimeoutSeconds?: number;
  skipGitRepoCheck?: boolean;
  enabled?: boolean;
  confirmRebind?: boolean;
}

export interface ConfigChange {
  operation: "add" | "replace" | "disable" | "none";
  routeKey: string;
  before?: ProjectRouteConfig;
  after?: ProjectRouteConfig;
}

export interface ProjectMutationResult {
  config: BridgeConfig;
  changed: boolean;
  change: ConfigChange;
  warnings: string[];
}

export interface ProjectListItem extends ResolvedProjectRoute {
  enabled: boolean;
}

export interface ProjectAddResult extends ProjectMutationResult {
  normalizedPath: NormalizedProjectPath;
  resolvedRoute: ResolvedProjectRoute;
}

function routeEqual(
  left: ProjectRouteConfig,
  right: ProjectRouteConfig,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function assertConfigUnchanged(
  path: string,
  expectedHash: string,
): Promise<void> {
  const currentHash = createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
  if (currentHash !== expectedHash) {
    throw new BridgeError(
      "CONFIG_CHANGED_DURING_UPDATE",
      `Configuration changed while an update was being prepared: ${path}`,
    );
  }
}

export function addProjectRoute(
  config: BridgeConfig,
  input: Omit<ProjectAddInput, "projectPath" | "confirmRebind"> & {
    projectPath: string;
    confirmRebind?: boolean;
  },
): ProjectMutationResult {
  const botIndex = config.bots.findIndex(
    (bot) => bot.larkProfile === input.profile,
  );
  if (botIndex < 0)
    throw new BridgeError(
      "CONFIG_PROFILE_NOT_FOUND",
      `No bot uses lark-cli profile: ${input.profile}`,
    );
  const bot = config.bots[botIndex];
  if (bot === undefined)
    throw new BridgeError(
      "CONFIG_PROFILE_NOT_FOUND",
      `No bot uses lark-cli profile: ${input.profile}`,
    );
  const routeIndex = bot.routes.findIndex(
    (route) => route.chatId === input.chatId,
  );
  const existing = routeIndex < 0 ? undefined : bot.routes[routeIndex];
  if (
    existing !== undefined &&
    resolve(existing.projectPath) !== resolve(input.projectPath) &&
    input.confirmRebind !== true
  ) {
    throw new BridgeError(
      "CONFIG_ROUTE_REBIND_CONFIRMATION_REQUIRED",
      `Chat ${input.chatId} is already bound to ${existing.projectPath}; explicitly confirm rebinding to ${input.projectPath}`,
    );
  }
  if (
    bot.routes.some(
      (route, index) => index !== routeIndex && route.name === input.name,
    )
  ) {
    throw new BridgeError(
      "CONFIG_DUPLICATE_ROUTE_NAME",
      `Route name already exists for profile ${input.profile}: ${input.name}`,
    );
  }

  const sandbox = input.sandbox ?? existing?.sandbox;
  const turnTimeoutSeconds =
    input.turnTimeoutSeconds ?? existing?.turnTimeoutSeconds;
  const route: ProjectRouteConfig = {
    chatId: input.chatId,
    name: input.name,
    projectPath: input.projectPath,
    enabled: input.enabled ?? existing?.enabled ?? true,
    ...(input.allowedUsers === undefined && existing?.allowedUsers === undefined
      ? {}
      : {
          allowedUsers: [
            ...(input.allowedUsers ?? existing?.allowedUsers ?? []),
          ],
        }),
    ...(sandbox === undefined ? {} : { sandbox }),
    ...(input.approvalPolicy === undefined
      ? existing?.approvalPolicy === undefined
        ? {}
        : { approvalPolicy: existing.approvalPolicy }
      : { approvalPolicy: input.approvalPolicy }),
    requireMention: input.requireMention ?? existing?.requireMention ?? true,
    ...(turnTimeoutSeconds === undefined ? {} : { turnTimeoutSeconds }),
    skipGitRepoCheck:
      input.skipGitRepoCheck ?? existing?.skipGitRepoCheck ?? false,
  };
  if (existing !== undefined && routeEqual(existing, route)) {
    return {
      config,
      changed: false,
      change: {
        operation: "none",
        routeKey: `${input.profile}/${input.chatId}`,
        before: existing,
        after: existing,
      },
      warnings: [],
    };
  }
  const routes = [...bot.routes];
  if (routeIndex < 0) routes.push(route);
  else routes[routeIndex] = route;
  const bots = [...config.bots];
  bots[botIndex] = { ...bot, routes };
  return {
    config: { ...config, bots },
    changed: true,
    change: {
      operation: existing === undefined ? "add" : "replace",
      routeKey: `${input.profile}/${input.chatId}`,
      ...(existing === undefined ? {} : { before: existing }),
      after: route,
    },
    warnings: [],
  };
}

export function disableProjectRoute(
  config: BridgeConfig,
  profile: string,
  chatId: string,
): ProjectMutationResult {
  const botIndex = config.bots.findIndex((bot) => bot.larkProfile === profile);
  const bot = botIndex < 0 ? undefined : config.bots[botIndex];
  if (bot === undefined)
    throw new BridgeError(
      "CONFIG_PROFILE_NOT_FOUND",
      `No bot uses lark-cli profile: ${profile}`,
    );
  const routeIndex = bot.routes.findIndex((route) => route.chatId === chatId);
  const route = routeIndex < 0 ? undefined : bot.routes[routeIndex];
  if (route === undefined)
    throw new BridgeError(
      "CONFIG_ROUTE_NOT_FOUND",
      `No route exists for ${profile}/${chatId}`,
    );
  if (!route.enabled) {
    return {
      config,
      changed: false,
      change: {
        operation: "none",
        routeKey: `${profile}/${chatId}`,
        before: route,
        after: route,
      },
      warnings: [],
    };
  }
  const disabled = { ...route, enabled: false };
  const routes = [...bot.routes];
  routes[routeIndex] = disabled;
  const bots = [...config.bots];
  bots[botIndex] = { ...bot, routes };
  return {
    config: { ...config, bots },
    changed: true,
    change: {
      operation: "disable",
      routeKey: `${profile}/${chatId}`,
      before: route,
      after: disabled,
    },
    warnings: [],
  };
}

export function listProjectRoutes(
  config: BridgeConfig,
  resolvedRoutes: readonly ResolvedProjectRoute[],
): ProjectListItem[] {
  const enabled = new Map<string, boolean>();
  for (const bot of config.bots) {
    for (const route of bot.routes)
      enabled.set(
        `${bot.larkProfile}\u0000${route.chatId}`,
        bot.enabled && route.enabled,
      );
  }
  return resolvedRoutes.map((route) => ({
    ...route,
    enabled: enabled.get(`${route.larkProfile}\u0000${route.chatId}`) ?? false,
  }));
}

export class ProjectConfigService {
  public constructor(
    private readonly configPath: string,
    private readonly loadOptions: LoadConfigOptions = {},
  ) {}

  public async list(): Promise<{
    projects: ProjectListItem[];
    warnings: string[];
  }> {
    const loaded = await loadBridgeConfig(this.configPath, this.loadOptions);
    return {
      projects: listProjectRoutes(loaded.config, loaded.resolvedRoutes),
      warnings: loaded.warnings,
    };
  }

  public async add(
    input: ProjectAddInput,
    dryRun = false,
  ): Promise<ProjectAddResult> {
    const execute = async (): Promise<ProjectAddResult> => {
      const loaded = await loadBridgeConfig(this.configPath, this.loadOptions);
      const existing = loaded.config.bots
        .find((bot) => bot.larkProfile === input.profile)
        ?.routes.find((route) => route.chatId === input.chatId);
      const normalized = await normalizeProjectPath(input.projectPath, {
        ...(this.loadOptions.homeDir === undefined
          ? {}
          : { homeDir: this.loadOptions.homeDir }),
        ...(this.loadOptions.forbiddenPaths === undefined
          ? {}
          : { forbiddenPaths: this.loadOptions.forbiddenPaths }),
        requireWriteAccess:
          (input.sandbox ??
            existing?.sandbox ??
            loaded.config.codex.defaultSandbox) === "workspaceWrite",
        skipGitRepoCheck:
          input.skipGitRepoCheck ?? existing?.skipGitRepoCheck ?? false,
      });
      const mutation = addProjectRoute(loaded.config, {
        ...input,
        projectPath: normalized.realPath,
      });
      const validated = await validateBridgeConfig(
        mutation.config,
        this.loadOptions,
      );
      const sharedWarnings = validated.warnings.filter((warning) =>
        warning.includes(normalized.realPath),
      );
      const resolvedRoute = validated.resolvedRoutes.find(
        (route) =>
          route.larkProfile === input.profile && route.chatId === input.chatId,
      );
      if (resolvedRoute === undefined) {
        throw new BridgeError(
          "CONFIG_ROUTE_RESOLUTION_FAILED",
          `Added route could not be resolved: ${input.profile}/${input.chatId}`,
        );
      }
      const result: ProjectAddResult = {
        ...mutation,
        config: validated.config,
        warnings: [...mutation.warnings, ...sharedWarnings],
        normalizedPath: normalized,
        resolvedRoute,
      };
      if (!dryRun && result.changed) {
        await assertConfigUnchanged(this.configPath, loaded.configHash);
        await writeFileAtomic(this.configPath, stringifyYaml(result.config));
      }
      return result;
    };
    return dryRun
      ? await execute()
      : await withConfigFileLock(this.configPath, execute);
  }

  public async disable(
    profile: string,
    chatId: string,
    dryRun = false,
  ): Promise<ProjectMutationResult> {
    const execute = async (): Promise<ProjectMutationResult> => {
      const loaded = await loadBridgeConfig(this.configPath, this.loadOptions);
      const mutation = disableProjectRoute(loaded.config, profile, chatId);
      const validated = await validateBridgeConfig(
        mutation.config,
        this.loadOptions,
      );
      const result = {
        ...mutation,
        config: validated.config,
        warnings: validated.warnings,
      };
      if (!dryRun && result.changed) {
        await assertConfigUnchanged(this.configPath, loaded.configHash);
        await writeFileAtomic(this.configPath, stringifyYaml(result.config));
      }
      return result;
    };
    return dryRun
      ? await execute()
      : await withConfigFileLock(this.configPath, execute);
  }
}
