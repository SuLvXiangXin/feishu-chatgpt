import { createHash } from "node:crypto";

import pino, { type Logger } from "pino";

export function opaqueId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

export function createLogger(level: string): Logger {
  return pino({
    level,
    redact: {
      paths: [
        "appSecret",
        "app_secret",
        "accessToken",
        "access_token",
        "token",
        "authorization",
        "req.headers.authorization",
        "config.appSecret",
      ],
      censor: "[REDACTED]",
    },
    serializers: {
      error(error: unknown) {
        if (!(error instanceof Error)) return String(error);
        return {
          name: error.name,
          message: error.message,
          stack: error.stack,
        };
      },
    },
  });
}
