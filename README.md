# tt-vouchers

Turns Ticket Tailor tickets into Tevalis web vouchers. Each ticket's barcode
becomes the voucher serial number, so staff redeem it on the till by scanning
or typing the code on the guest's ticket.

## How it works

Every `SYNC_INTERVAL_MINUTES` (default 5) the service:

1. Reads the enabled **rules** (Ticket Tailor event, optionally one ticket
   type → Tevalis site ID, voucher value, expiry).
2. Pulls every issued ticket for those events from Ticket Tailor.
3. Records each new valid ticket once (unique on the ticket ID and on the barcode).
4. Calls `POST WebVouchers/CreateVoucher` with
   `SerialNumber = barcode`, `Value`, `SiteID`, `ExpiryDate` (end of day) and
   `Notes = "Ticket Tailor | <rule name> | <order id> | <guest>"`.
5. Flags tickets that are voided in Ticket Tailor after their voucher was made
   as **Voided — cancel in Tevalis**. Tevalis has no cancel endpoint, so
   cancelling is done in Back Office, then you click **Done in Tevalis** on the admin page.

### Never creating a voucher twice

- A ticket is claimed (status `PENDING`, attempts + 1) before the create call.
- If an earlier attempt's outcome is unknown (`PENDING`/`FAILED`), it calls
  `GetVoucherBySerial` first and uses the existing voucher if Tevalis already has it.
- If that check itself fails, it does nothing that round.
- Failures retry automatically up to `MAX_ATTEMPTS`, then wait for a manual
  **Retry** on the admin page.
- Run **one replica only** (set in `railway.json`).

### Dry run

`DRY_RUN` defaults to **true**. In dry run, tickets are recorded and shown on
the admin page as *Dry run (not sent)*, but Tevalis isn't called. When you set
`DRY_RUN=false`, those recorded tickets are sent on the next sync.

## Admin page

`/` — password is `ADMIN_PASSWORD` (any username). From the page you can:

- add or disable rules (events and ticket types load from Ticket Tailor)
- run a sync now
- see every voucher, with failures and voided tickets listed under **Needs attention**.

`/health` needs no password and is used by Railway's health check.

## Railway setup

1. New project → **Deploy from GitHub repo** → this repo.
2. Add a **MySQL** database to the project.
3. Add the service variables from `.env.example`:
   - `DATABASE_URL = ${{MySQL.MYSQL_URL}}`
   - `ADMIN_PASSWORD`
   - `TT_API_KEY`
   - the four `TEVALIS_*` credentials (same as the QR ordering platform)
   - `DRY_RUN=true` to start
4. Settings → Networking → **Generate domain**.

Tables are created on start (`CREATE TABLE IF NOT EXISTS`), so there's no migration step.

## Going live

1. Add a rule for the event with `DRY_RUN=true`, then click **Sync now**.
2. Check the dry-run list: ticket count, values and site.
3. Test one voucher first. Add a rule for a single cheap test ticket type,
   set `DRY_RUN=false`, sync, then redeem that barcode on a Tevalis till.
   Check:
   - it's found by scanning the barcode as well as typing it
   - whether a part spend leaves a balance
   - that it can't be used twice.
4. Then enable the real rules.

## Local

```
npm install
cp .env.example .env   # fill in
npm run dev
DATABASE_URL=mysql://... npm test   # end-to-end test with fake TT/Tevalis APIs (drops its tables)
```
