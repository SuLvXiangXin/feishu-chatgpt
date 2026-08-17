import { constants } from "node:fs";
import { access, lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";

import { BridgeError } from "../errors.js";

export interface ProjectPathOptions {
  homeDir?: string;
  forbiddenPaths?: string[];
  requireWriteAccess?: boolean;
  skipGitRepoCheck?: boolean;
}

export interface NormalizedProjectPath {
  inputPath: string;
  absolutePath: string;
  realPath: string;
  gitRoot?: string;
}

async function existingGitRoot(start: string): Promise<string | undefined> {
  let current = start;
  const root = parse(current).root;
  while (true) {
    try {
      const marker = await lstat(join(current, ".git"));
      if (marker.isDirectory() || marker.isFile()) return current;
    } catch {
      // Continue upwards. Worktrees use a .git file and regular repositories use a directory.
    }
    if (current === root) return undefined;
    current = dirname(current);
  }
}

export async function normalizeProjectPath(
  inputPath: string,
  options: ProjectPathOptions = {},
): Promise<NormalizedProjectPath> {
  if (!isAbsolute(inputPath)) {
    throw new BridgeError(
      "CONFIG_PROJECT_PATH_NOT_ABSOLUTE",
      `Project path must be absolute: ${inputPath}`,
    );
  }

  const absolutePath = resolve(inputPath);
  let realPath: string;
  try {
    const stats = await stat(absolutePath);
    if (!stats.isDirectory()) {
      throw new BridgeError(
        "CONFIG_PROJECT_PATH_NOT_DIRECTORY",
        `Project path is not a directory: ${absolutePath}`,
      );
    }
    realPath = await realpath(absolutePath);
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError(
      "CONFIG_PROJECT_PATH_MISSING",
      `Project path does not exist: ${absolutePath}`,
      error,
    );
  }

  const resolvedHome = await realpath(options.homeDir ?? homedir()).catch(() =>
    resolve(options.homeDir ?? homedir()),
  );
  const forbidden = new Set<string>([parse(realPath).root, resolvedHome]);
  for (const path of options.forbiddenPaths ?? []) {
    forbidden.add(await realpath(path).catch(() => resolve(path)));
  }
  if (forbidden.has(realPath)) {
    throw new BridgeError(
      "CONFIG_PROJECT_PATH_TOO_BROAD",
      `Project path is too broad and cannot be bound: ${realPath}`,
    );
  }

  try {
    await access(
      realPath,
      constants.R_OK |
        (options.requireWriteAccess === true ? constants.W_OK : 0),
    );
  } catch (error) {
    throw new BridgeError(
      "CONFIG_PROJECT_PATH_ACCESS",
      `Project path is not accessible: ${realPath}`,
      error,
    );
  }

  const gitRoot = await existingGitRoot(realPath);
  if (gitRoot === undefined && options.skipGitRepoCheck !== true) {
    throw new BridgeError(
      "CONFIG_PROJECT_NOT_GIT",
      `Project path is not inside a Git repository: ${realPath}`,
    );
  }

  return {
    inputPath,
    absolutePath,
    realPath,
    ...(gitRoot === undefined ? {} : { gitRoot }),
  };
}
