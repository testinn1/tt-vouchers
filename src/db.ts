import mysql, { type RowDataPacket, type ResultSetHeader } from "mysql2/promise";
import { config } from "./config.js";

export const pool = mysql.createPool({
  uri: config.databaseUrl(),
  connectionLimit: 5,
  // DECIMAL comes back as a string by default; numbers are what we want.
  decimalNumbers: true,
  timezone: "Z",
});

export type LinkStatus = "DRY_RUN" | "PENDING" | "CREATED" | "FAILED" | "VOID_NEEDS_CANCEL" | "CANCELLED";

export type Rule = {
  id: number;
  name: string;
  ttEventId: string;
  ttTicketTypeId: string | null;
  tevalisSiteId: number;
  value: number;
  expiryDate: Date | null;
  enabled: boolean;
  createdAt: Date;
};

export type Link = {
  id: number;
  issuedTicketId: string;
  barcode: string;
  ttEventId: string;
  ttTicketTypeId: string | null;
  ttOrderId: string | null;
  holderName: string | null;
  ruleId: number;
  tevalisSiteId: number;
  value: number;
  tevalisVoucherId: number | null;
  status: LinkStatus;
  attempts: number;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
};

/** Creates the tables if they don't exist. Safe to run on every start. */
export async function migrate(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS rules (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(191) NOT NULL,
      ttEventId VARCHAR(64) NOT NULL,
      ttTicketTypeId VARCHAR(64) NULL,
      -- MySQL treats NULLs as distinct in UNIQUE keys, so key on a non-null copy.
      ttTicketTypeKey VARCHAR(64) AS (COALESCE(ttTicketTypeId, '*')) STORED,
      tevalisSiteId INT NOT NULL,
      value DECIMAL(10,2) NOT NULL,
      expiryDate DATETIME NULL,
      enabled TINYINT(1) NOT NULL DEFAULT 1,
      createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY rules_event_type (ttEventId, ttTicketTypeKey)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS voucher_links (
      id INT AUTO_INCREMENT PRIMARY KEY,
      issuedTicketId VARCHAR(64) NOT NULL,
      barcode VARCHAR(191) NOT NULL,
      ttEventId VARCHAR(64) NOT NULL,
      ttTicketTypeId VARCHAR(64) NULL,
      ttOrderId VARCHAR(64) NULL,
      holderName VARCHAR(191) NULL,
      ruleId INT NOT NULL,
      tevalisSiteId INT NOT NULL,
      value DECIMAL(10,2) NOT NULL,
      tevalisVoucherId INT NULL,
      status ENUM('DRY_RUN','PENDING','CREATED','FAILED','VOID_NEEDS_CANCEL','CANCELLED') NOT NULL,
      attempts INT NOT NULL DEFAULT 0,
      lastError TEXT NULL,
      createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY links_ticket (issuedTicketId),
      UNIQUE KEY links_barcode (barcode),
      KEY links_status (status),
      KEY links_event (ttEventId),
      CONSTRAINT links_rule FOREIGN KEY (ruleId) REFERENCES rules(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

const ruleCols = "id, name, ttEventId, ttTicketTypeId, tevalisSiteId, value, expiryDate, enabled, createdAt";

function toRule(r: RowDataPacket): Rule {
  return { ...(r as Rule), enabled: Boolean(r.enabled) };
}

export async function listRules(onlyEnabled = false): Promise<Rule[]> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT ${ruleCols} FROM rules ${onlyEnabled ? "WHERE enabled = 1" : ""} ORDER BY createdAt DESC`
  );
  return rows.map(toRule);
}

export async function insertRule(r: Omit<Rule, "id" | "createdAt" | "enabled">): Promise<number> {
  const [res] = await pool.execute<ResultSetHeader>(
    `INSERT INTO rules (name, ttEventId, ttTicketTypeId, tevalisSiteId, value, expiryDate) VALUES (?, ?, ?, ?, ?, ?)`,
    [r.name, r.ttEventId, r.ttTicketTypeId, r.tevalisSiteId, r.value, r.expiryDate]
  );
  return res.insertId;
}

export async function setRuleExpiry(id: number, expiryDate: Date | null): Promise<void> {
  await pool.execute(`UPDATE rules SET expiryDate = ? WHERE id = ?`, [expiryDate, id]);
}

export async function setRuleEnabled(id: number, enabled: boolean): Promise<void> {
  await pool.execute(`UPDATE rules SET enabled = ? WHERE id = ?`, [enabled ? 1 : 0, id]);
}

/** Deletes a rule only if no vouchers have been linked to it. Returns false if it was in use. */
export async function deleteRule(id: number): Promise<boolean> {
  const [rows] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM voucher_links WHERE ruleId = ?`, [id]);
  if (Number(rows[0].n) > 0) return false;
  await pool.execute(`DELETE FROM rules WHERE id = ?`, [id]);
  return true;
}

export async function getLinkByTicket(issuedTicketId: string): Promise<Link | null> {
  const [rows] = await pool.query<RowDataPacket[]>(`SELECT * FROM voucher_links WHERE issuedTicketId = ?`, [issuedTicketId]);
  return (rows[0] as Link | undefined) ?? null;
}

export async function getLink(id: number): Promise<Link | null> {
  const [rows] = await pool.query<RowDataPacket[]>(`SELECT * FROM voucher_links WHERE id = ?`, [id]);
  return (rows[0] as Link | undefined) ?? null;
}

/** Inserts a link if the ticket hasn't been seen before. Returns true if it inserted. */
export async function insertLinkIfNew(
  l: Pick<Link, "issuedTicketId" | "barcode" | "ttEventId" | "ttTicketTypeId" | "ttOrderId" | "holderName" | "ruleId" | "tevalisSiteId" | "value" | "status">
): Promise<boolean> {
  const [res] = await pool.execute<ResultSetHeader>(
    `INSERT IGNORE INTO voucher_links
       (issuedTicketId, barcode, ttEventId, ttTicketTypeId, ttOrderId, holderName, ruleId, tevalisSiteId, value, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [l.issuedTicketId, l.barcode, l.ttEventId, l.ttTicketTypeId, l.ttOrderId, l.holderName, l.ruleId, l.tevalisSiteId, l.value, l.status]
  );
  return res.affectedRows === 1;
}

/**
 * Moves a link from one status to another. The `from` check makes it safe if
 * two syncs ever overlap: only one of them wins the transition.
 */
export async function transition(
  id: number,
  from: LinkStatus[],
  to: LinkStatus,
  extra: { tevalisVoucherId?: number | null; lastError?: string | null; bumpAttempts?: boolean } = {}
): Promise<boolean> {
  const sets = ["status = ?"];
  const args: unknown[] = [to];
  if (extra.tevalisVoucherId !== undefined) {
    sets.push("tevalisVoucherId = ?");
    args.push(extra.tevalisVoucherId);
  }
  if (extra.lastError !== undefined) {
    sets.push("lastError = ?");
    args.push(extra.lastError);
  }
  if (extra.bumpAttempts) sets.push("attempts = attempts + 1");
  const [res] = await pool.execute<ResultSetHeader>(
    `UPDATE voucher_links SET ${sets.join(", ")} WHERE id = ? AND status IN (${from.map(() => "?").join(",")})`,
    [...args, id, ...from] as (string | number | null)[]
  );
  return res.affectedRows === 1;
}

export async function resetAttempts(id: number): Promise<void> {
  await pool.execute(`UPDATE voucher_links SET attempts = 0 WHERE id = ?`, [id]);
}

export async function linksToProcess(dryRun: boolean, maxAttempts: number): Promise<Link[]> {
  const statuses: LinkStatus[] = dryRun ? ["PENDING", "FAILED"] : ["DRY_RUN", "PENDING", "FAILED"];
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT * FROM voucher_links WHERE status IN (?) AND attempts < ? ORDER BY id`,
    [statuses, maxAttempts]
  );
  return rows as Link[];
}

export async function listLinks(status?: string, limit = 500): Promise<Link[]> {
  const where = status ? "WHERE status = ?" : "";
  const args = status ? [status, limit] : [limit];
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT * FROM voucher_links ${where} ORDER BY updatedAt DESC LIMIT ?`,
    args
  );
  return rows as Link[];
}

export async function statusCounts(): Promise<Record<string, { count: number; value: number }>> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT status, COUNT(*) AS n, COALESCE(SUM(value),0) AS v FROM voucher_links GROUP BY status`
  );
  const out: Record<string, { count: number; value: number }> = {};
  for (const r of rows) out[r.status] = { count: Number(r.n), value: Number(r.v) };
  return out;
}
