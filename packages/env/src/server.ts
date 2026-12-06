import "dotenv/config";
import { createEnv } from "@t3-oss/env-core";
import { z } from "zod";

const FALSE_VALUES = new Set(["false", "0", "no", "off"]);

export const env = createEnv({
  server: {
    CORS_ORIGIN: z.string().optional().default("http://localhost:9876"),
    NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
    STORAGE_PATH: z.string().optional(),
    DEFAULT_SSL_MODE: z.string().optional(),
    // Interface the API server binds to. Unset keeps the historical behaviour
    // (all interfaces); set 127.0.0.1 when a reverse proxy fronts Studio.
    HOST: z.string().optional(),
    // Shared secret required on every request except GET /health when set.
    DBDESK_AUTH_TOKEN: z.string().optional(),
    // "false" keeps connection passwords in memory only (never on disk).
    DBDESK_PERSIST_PASSWORDS: z
      .string()
      .optional()
      .transform((value) => (value === undefined ? true : !FALSE_VALUES.has(value.trim().toLowerCase()))),
  },
  runtimeEnv: process.env,
  emptyStringAsUndefined: true,
});
