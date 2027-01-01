import express, { type NextFunction, type Request, type Response } from "express";
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { config } from "./config.js";
import * as db from "./db.js";
import { logger } from "./logger.js";
import { getLastResult, runSync, startScheduler, processLink } from "./sync.js";
import { listAllIssuedTickets, listEvents } from "./ticketTailor.js";
import { tevalisGet } from "./tevalis.js";

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1); // Railway's proxy, so the lockout counts each visitor
app.use((_req, res, next) => {
  res.set({
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=31536000",
    "X-Robots-Tag": "noindex, nofollow",
  });
  next();
});
app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

// One shared password (ADMIN_PASSWORD) via the browser's Basic Auth prompt.
// 10 wrong passwords from one address locks it out for 15 minutes.
const LOCK_MS = 15 * 60 * 1000;
const wrong = new Map<string, number[]>();

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization ?? "";
  const ip = req.ip ?? "";
  const now = Date.now();
  const mine = (wrong.get(ip) ?? []).filter((t) => now - t < LOCK_MS);
  if (mine.length >= 10) {
    res.status(429).send("Too many wrong passwords. Try again in 15 minutes.");
    return;
  }
  const [scheme, encoded] = header.split(" ");
  if (scheme === "Basic" && encoded) {
    const pass = Buffer.from(encoded, "base64").toString().split(":").slice(1).join(":");
    const a = Buffer.from(pass);
    const b = Buffer.from(config.adminPassword());
    if (a.length === b.length && timingSafeEqual(a, b)) {
      wrong.delete(ip);
      return next();
    }
    if (wrong.size > 10000) wrong.clear();
    mine.push(now);
    wrong.set(ip, mine);
  }
  res.set("WWW-Authenticate", 'Basic realm="Ticket vouchers"').status(401).send("Login required");
}
app.use(requireAdmin);

const page = readFileSync(fileURLToPath(new URL("../public/index.html", import.meta.url)), "utf8");
app.get("/", (_req, res) => {
  res.type("html").send(page);
});

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response) =>
    fn(req, res).catch((err) => {
      logger.error({ err: String(err), path: req.path }, "Request failed");
      res.status(500).json({ error: String(err instanceof Error ? err.message : err) });
    });

app.get(
  "/api/status",
  wrap(async (_req, res) => {
    res.json({
      dryRun: config.dryRun,
      syncIntervalMinutes: config.syncIntervalMinutes,
      lastSync: getLastResult(),
      counts: await db.statusCounts(),
    });
  })
);

app.get(
  "/api/events",
  wrap(async (_req, res) => {
    const events = await listEvents();
    res.json(
      events.map((e) => ({
        id: e.id,
        name: e.name,
        start: e.start?.iso ?? e.start?.date ?? null,
        status: e.status ?? null,
        ticketTypes: (e.ticket_types ?? []).map((t) => ({ id: t.id, name: t.name, price: t.price ?? null })),
      }))
    );
  })
);

// Read-only look at both systems: ticket counts per event and what Tevalis
// already holds. Makes GET calls only — never creates anything.
app.get(
  "/api/inspect",
  wrap(async (_req, res) => {
    const out: Record<string, unknown> = {};

    try {
      const [events, tickets] = await Promise.all([listEvents(), listAllIssuedTickets()]);
      const byEvent = new Map<string, Record<string, number>>();
      for (const t of tickets) {
        const c = byEvent.get(t.event_id) ?? {};
        c[t.status] = (c[t.status] ?? 0) + 1;
        const ci = (t as unknown as { checked_in?: unknown }).checked_in;
        if (ci === true || ci === "true") c.checked_in = (c.checked_in ?? 0) + 1;
        byEvent.set(t.event_id, c);
      }
      out.ticketTailor = {
        totalTickets: tickets.length,
        ticketFields: tickets[0] ? Object.keys(tickets[0]).sort() : [],
        sampleTicket: tickets[0]
          ? Object.fromEntries(
              Object.entries(tickets[0]).filter(([k]) => !/name|email|phone|address/i.test(k))
            )
          : null,
        events: events.map((e) => ({
          id: e.id,
          name: e.name,
          ticketTypes: (e.ticket_types ?? []).map((t) => ({ id: t.id, name: t.name, pricePence: t.price ?? null })),
          tickets: byEvent.get(e.id) ?? {},
        })),
        ticketsOnOtherEvents: [...byEvent.entries()]
          .filter(([id]) => !events.some((e) => e.id === id))
          .map(([id, c]) => ({ eventId: id, tickets: c })),
      };
    } catch (err) {
      out.ticketTailor = { error: String(err) };
    }

    try {
      const sites = await tevalisGet("Sites");
      out.tevalisSites = Array.isArray(sites)
        ? sites.map((s: Record<string, unknown>) =>
            Object.fromEntries(Object.entries(s).filter(([k]) => /id|name/i.test(k)))
          )
        : sites;
    } catch (err) {
      out.tevalisSites = { error: String(err) };
    }

    try {
      const vouchers = await tevalisGet("WebVouchers/GetActiveVouchers");
      const list = Array.isArray(vouchers) ? (vouchers as Array<Record<string, unknown>>) : [];
      out.tevalisActiveWebVouchers = {
        count: list.length,
        totalValue: list.reduce((a, v) => a + Number(v.Value ?? 0), 0),
        latest: list.slice(-5),
        raw: Array.isArray(vouchers) ? undefined : vouchers,
      };
    } catch (err) {
      out.tevalisActiveWebVouchers = { error: String(err) };
    }

    res.json(out);
  })
);

app.get(
  "/api/rules",
  wrap(async (_req, res) => {
    res.json(await db.listRules());
  })
);

const RuleInput = z.object({
  name: z.string().trim().min(1).max(191),
  ttEventId: z.string().trim().min(1).max(64),
  ttTicketTypeId: z.string().trim().max(64).optional().nullable().transform((v) => v || null),
  tevalisSiteId: z.coerce.number().int().positive(),
  value: z.coerce.number().positive().max(10000),
  expiryDate: z
    .string()
    .optional()
    .nullable()
    .transform((v) => (v ? new Date(`${v}T00:00:00Z`) : null)),
});

app.post(
  "/api/rules",
  wrap(async (req, res) => {
    const parsed = RuleInput.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
    try {
      const id = await db.insertRule(parsed.data);
      res.status(201).json({ id });
    } catch (err) {
      if (String(err).includes("Duplicate")) return res.status(409).json({ error: "There is already a rule for that event / ticket type" });
      throw err;
    }
  })
);

app.post(
  "/api/rules/:id/enabled",
  wrap(async (req, res) => {
    await db.setRuleEnabled(Number(req.params.id), Boolean(req.body?.enabled));
    res.json({ ok: true });
  })
);

// Expiry is read from the rule when each voucher is created, so changing it
// affects vouchers not yet sent to Tevalis (not ones already created).
app.post(
  "/api/rules/:id/expiry",
  wrap(async (req, res) => {
    const v = req.body?.expiryDate;
    if (v != null && v !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(String(v))) {
      return res.status(400).json({ error: "expiryDate must be YYYY-MM-DD or empty for never" });
    }
    await db.setRuleExpiry(Number(req.params.id), v ? new Date(`${v}T00:00:00Z`) : null);
    res.json({ ok: true });
  })
);

app.delete(
  "/api/rules/:id",
  wrap(async (req, res) => {
    const ok = await db.deleteRule(Number(req.params.id));
    if (!ok) return res.status(409).json({ error: "Rule has vouchers linked to it — disable it instead" });
    res.json({ ok: true });
  })
);

app.get(
  "/api/links",
  wrap(async (req, res) => {
    const status = typeof req.query.status === "string" && req.query.status ? req.query.status : undefined;
    res.json(await db.listLinks(status));
  })
);

app.post(
  "/api/links/:id/cancelled",
  wrap(async (req, res) => {
    const ok = await db.transition(Number(req.params.id), ["VOID_NEEDS_CANCEL"], "CANCELLED", { lastError: "Cancelled in Tevalis Back Office (marked by admin)" });
    res.status(ok ? 200 : 409).json({ ok });
  })
);

app.post(
  "/api/links/:id/retry",
  wrap(async (req, res) => {
    if (config.dryRun) return res.status(409).json({ error: "DRY_RUN is on — nothing is sent to Tevalis" });
    const link = await db.getLink(Number(req.params.id));
    if (!link || link.status !== "FAILED") return res.status(409).json({ error: "Only failed vouchers can be retried" });
    const rule = (await db.listRules(true)).find((r) => r.id === link.ruleId);
    if (!rule) return res.status(409).json({ error: "Rule is disabled" });
    await db.resetAttempts(link.id);
    const outcome = await processLink({ ...link, attempts: 0 }, rule);
    res.json({ outcome, link: await db.getLink(link.id) });
  })
);

// Sends ONE dry-run voucher to Tevalis, even while DRY_RUN is on, for a till test.
app.post(
  "/api/links/:id/send-one",
  wrap(async (req, res) => {
    const link = await db.getLink(Number(req.params.id));
    if (!link || link.status !== "DRY_RUN") return res.status(409).json({ error: "Only a dry-run voucher can be sent this way" });
    const rule = (await db.listRules(true)).find((r) => r.id === link.ruleId);
    if (!rule) return res.status(409).json({ error: "Rule is disabled" });
    logger.info({ linkId: link.id }, "Single test voucher requested");
    const outcome = await processLink(link, rule);
    res.json({ outcome, link: await db.getLink(link.id) });
  })
);

app.post(
  "/api/sync",
  wrap(async (_req, res) => {
    res.json(await runSync());
  })
);

async function main() {
  await db.migrate();
  app.listen(config.port, () => {
    logger.info({ port: config.port, dryRun: config.dryRun }, "tt-vouchers listening");
  });
  startScheduler();
}

main().catch((err) => {
  logger.fatal({ err: String(err) }, "Startup failed");
  process.exit(1);
});
