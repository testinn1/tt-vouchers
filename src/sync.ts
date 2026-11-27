import { config } from "./config.js";
import * as db from "./db.js";
import { logger } from "./logger.js";
import { createVoucher, getVoucherBySerial } from "./tevalis.js";
import { holderName, listIssuedTicketsForEvent, type IssuedTicket } from "./ticketTailor.js";

export type SyncResult = {
  startedAt: string;
  finishedAt: string;
  dryRun: boolean;
  ticketsSeen: number;
  newTickets: number;
  created: number;
  failed: number;
  voidedFlagged: number;
  errors: string[];
};

let running = false;
let lastResult: SyncResult | null = null;

export function getLastResult(): SyncResult | null {
  return lastResult;
}

/** Ticket-type rule beats an event-wide rule. */
export function pickRule(rules: db.Rule[], t: IssuedTicket): db.Rule | null {
  const forEvent = rules.filter((r) => r.ttEventId === t.event_id);
  return (
    forEvent.find((r) => r.ttTicketTypeId && r.ttTicketTypeId === t.ticket_type_id) ??
    forEvent.find((r) => !r.ttTicketTypeId) ??
    null
  );
}

/** Tevalis wants a local datetime with no zone; end of the chosen day. */
export function tevalisExpiry(d: Date): string {
  return `${d.toISOString().slice(0, 10)}T23:59:59`;
}

export function voucherNotes(rule: db.Rule, link: Pick<db.Link, "ttOrderId" | "holderName">): string {
  return ["Ticket Tailor", rule.name, link.ttOrderId, link.holderName].filter(Boolean).join(" | ").slice(0, 250);
}

/**
 * Creates the Tevalis voucher for one link. Never creates twice:
 *  - the row is moved to PENDING (attempts+1) before the call;
 *  - if a previous attempt's outcome is unknown (PENDING / FAILED), Tevalis is
 *    asked for the serial first and the existing voucher is adopted.
 */
export async function processLink(link: db.Link, rule: db.Rule): Promise<"created" | "failed" | "skipped"> {
  if (link.status === "PENDING" || link.status === "FAILED") {
    try {
      const existing = await getVoucherBySerial(link.barcode);
      if (existing) {
        await db.transition(link.id, [link.status], "CREATED", { tevalisVoucherId: existing.WebVoucherId, lastError: null });
        logger.info({ linkId: link.id, voucherId: existing.WebVoucherId }, "Adopted existing Tevalis voucher");
        return "created";
      }
    } catch (err) {
      // Can't tell whether it exists — don't risk a duplicate this round.
      await db.transition(link.id, [link.status], "FAILED", { lastError: `Serial check failed: ${String(err)}` });
      return "failed";
    }
  }

  const claimed = await db.transition(link.id, [link.status], "PENDING", { bumpAttempts: true });
  if (!claimed) return "skipped"; // another sync got it

  try {
    const v = await createVoucher({
      SiteID: link.tevalisSiteId,
      VoucherExpires: rule.expiryDate != null,
      ...(rule.expiryDate ? { ExpiryDate: tevalisExpiry(new Date(rule.expiryDate)) } : {}),
      SerialNumber: link.barcode,
      Value: Number(link.value),
      Notes: voucherNotes(rule, link),
    });
    await db.transition(link.id, ["PENDING"], "CREATED", { tevalisVoucherId: v.WebVoucherId, lastError: null });
    logger.info({ linkId: link.id, voucherId: v.WebVoucherId, value: link.value, site: link.tevalisSiteId }, "Tevalis voucher created");
    return "created";
  } catch (err) {
    await db.transition(link.id, ["PENDING"], "FAILED", { lastError: String(err) });
    logger.error({ linkId: link.id, err: String(err) }, "Tevalis voucher create failed");
    return "failed";
  }
}

export async function runSync(): Promise<SyncResult> {
  if (running) throw new Error("A sync is already running");
  running = true;
  const r: SyncResult = {
    startedAt: new Date().toISOString(),
    finishedAt: "",
    dryRun: config.dryRun,
    ticketsSeen: 0,
    newTickets: 0,
    created: 0,
    failed: 0,
    voidedFlagged: 0,
    errors: [],
  };

  try {
    const rules = await db.listRules(true);
    // Disabling a rule pauses voucher creation for its tickets too.
    const rulesById = new Map(rules.map((x) => [x.id, x]));
    const eventIds = [...new Set(rules.map((x) => x.ttEventId))];

    // 1. Pull tickets for every event that has a rule; record new ones, flag voids.
    for (const eventId of eventIds) {
      let tickets: IssuedTicket[];
      try {
        tickets = await listIssuedTicketsForEvent(eventId);
      } catch (err) {
        r.errors.push(`Ticket Tailor event ${eventId}: ${String(err)}`);
        continue;
      }

      for (const t of tickets) {
        r.ticketsSeen++;
        const existing = await db.getLinkByTicket(t.id);
        const valid = t.status === "valid";

        if (existing) {
          if (!valid) {
            if (existing.status === "CREATED") {
              if (await db.transition(existing.id, ["CREATED"], "VOID_NEEDS_CANCEL", { lastError: `Ticket ${t.status} in Ticket Tailor — cancel voucher in Tevalis Back Office` })) {
                r.voidedFlagged++;
              }
            } else if (existing.status === "DRY_RUN" || existing.status === "FAILED") {
              await db.transition(existing.id, [existing.status], "CANCELLED", { lastError: `Ticket ${t.status} before a voucher was created` });
            }
          }
          continue;
        }

        if (!valid || !t.barcode) continue;
        const rule = pickRule(rules, t);
        if (!rule) continue;

        const inserted = await db.insertLinkIfNew({
          issuedTicketId: t.id,
          barcode: t.barcode,
          ttEventId: t.event_id,
          ttTicketTypeId: t.ticket_type_id ?? null,
          ttOrderId: t.order_id ?? null,
          holderName: holderName(t),
          ruleId: rule.id,
          tevalisSiteId: rule.tevalisSiteId,
          value: Number(rule.value),
          status: config.dryRun ? "DRY_RUN" : "PENDING",
        });
        if (inserted) r.newTickets++;
      }
    }

    // 2. Create vouchers (skipped entirely in dry run).
    if (!config.dryRun) {
      for (const link of await db.linksToProcess(false, config.maxAttempts)) {
        const rule = rulesById.get(link.ruleId);
        if (!rule) continue;
        const outcome = await processLink(link, rule);
        if (outcome === "created") r.created++;
        if (outcome === "failed") r.failed++;
      }
    }
  } catch (err) {
    r.errors.push(String(err));
    logger.error({ err: String(err) }, "Sync failed");
  } finally {
    running = false;
    r.finishedAt = new Date().toISOString();
    lastResult = r;
    logger.info({ ...r }, "Sync finished");
  }
  return r;
}

export function startScheduler(): void {
  const ms = Math.max(1, config.syncIntervalMinutes) * 60_000;
  const tick = () => runSync().catch((err) => logger.warn({ err: String(err) }, "Sync skipped"));
  setTimeout(tick, 5_000);
  setInterval(tick, ms);
}
