import { stringify as stringifyYaml } from "yaml";

import { BridgeError } from "../errors.js";
import type { BotConfig, BridgeConfig } from "../types.js";
import { withConfigFileLock, writeFileAtomic } from "./atomic.js";
import {
  loadBridgeConfig,
  validateBridgeConfig,
  type LoadConfigOptions,
} from "./loader.js";

export interface ProfileAddInput {
  id: string;
  larkProfile: string;
  defaultAllowedUsers?: string[];
  enabled?: boolean;
}

export interface ProfileMutationResult {
  config: BridgeConfig;
  changed: boolean;
  operation: "add" | "replace" | "disable" | "none";
  before?: BotConfig;
  after?: BotConfig;
  warnings: string[];
}

export function addBotProfile(
  config: BridgeConfig,
  input: ProfileAddInput,
): ProfileMutationResult {
  const idIndex = config.bots.findIndex((bot) => bot.id === input.id);
  const profileIndex = config.bots.findIndex(
    (bot) => bot.larkProfile === input.larkProfile,
  );
  if (profileIndex >= 0 && idIndex !== profileIndex) {
    throw new BridgeError(
      "CONFIG_DUPLICATE_PROFILE",
      `lark-cli profile is already assigned: ${input.larkProfile}`,
    );
  }
  const existing = idIndex < 0 ? undefined : config.bots[idIndex];
  if (
    existing !== undefined &&
    existing.larkProfile !== input.larkProfile &&
    existing.routes.length > 0
  ) {
    throw new BridgeError(
      "CONFIG_PROFILE_MOVE_REQUIRES_EMPTY_ROUTES",
      `Disable or move routes before changing profile for bot ${input.id}`,
    );
  }
  const next: BotConfig = {
    id: input.id,
    larkProfile: input.larkProfile,
    enabled: input.enabled ?? existing?.enabled ?? true,
    defaultAllowedUsers:
      input.defaultAllowedUsers ?? existing?.defaultAllowedUsers ?? [],
    routes: existing?.routes ?? [],
  };
  if (
    existing !== undefined &&
    JSON.stringify(existing) === JSON.stringify(next)
  ) {
    return {
      config,
      changed: false,
      operation: "none",
      before: existing,
      after: existing,
      warnings: [],
    };
  }
  const bots = [...config.bots];
  if (idIndex < 0) bots.push(next);
  else bots[idIndex] = next;
  return {
    config: { ...config, bots },
    changed: true,
    operation: existing === undefined ? "add" : "replace",
    ...(existing === undefined ? {} : { before: existing }),
    after: next,
    warnings: [],
  };
}

export function disableBotProfile(
  config: BridgeConfig,
  id: string,
): ProfileMutationResult {
  const index = config.bots.findIndex((bot) => bot.id === id);
  const existing = index < 0 ? undefined : config.bots[index];
  if (existing === undefined) {
    throw new BridgeError(
      "CONFIG_BOT_NOT_FOUND",
      `Bot profile not found: ${id}`,
    );
  }
  if (!existing.enabled) {
    return {
      config,
      changed: false,
      operation: "none",
      before: existing,
      after: existing,
      warnings: [],
    };
  }
  const disabled = { ...existing, enabled: false };
  const bots = [...config.bots];
  bots[index] = disabled;
  return {
    config: { ...config, bots },
    changed: true,
    operation: "disable",
    before: existing,
    after: disabled,
    warnings: [],
  };
}

export class ProfileConfigService {
  public constructor(
    private readonly configPath: string,
    private readonly loadOptions: LoadConfigOptions = {},
  ) {}

  public async list(): Promise<BotConfig[]> {
    return (await loadBridgeConfig(this.configPath, this.loadOptions)).config
      .bots;
  }

  public async add(
    input: ProfileAddInput,
    dryRun = false,
  ): Promise<ProfileMutationResult> {
    return this.#mutate((config) => addBotProfile(config, input), dryRun);
  }

  public async disable(
    id: string,
    dryRun = false,
  ): Promise<ProfileMutationResult> {
    return this.#mutate((config) => disableBotProfile(config, id), dryRun);
  }

  async #mutate(
    mutate: (config: BridgeConfig) => ProfileMutationResult,
    dryRun: boolean,
  ): Promise<ProfileMutationResult> {
    const execute = async (): Promise<ProfileMutationResult> => {
      const loaded = await loadBridgeConfig(this.configPath, this.loadOptions);
      const mutation = mutate(loaded.config);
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
        await writeFileAtomic(this.configPath, stringifyYaml(result.config));
      }
      return result;
    };
    return dryRun ? execute() : withConfigFileLock(this.configPath, execute);
  }
}
