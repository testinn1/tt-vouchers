/**
 * End-to-end test against a real MySQL and fake Ticket Tailor / Tevalis
 * servers. Run with:  DATABASE_URL=mysql://... npm test
 */
import http from "node:http";
import assert from "node:assert/strict";

type Ticket = { id: string; barcode: string; status: string; event_id: string; ticket_type_id: string | null; order_id: string; full_name: string };

const tickets: Ticket[] = [];
for (let i = 1; i <= 150; i++) {
  tickets.push({ id: `it_${i}`, barcode: `BC${i}`, status: "valid", event_id: "ev_1", ticket_type_id: i % 2 ? "tt_std" : "tt_vip", order_id: `or_${i}`, full_name: `Guest ${i}` });
}
tickets.push({ id: "it_other", barcode: "BCX", status: "valid", event_id: "ev_2", ticket_type_id: "tt_x", order_id: "or_x", full_name: "Other" });

const vouchers = new Map<string, { WebVoucherId: number; SerialNumber: string; Value: number; SiteID: number; Notes: string }>();
let nextVoucherId = 1000;
let failNextCreates = 0;
let createCalls = 0;
const seenHeaders: http.IncomingHttpHeaders[] = [];

const tt = http.createServer((req, res) => {
  const url = new URL(req.url!, "http://x");
  assert.equal(req.headers.authorization, `Basic ${Buffer.from("sk_test:").toString("base64")}`);
  if (url.pathname === "/v1/issued_tickets") {
    const ev = url.searchParams.get("event_id");
    let list = tickets.filter((t) => t.event_id === ev);
    const after = url.searchParams.get("starting_after");
    if (after) list = list.slice(list.findIndex((t) => t.id === after) + 1);
    const limit = Number(url.searchParams.get("limit"));
    res.end(JSON.stringify({ data: list.slice(0, limit), links: {} }));
    return;
  }
  if (url.pathname === "/v1/events") {
    res.end(JSON.stringify({ data: [{ id: "ev_1", name: "Christmas Party", ticket_types: [{ id: "tt_std", name: "Standard", price: 2000 }] }] }));
    return;
  }
  res.statusCode = 404;
  res.end("{}");
});

const tev = http.createServer((req, res) => {
  seenHeaders.push(req.headers);
  const url = new URL(req.url!, "http://x");
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (url.pathname === "/WebVouchers/CreateVoucher") {
      createCalls++;
      if (failNextCreates > 0) {
        failNextCreates--;
        res.statusCode = 500;
        res.end(JSON.stringify({ Message: "boom" }));
        return;
      }
      const b = JSON.parse(body);
      if (vouchers.has(b.SerialNumber)) {
        res.statusCode = 400;
        res.end(JSON.stringify({ Message: "Duplicate serial" }));
        return;
      }
      const v = { WebVoucherId: nextVoucherId++, SerialNumber: b.SerialNumber, Value: b.Value, SiteID: b.SiteID, Notes: b.Notes, DateSold: "", ExpiryDate: b.ExpiryDate ?? "" };
      vouchers.set(b.SerialNumber, v);
      res.end(JSON.stringify(v));
      return;
    }
    if (url.pathname === "/WebVouchers/GetVoucherBySerial") {
      const v = vouchers.get(url.searchParams.get("SerialNo")!);
      res.end(JSON.stringify(v ? { Error: null, WebVoucher: v } : { Error: "Not found", WebVoucher: null }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
});

await new Promise<void>((r) => tt.listen(4101, r));
await new Promise<void>((r) => tev.listen(4102, r));

Object.assign(process.env, {
  TT_BASE_URL: "http://localhost:4101/",
  TT_API_KEY: "sk_test",
  TEVALIS_BASE_URL: "http://localhost:4102/",
  TEVALIS_COMPANY_ID: "123",
  TEVALIS_GUID: "g1",
  TEVALIS_GUID2: "g2",
  TEVALIS_DEV_ID: "d1",
  ADMIN_PASSWORD: "x",
  DRY_RUN: "true",
  LOG_LEVEL: "silent",
});

const { config } = await import("../src/config.js");
const db = await import("../src/db.js");
const { runSync } = await import("../src/sync.js");

await db.pool.query("DROP TABLE IF EXISTS voucher_links");
await db.pool.query("DROP TABLE IF EXISTS rules");
await db.migrate();
await db.migrate(); // idempotent

const evRule = await db.insertRule({ name: "Christmas Party", ttEventId: "ev_1", ttTicketTypeId: null, tevalisSiteId: 8988, value: 20, expiryDate: new Date("2026-12-31T00:00:00Z") });
const vipRule = await db.insertRule({ name: "Christmas Party VIP", ttEventId: "ev_1", ttTicketTypeId: "tt_vip", tevalisSiteId: 8988, value: 35.5, expiryDate: null });
await assert.rejects(db.insertRule({ name: "dup", ttEventId: "ev_1", ttTicketTypeId: null, tevalisSiteId: 1, value: 1, expiryDate: null }), /Duplicate/);

// 1. Dry run: everything recorded, nothing sent.
let r = await runSync();
assert.equal(r.ticketsSeen, 150, "paginates past 100");
assert.equal(r.newTickets, 150);
assert.equal(createCalls, 0, "dry run sends nothing");
let counts = await db.statusCounts();
assert.equal(counts.DRY_RUN.count, 150);
assert.equal(counts.DRY_RUN.value, 75 * 20 + 75 * 35.5, "VIP rule beats event rule");
console.log("✓ dry run records 150 tickets, sends nothing, ticket-type rule wins");

// 2. Go live with first two creates failing.
config.dryRun = false;
failNextCreates = 2;
r = await runSync();
assert.equal(r.created, 148);
assert.equal(r.failed, 2);
assert.equal(vouchers.size, 148);
const h = seenHeaders.find((x) => x["companyid"]);
assert.ok(h && h.companyid === "123" && h.guid === "g1" && h.guid2 === "g2" && h.devid === "d1", "Tevalis auth headers sent");
const v1 = [...vouchers.values()].find((v) => v.SerialNumber === "BC4")!;
assert.equal(v1.Value, 35.5);
assert.equal(v1.SiteID, 8988);
assert.match(v1.Notes, /Christmas Party VIP \| or_4 \| Guest 4/);
const v3 = vouchers.get("BC3") as unknown as { ExpiryDate: string };
assert.equal(v3.ExpiryDate, "2026-12-31T23:59:59");
console.log("✓ live: 148 created with correct value/site/serial/notes/expiry, 2 failed");

// 3. Retry of failures, and nothing duplicated.
r = await runSync();
assert.equal(r.created, 2);
assert.equal(r.newTickets, 0);
assert.equal(vouchers.size, 150);
const callsBefore = createCalls;
r = await runSync();
assert.equal(createCalls, callsBefore, "third sync makes no create calls");
console.log("✓ failures retried, re-syncs create nothing");

// 4. Crash mid-create: row stuck PENDING but voucher exists → adopted, not duplicated.
tickets.push({ id: "it_crash", barcode: "BCCRASH", status: "valid", event_id: "ev_1", ticket_type_id: "tt_std", order_id: "or_c", full_name: "Crash" });
vouchers.set("BCCRASH", { WebVoucherId: 9999, SerialNumber: "BCCRASH", Value: 20, SiteID: 8988, Notes: "" });
await db.insertLinkIfNew({ issuedTicketId: "it_crash", barcode: "BCCRASH", ttEventId: "ev_1", ttTicketTypeId: "tt_std", ttOrderId: "or_c", holderName: "Crash", ruleId: evRule, tevalisSiteId: 8988, value: 20, status: "PENDING" });
const before = createCalls;
r = await runSync();
assert.equal(createCalls, before, "no create call for adopted voucher");
assert.equal((await db.getLinkByTicket("it_crash"))!.tevalisVoucherId, 9999);
console.log("✓ PENDING row adopts the existing Tevalis voucher");

// 5. Void after voucher created → flagged once.
tickets.find((t) => t.id === "it_5")!.status = "voided";
r = await runSync();
assert.equal(r.voidedFlagged, 1);
r = await runSync();
assert.equal(r.voidedFlagged, 0);
assert.equal((await db.getLinkByTicket("it_5"))!.status, "VOID_NEEDS_CANCEL");
console.log("✓ voided ticket flagged for cancellation once");

// 6. Disabled rule: new tickets still recorded? No — no enabled rule, nothing happens.
await db.setRuleEnabled(evRule, false);
await db.setRuleEnabled(vipRule, false);
tickets.push({ id: "it_new", barcode: "BCNEW", status: "valid", event_id: "ev_1", ticket_type_id: "tt_std", order_id: "or_n", full_name: "New" });
r = await runSync();
assert.equal(r.ticketsSeen, 0);
assert.equal(await db.getLinkByTicket("it_new"), null);
console.log("✓ disabled rules pause everything");

// 7. Ticket on an event with no rule is ignored.
assert.equal(await db.getLinkByTicket("it_other"), null);
console.log("✓ events without a rule are ignored");

assert.equal(await db.deleteRule(evRule), false, "can't delete rule in use");
console.log("\nAll tests passed");
await db.pool.end();
tt.close();
tev.close();
