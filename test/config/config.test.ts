import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { stringify } from "yaml";
import { describe, expect, it } from "vitest";

import { BridgeError } from "../../src/errors.js";
import type { BridgeConfig } from "../../src/types.js";
import {
  ProjectConfigService,
  ProfileConfigService,
  loadBridgeConfig,
  normalizeProjectPath,
  parseBridgeConfigText,
} from "../../src/config/index.js";

async function project(root: string, name: string): Promise<string> {
  const path = join(root, name);
  await mkdir(join(path, ".git"), { recursive: true });
  return path;
}

function yaml(
  projectPath: string,
  extra: Record<string, unknown> = {},
): string {
  return stringify({
    version: 1,
    ...extra,
    bots: [
      {
        id: "main",
        larkProfile: "codex-main",
        defaultAllowedUsers: ["ou_owner1"],
        routes: [{ chatId: "oc_chat1", name: "one", projectPath }],
      },
    ],
  });
}

function expectBridgeError(operation: () => unknown, code: string): void {
  try {
    operation();
    throw new Error(`Expected BridgeError ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeError);
    if (error instanceof BridgeError) expect(error.code).toBe(code);
  }
}

const duplicateCases: Array<[string, string, (value: BridgeConfig) => void]> = [
  [
    "duplicate bot",
    "CONFIG_DUPLICATE_BOT",
    (value) => {
      const first = value.bots[0];
      if (first !== undefined) value.bots.push({ ...first, routes: [] });
    },
  ],
  [
    "duplicate profile",
    "CONFIG_DUPLICATE_PROFILE",
    (value) => {
      const first = value.bots[0];
      if (first !== undefined)
        value.bots.push({ ...first, id: "other", routes: [] });
    },
  ],
  [
    "duplicate route",
    "CONFIG_DUPLICATE_ROUTE",
    (value) => {
      const first = value.bots[0]?.routes[0];
      if (first !== undefined)
        value.bots[0]?.routes.push({ ...first, name: "two" });
    },
  ],
];

describe("bridge configuration", () => {
  it("loads YAML defaults and resolves effective route policy", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-config-"));
    const projectPath = await project(root, "repo");
    const path = join(root, "bridge.yaml");
    await writeFile(path, yaml(projectPath));

    const loaded = await loadBridgeConfig(path, { baseDir: root });

    expect(loaded.config.service).toMatchObject({
      dataDir: join(root, "data"),
      maxGlobalConcurrency: 2,
      defaultTurnTimeoutSeconds: 900,
    });
    expect(loaded.resolvedRoutes[0]).toMatchObject({
      larkProfile: "codex-main",
      chatId: "oc_chat1",
      realProjectPath: await realpath(projectPath),
      allowedUsers: ["ou_owner1"],
      sandbox: "workspaceWrite",
      requireMention: true,
    });
    expect(loaded.resolvedRoutes[0]?.projectId).toMatch(
      /^project_[a-f0-9]{20}$/,
    );
  });

  it("rejects secret-like fields before schema errors can print values", () => {
    expectBridgeError(
      () => parseBridgeConfigText("version: 1\nappSecret: never-print-this\n"),
      "CONFIG_SECRET_FIELD",
    );
    expectBridgeError(
      () =>
        parseBridgeConfigText("version: 1\nclientSecret: never-print-this\n"),
      "CONFIG_SECRET_FIELD",
    );
  });

  it.each(duplicateCases)("rejects %s", async (_label, code, mutate) => {
    const root = await mkdtemp(join(tmpdir(), "bridge-unique-"));
    const value = structuredClone(
      parseBridgeConfigText(yaml(await project(root, "repo"))),
    );
    mutate(value);
    expectBridgeError(() => parseBridgeConfigText(stringify(value)), code);
  });

  it("rejects malformed IDs, unknown keys, and empty effective authorization", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-invalid-"));
    const projectPath = await project(root, "repo");
    expectBridgeError(
      () =>
        parseBridgeConfigText(yaml(projectPath).replace("oc_chat1", "chat1")),
      "CONFIG_SCHEMA_INVALID",
    );
    expect(() =>
      parseBridgeConfigText(
        yaml(projectPath).replace(
          "name: one",
          "name: one\n      mystery: true",
        ),
      ),
    ).toThrow();
    expectBridgeError(
      () =>
        parseBridgeConfigText(yaml(projectPath).replace("- ou_owner1", "[]")),
      "CONFIG_ROUTE_WITHOUT_ALLOWED_USERS",
    );
  });
});

describe("project paths", () => {
  it("resolves symlinks, reports Git root, and detects shared real paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-path-"));
    const projectPath = await project(root, "repo");
    const nested = join(projectPath, "packages", "api");
    await mkdir(nested, { recursive: true });
    const link = join(root, "linked");
    await symlink(nested, link);
    const normalized = await normalizeProjectPath(link, {
      homeDir: join(root, "home"),
    });
    expect(normalized.realPath).toBe(await realpath(nested));
    expect(normalized.gitRoot).toBe(await realpath(projectPath));

    const value = parseBridgeConfigText(yaml(link));
    value.bots[0]?.routes.push({
      chatId: "oc_chat2",
      name: "two",
      projectPath: nested,
      enabled: true,
      requireMention: true,
    });
    const path = join(root, "bridge.yaml");
    await writeFile(path, stringify(value));
    const loaded = await loadBridgeConfig(path, {
      homeDir: join(root, "home"),
    });
    expect(loaded.warnings).toHaveLength(1);
    expect(loaded.warnings[0]).toContain("share the same real project path");
  });

  it("rejects root, home, missing, relative, non-directory and non-Git paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-path-bad-"));
    const home = join(root, "home");
    await mkdir(home);
    const plain = join(root, "plain");
    await mkdir(plain);
    const file = join(root, "file");
    await writeFile(file, "x");
    const cases: Array<[string, string]> = [
      ["relative", "CONFIG_PROJECT_PATH_NOT_ABSOLUTE"],
      [join(root, "missing"), "CONFIG_PROJECT_PATH_MISSING"],
      [file, "CONFIG_PROJECT_PATH_NOT_DIRECTORY"],
      [home, "CONFIG_PROJECT_PATH_TOO_BROAD"],
      [plain, "CONFIG_PROJECT_NOT_GIT"],
    ];
    for (const [path, code] of cases) {
      await expect(
        normalizeProjectPath(path, { homeDir: home }),
      ).rejects.toMatchObject({ code });
    }
    await expect(
      normalizeProjectPath("/", { homeDir: home }),
    ).rejects.toMatchObject({
      code: "CONFIG_PROJECT_PATH_TOO_BROAD",
    });
    await expect(
      normalizeProjectPath(plain, { homeDir: home, skipGitRepoCheck: true }),
    ).resolves.toMatchObject({
      realPath: await realpath(plain),
    });
  });
});

describe("project configuration service", () => {
  it("supports dry-run, atomic add, idempotency, guarded rebind, list and disable", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-projects-"));
    const first = await project(root, "first");
    const second = await project(root, "second");
    const configPath = join(root, "bridge.yaml");
    await writeFile(
      configPath,
      stringify({
        version: 1,
        bots: [
          {
            id: "main",
            larkProfile: "codex-main",
            defaultAllowedUsers: ["ou_owner1"],
            routes: [],
          },
        ],
      }),
    );
    const service = new ProjectConfigService(configPath, {
      baseDir: root,
      homeDir: join(root, "home"),
    });
    const input = {
      profile: "codex-main",
      chatId: "oc_newchat",
      projectPath: first,
      name: "first",
      sandbox: "readOnly" as const,
    };

    const preview = await service.add(input, true);
    expect(preview.change.operation).toBe("add");
    expect(preview.normalizedPath).toMatchObject({
      realPath: await realpath(first),
      gitRoot: await realpath(first),
    });
    expect(preview.resolvedRoute).toMatchObject({
      allowedUsers: ["ou_owner1"],
      sandbox: "readOnly",
      approvalPolicy: "never",
    });
    expect((await service.list()).projects).toHaveLength(0);

    await service.add(input);
    expect((await service.list()).projects).toMatchObject([
      { chatId: "oc_newchat", enabled: true },
    ]);
    const minimalInput = {
      profile: input.profile,
      chatId: input.chatId,
      projectPath: input.projectPath,
      name: input.name,
    };
    expect((await service.add(minimalInput)).changed).toBe(false);
    await expect(
      service.add({ ...minimalInput, projectPath: second }),
    ).rejects.toMatchObject({
      code: "CONFIG_ROUTE_REBIND_CONFIRMATION_REQUIRED",
    });
    expect(
      (
        await service.add({
          ...minimalInput,
          projectPath: second,
          confirmRebind: true,
        })
      ).change.operation,
    ).toBe("replace");
    expect(
      (await service.disable("codex-main", "oc_newchat")).change.operation,
    ).toBe("disable");
    expect((await service.list()).projects[0]?.enabled).toBe(false);
  });
});

describe("profile configuration service", () => {
  it("adds, updates, lists, and disables named lark-cli profiles", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-profiles-"));
    const configPath = join(root, "bridge.yaml");
    await writeFile(configPath, stringify({ version: 1, bots: [] }));
    const service = new ProfileConfigService(configPath, {
      baseDir: root,
      homeDir: join(root, "home"),
    });

    expect(
      (
        await service.add(
          {
            id: "main",
            larkProfile: "codex-main",
            defaultAllowedUsers: ["ou_owner1"],
          },
          true,
        )
      ).operation,
    ).toBe("add");
    expect(await service.list()).toEqual([]);
    await service.add({
      id: "main",
      larkProfile: "codex-main",
      defaultAllowedUsers: ["ou_owner1"],
    });
    expect(await service.list()).toMatchObject([
      { id: "main", larkProfile: "codex-main", enabled: true },
    ]);
    expect((await service.disable("main")).operation).toBe("disable");
    expect(await service.list()).toMatchObject([{ enabled: false }]);
  });
});
