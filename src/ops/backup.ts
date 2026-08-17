import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";

import { BridgeError } from "../errors.js";
import { writeFileAtomic } from "../config/atomic.js";
import { parseBridgeConfigText } from "../config/loader.js";
import type { StateStore } from "../state/index.js";

export interface BackupManifest {
  version: 1;
  createdAt: string;
  files: Array<{ source: string; backup: string }>;
}

function safeTimestamp(date: Date): string {
  return date.toISOString().replaceAll(":", "-").replaceAll(".", "-");
}

export async function createBackup(
  destinationRoot: string,
  sources: string[],
  now = new Date(),
): Promise<{ directory: string; manifest: BackupManifest }> {
  if (sources.length === 0) {
    throw new BridgeError("BACKUP_EMPTY", "No files were selected for backup");
  }
  await mkdir(resolve(destinationRoot), { recursive: true, mode: 0o700 });
  const directory = resolve(destinationRoot, safeTimestamp(now));
  await mkdir(directory, { recursive: false });
  const files: BackupManifest["files"] = [];
  for (const source of sources) {
    await readFile(source);
    const target = resolve(directory, basename(source));
    await copyFile(source, target);
    files.push({ source: resolve(source), backup: target });
  }
  const manifest: BackupManifest = {
    version: 1,
    createdAt: now.toISOString(),
    files,
  };
  await writeFile(
    resolve(directory, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    { mode: 0o600, flag: "wx" },
  );
  return { directory, manifest };
}

export async function createBridgeBackup(
  destinationRoot: string,
  configPath: string,
  state: StateStore,
  now = new Date(),
): Promise<{ directory: string; manifest: BackupManifest }> {
  const created = await createBackup(destinationRoot, [configPath], now);
  const stateTarget = resolve(created.directory, "bridge.sqlite");
  try {
    await state.backupTo(stateTarget);
    created.manifest.files.push({
      source: state.path,
      backup: stateTarget,
    });
    await writeFile(
      resolve(created.directory, "manifest.json"),
      `${JSON.stringify(created.manifest, null, 2)}\n`,
      { mode: 0o600 },
    );
    return created;
  } catch (error) {
    await rm(created.directory, { recursive: true, force: true }).catch(
      () => {},
    );
    throw error;
  }
}

export async function restoreBridgeBackup(
  manifestPath: string,
  configPath: string,
  state: StateStore,
): Promise<void> {
  const absoluteManifest = resolve(manifestPath);
  let value: unknown;
  try {
    value = JSON.parse(await readFile(absoluteManifest, "utf8")) as unknown;
  } catch (error) {
    throw new BridgeError(
      "BACKUP_MANIFEST_INVALID",
      `Could not read backup manifest: ${absoluteManifest}`,
      error,
    );
  }
  if (!isManifest(value)) {
    throw new BridgeError(
      "BACKUP_MANIFEST_INVALID",
      "Backup manifest has an invalid shape",
    );
  }
  const root = dirname(absoluteManifest);
  for (const file of value.files) assertInsideBackup(root, file.backup);
  const configEntry = value.files.find(
    (file) => resolve(file.source) === resolve(configPath),
  );
  const stateEntry = value.files.find(
    (file) => basename(file.backup) === "bridge.sqlite",
  );
  if (configEntry === undefined || stateEntry === undefined) {
    throw new BridgeError(
      "BACKUP_INCOMPLETE",
      "Backup must contain the selected configuration and bridge.sqlite",
    );
  }
  const configContents = await readFile(configEntry.backup, "utf8");
  parseBridgeConfigText(configContents);
  await state.restoreFrom(stateEntry.backup);
  await writeFileAtomic(configPath, configContents);
}

function isManifest(value: unknown): value is BackupManifest {
  return (
    typeof value === "object" &&
    value !== null &&
    "version" in value &&
    value.version === 1 &&
    "files" in value &&
    Array.isArray(value.files) &&
    value.files.every(isManifestFile)
  );
}

function isManifestFile(
  value: unknown,
): value is BackupManifest["files"][number] {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.source === "string" && typeof record.backup === "string";
}

function assertInsideBackup(root: string, path: string): void {
  const nested = relative(root, resolve(path));
  if (nested === "" || (!isAbsolute(nested) && !nested.startsWith("..")))
    return;
  throw new BridgeError(
    "BACKUP_PATH_INVALID",
    `Backup manifest references a file outside its directory: ${path}`,
  );
}
