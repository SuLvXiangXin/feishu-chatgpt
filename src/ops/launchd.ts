import { homedir } from "node:os";
import { resolve } from "node:path";

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export interface LaunchdOptions {
  label?: string;
  nodeBinary: string;
  cliPath: string;
  workingDirectory: string;
  configPath: string;
  logDirectory: string;
  environmentPath?: string;
  keepAlive?: boolean;
}

export function renderLaunchdPlist(options: LaunchdOptions): string {
  const label = options.label ?? "com.local.feishu-codex-bridge";
  const args = [
    options.nodeBinary,
    options.cliPath,
    "service",
    "run",
    "--config",
    options.configPath,
  ];
  const argumentXml = args
    .map((argument) => `      <string>${escapeXml(argument)}</string>`)
    .join("\n");
  const logDirectory = resolve(options.logDirectory);
  const environmentPath =
    options.environmentPath ??
    "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argumentXml}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(resolve(options.workingDirectory))}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(environmentPath)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <${options.keepAlive === false ? "false" : "true"}/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(resolve(logDirectory, "service.stdout.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(resolve(logDirectory, "service.stderr.log"))}</string>
</dict>
</plist>
`;
}

export function defaultLaunchAgentPath(
  label = "com.local.feishu-codex-bridge",
) {
  return resolve(homedir(), "Library", "LaunchAgents", `${label}.plist`);
}
