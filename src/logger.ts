import pino from "pino";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  redact: {
    paths: ["*.holderName", "*.email", "*.full_name", "req.headers.authorization"],
    censor: "[redacted]",
  },
});
