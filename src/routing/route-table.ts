import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";

import { BridgeError } from "../errors.js";
import type {
  BridgeConfig,
  InboundMessage,
  ResolvedProjectRoute,
} from "../types.js";

function routeKey(profile: string, chatId: string): string {
  return `${profile}\u0000${chatId}`;
}

function stableProjectId(profile: string, chatId: string): string {
  return `project_${createHash("sha256")
    .update(`${profile}\u0000${chatId}`)
    .digest("hex")
    .slice(0, 20)}`;
}

export interface RouteResolver {
  resolve(message: InboundMessage): ResolvedProjectRoute;
  get(profile: string, chatId: string): ResolvedProjectRoute | undefined;
  list(): ResolvedProjectRoute[];
}

export class RouteTable {
  readonly #routes: Map<string, ResolvedProjectRoute>;

  private constructor(routes: Map<string, ResolvedProjectRoute>) {
    this.#routes = routes;
  }

  public static async fromConfig(config: BridgeConfig): Promise<RouteTable> {
    const routes = new Map<string, ResolvedProjectRoute>();

    for (const bot of config.bots) {
      if (!bot.enabled) continue;

      for (const route of bot.routes) {
        if (!route.enabled) continue;

        const key = routeKey(bot.larkProfile, route.chatId);
        if (routes.has(key)) {
          throw new BridgeError(
            "CONFIG_DUPLICATE_ROUTE",
            `Duplicate route for profile ${bot.larkProfile} and chat ${route.chatId}`,
          );
        }

        const realProjectPath = await realpath(route.projectPath).catch(
          (error: unknown) => {
            throw new BridgeError(
              "CONFIG_PROJECT_PATH",
              `Cannot resolve project path for ${route.name}: ${route.projectPath}`,
              error,
            );
          },
        );
        const allowedUsers = route.allowedUsers ?? bot.defaultAllowedUsers;
        if (allowedUsers.length === 0) {
          throw new BridgeError(
            "CONFIG_EMPTY_ALLOWLIST",
            `Route ${route.name} must allow at least one sender`,
          );
        }

        routes.set(key, {
          projectId: stableProjectId(bot.larkProfile, route.chatId),
          botId: bot.id,
          larkProfile: bot.larkProfile,
          chatId: route.chatId,
          name: route.name,
          projectPath: route.projectPath,
          realProjectPath,
          allowedUsers: [...allowedUsers],
          sandbox: route.sandbox ?? config.codex.defaultSandbox,
          approvalPolicy:
            route.approvalPolicy ?? config.codex.defaultApprovalPolicy,
          requireMention: route.requireMention,
          turnTimeoutSeconds:
            route.turnTimeoutSeconds ??
            config.service.defaultTurnTimeoutSeconds,
          skipGitRepoCheck: route.skipGitRepoCheck ?? false,
        });
      }
    }

    return new RouteTable(routes);
  }

  public resolve(message: InboundMessage): ResolvedProjectRoute {
    const route = this.#routes.get(routeKey(message.profile, message.chatId));
    if (route === undefined) {
      throw new BridgeError(
        "ROUTE_NOT_FOUND",
        `No project is bound to this Feishu chat for profile ${message.profile}`,
      );
    }
    if (!route.allowedUsers.includes(message.senderId)) {
      throw new BridgeError(
        "ROUTE_SENDER_DENIED",
        "This Feishu user is not allowed to operate the bound project",
      );
    }
    return route;
  }

  public get(
    profile: string,
    chatId: string,
  ): ResolvedProjectRoute | undefined {
    return this.#routes.get(routeKey(profile, chatId));
  }

  public list(): ResolvedProjectRoute[] {
    return [...this.#routes.values()];
  }
}

/** Atomically swaps a fully validated route table during an explicit reload. */
export class ReloadableRouteTable implements RouteResolver {
  public constructor(private current: RouteTable) {}

  public replace(next: RouteTable): void {
    this.current = next;
  }

  public resolve(message: InboundMessage): ResolvedProjectRoute {
    return this.current.resolve(message);
  }

  public get(
    profile: string,
    chatId: string,
  ): ResolvedProjectRoute | undefined {
    return this.current.get(profile, chatId);
  }

  public list(): ResolvedProjectRoute[] {
    return this.current.list();
  }
}
