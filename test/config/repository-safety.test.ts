import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

function lines(path: string): string[] {
  return readFileSync(resolve(path), "utf8")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

describe("repository release safety", () => {
  it("keeps local credentials, configuration and runtime state out of Git", () => {
    const ignored = lines(".gitignore");
    expect(ignored).toEqual(
      expect.arrayContaining([
        "data/",
        "config/bridge.yaml",
        "config/bridge.yaml.*",
        "config/*.local.yaml",
        "config/*.local.yaml.*",
        "config/*.local.yml",
        "config/*.local.yml.*",
        ".env",
        ".env.*",
        "*.log",
      ]),
    );
  });

  it("keeps the same local files out of npm packages", () => {
    const ignored = lines(".npmignore");
    expect(ignored).toEqual(
      expect.arrayContaining([
        "data/",
        "config/bridge.yaml",
        "config/bridge.yaml.*",
        "config/*.local.yaml",
        "config/*.local.yaml.*",
        "config/*.local.yml",
        "config/*.local.yml.*",
        ".env",
        ".env.*",
        "*.log",
      ]),
    );
  });

  it("publishes only the explicit runtime and onboarding allowlist", () => {
    const packageJson = JSON.parse(
      readFileSync(resolve("package.json"), "utf8"),
    ) as { files?: string[] };
    expect(packageJson.files).toEqual(
      expect.arrayContaining([
        "dist/",
        "config/bridge.example.yaml",
        "config/schema.json",
        "docs/",
        ".agents/skills/bind-feishu-project/",
        "AGENTS.md",
        "README.md",
      ]),
    );
    expect(packageJson.files).not.toContain("config/bridge.yaml");
    expect(packageJson.files).not.toContain("data/");
  });
});
