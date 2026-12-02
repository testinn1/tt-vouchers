import { config } from "./config.js";
import { requestJson } from "./http.js";

/**
 * Ticket Tailor API v1. Auth is HTTP Basic with the API key as username and
 * an empty password. Keys belong to ONE box office. Lists are cursor-paged
 * (`starting_after`, limit ≤ 100). Rate limit 5,000 requests / 30 min.
 *
 * Only the fields we use are typed; everything else is ignored.
 */

export type IssuedTicket = {
  id: string; // "it_..."
  barcode: string;
  status: string; // "valid" | "voided"
  event_id: string;
  ticket_type_id: string | null;
  order_id: string | null;
  full_name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
};

export type TtEvent = {
  id: string;
  name: string;
  start?: { date?: string; time?: string; iso?: string } | null;
  status?: string;
  ticket_types?: Array<{ id: string; name: string; price?: number; status?: string }>;
};

type Page<T> = { data: T[]; links?: { next?: string | null } };

function headers(): Record<string, string> {
  const token = Buffer.from(`${config.ticketTailor.apiKey()}:`).toString("base64");
  return { Authorization: `Basic ${token}`, Accept: "application/json" };
}

async function listAll<T extends { id: string }>(path: string, params: Record<string, string>): Promise<T[]> {
  const out: T[] = [];
  let startingAfter: string | undefined;
  // Hard stop so a bad cursor can never loop forever (100 pages = 10,000 rows).
  for (let page = 0; page < 100; page++) {
    const qs = new URLSearchParams({ ...params, limit: "100" });
    if (startingAfter) qs.set("starting_after", startingAfter);
    const { body } = await requestJson("TicketTailor", config.ticketTailor.baseUrl, `${path}?${qs}`, {
      method: "GET",
      headers: headers(),
    });
    const data = (body as Page<T> | null)?.data ?? [];
    out.push(...data);
    if (data.length < 100) break;
    startingAfter = data[data.length - 1].id;
  }
  return out;
}

export function listIssuedTicketsForEvent(eventId: string): Promise<IssuedTicket[]> {
  return listAll<IssuedTicket>("v1/issued_tickets", { event_id: eventId });
}

export function listAllIssuedTickets(): Promise<IssuedTicket[]> {
  return listAll<IssuedTicket>("v1/issued_tickets", {});
}

export function listEvents(): Promise<TtEvent[]> {
  return listAll<TtEvent>("v1/events", {});
}

export function holderName(t: IssuedTicket): string | null {
  const name = t.full_name ?? [t.first_name, t.last_name].filter(Boolean).join(" ");
  return name ? name.trim() : null;
}
