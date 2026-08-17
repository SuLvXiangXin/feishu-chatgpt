import { describe, expect, it } from "vitest";

import { renderLaunchdPlist } from "../../src/ops/launchd.js";

describe.skipIf(process.platform === "win32")("renderLaunchdPlist", () => {
  it("escapes paths and keeps the app server local", () => {
    const plist = renderLaunchdPlist({
      nodeBinary: "/opt/node",
      cliPath: "/tmp/a&b/cli.js",
      workingDirectory: "/tmp/project",
      configPath: "/tmp/config.yaml",
      logDirectory: "/tmp/logs",
      environmentPath: "/opt/homebrew/bin:/usr/bin:/bin",
    });
    expect(plist).toContain("/tmp/a&amp;b/cli.js");
    expect(plist).toContain("<string>run</string>");
    expect(plist).toContain("/opt/homebrew/bin:/usr/bin:/bin");
    expect(plist).toContain("<key>EnvironmentVariables</key>");
    expect(plist).toContain("<key>Umask</key>\n  <integer>63</integer>");
    expect(plist).not.toContain("ws://");
  });
});
