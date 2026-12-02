import { config } from "./config.js";
import { requestJson } from "./http.js";

/**
 * Tevalis WebVouchers (v1), from api.tevalis.com/Help:
 *   POST WebVouchers/CreateVoucher               -> WebVoucherDto
 *   GET  WebVouchers/GetVoucherBySerial?SerialNo -> { Error, WebVoucher }
 *
 * Header casing is load-bearing: CompanyId, Guid, Guid2, devId (lowercase d).
 * There is no cancel/delete endpoint — cancellations are done in Back Office.
 */

export type WebVoucher = {
  WebVoucherId: number;
  SerialNumber: string;
  DateSold: string;
  ExpiryDate: string;
  Value: number;
  Notes: string | null;
};

export type CreateVoucherInput = {
  SiteID: number;
  VoucherExpires: boolean;
  ExpiryDate?: string;
  SerialNumber: string;
  Value: number;
  Notes?: string;
};

function headers(): Record<string, string> {
  return {
    CompanyId: config.tevalis.companyId(),
    Guid: config.tevalis.guid(),
    Guid2: config.tevalis.guid2(),
    devId: config.tevalis.devId(),
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

export async function createVoucher(input: CreateVoucherInput): Promise<WebVoucher> {
  const { body } = await requestJson("Tevalis", config.tevalis.baseUrl, "WebVouchers/CreateVoucher", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(input),
  });
  const v = body as WebVoucher | null;
  if (!v || typeof v.WebVoucherId !== "number") {
    throw new Error(`Tevalis CreateVoucher returned an unexpected body: ${JSON.stringify(body)}`);
  }
  return v;
}

/** Read-only GET, used by the /api/inspect check page. */
export async function tevalisGet(path: string): Promise<unknown> {
  const { body } = await requestJson("Tevalis", config.tevalis.baseUrl, path, { method: "GET", headers: headers() });
  return body;
}

/** Returns the active voucher with this serial, or null if Tevalis has none. */
export async function getVoucherBySerial(serial: string): Promise<WebVoucher | null> {
  const qs = new URLSearchParams({ SerialNo: serial });
  const { body } = await requestJson("Tevalis", config.tevalis.baseUrl, `WebVouchers/GetVoucherBySerial?${qs}`, {
    method: "GET",
    headers: headers(),
  });
  const r = body as { Error?: string | null; WebVoucher?: WebVoucher | null } | null;
  return r?.WebVoucher && typeof r.WebVoucher.WebVoucherId === "number" ? r.WebVoucher : null;
}
