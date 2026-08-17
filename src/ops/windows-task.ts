export interface WindowsTaskDefinition {
  name: string;
  nodeBinary: string;
  cliPath: string;
  workingDirectory: string;
  configPath: string;
  launcherPath: string;
  logPath: string;
}

function powershellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function quoteWindowsArgument(value: string): string {
  if (value.length > 0 && !/[\s"]/u.test(value)) return value;
  let result = '"';
  let backslashes = 0;
  for (const character of value) {
    if (character === "\\") {
      backslashes += 1;
      continue;
    }
    if (character === '"') {
      result += "\\".repeat(backslashes * 2 + 1);
      result += '"';
      backslashes = 0;
      continue;
    }
    result += "\\".repeat(backslashes);
    result += character;
    backslashes = 0;
  }
  result += "\\".repeat(backslashes * 2);
  return `${result}"`;
}

export function renderWindowsLauncher(
  definition: WindowsTaskDefinition,
): string {
  const command = [
    powershellLiteral(definition.nodeBinary),
    powershellLiteral(definition.cliPath),
    powershellLiteral("service"),
    powershellLiteral("run"),
    powershellLiteral("--config"),
    powershellLiteral(definition.configPath),
  ].join(" ");
  return [
    "$ErrorActionPreference = 'Stop'",
    `Set-Location -LiteralPath ${powershellLiteral(definition.workingDirectory)}`,
    `& ${command} *>> ${powershellLiteral(definition.logPath)}`,
    "$bridgeExitCode = $LASTEXITCODE",
    "exit $bridgeExitCode",
    "",
  ].join("\r\n");
}

export function windowsTaskAction(launcherPath: string): string {
  return [
    "powershell.exe",
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    quoteWindowsArgument(launcherPath),
  ].join(" ");
}

export function windowsTaskCreateArgs(
  definition: WindowsTaskDefinition,
): string[] {
  return [
    "/Create",
    "/TN",
    definition.name,
    "/TR",
    windowsTaskAction(definition.launcherPath),
    "/SC",
    "ONLOGON",
    "/RL",
    "LIMITED",
    "/IT",
    "/F",
  ];
}
