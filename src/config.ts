import "dotenv/config";

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: () => required("DATABASE_URL"),
  adminPassword: () => required("ADMIN_PASSWORD"),

  // Safe by default: until DRY_RUN=false is set on Railway, nothing is sent
  // to Tevalis — tickets are only logged as DRY_RUN so you can check them.
  dryRun: bool("DRY_RUN", true),
  syncIntervalMinutes: Number(process.env.SYNC_INTERVAL_MINUTES ?? 5),
  maxAttempts: Number(process.env.MAX_ATTEMPTS ?? 5),

  ticketTailor: {
    baseUrl: process.env.TT_BASE_URL ?? "https://api.tickettailor.com/",
    apiKey: () => required("TT_API_KEY"),
  },

  tevalis: {
    // Same credentials and header casing as the QR ordering platform.
    baseUrl: process.env.TEVALIS_BASE_URL ?? "https://api.tevalis.com/",
    companyId: () => required("TEVALIS_COMPANY_ID"),
    guid: () => required("TEVALIS_GUID"),
    guid2: () => required("TEVALIS_GUID2"),
    devId: () => required("TEVALIS_DEV_ID"),
  },
};
