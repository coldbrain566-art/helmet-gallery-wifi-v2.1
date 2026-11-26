# Helmet Gallery Router Connector — Phase 1

## What this phase does
- Registers multiple routers in the central Supabase-backed server.
- Gives each router its own random API key. Only a SHA-256 hash is stored in the database.
- Router sends a heartbeat over HTTPS every 60 seconds.
- Admin panel can create, list, see online/offline status, and revoke router keys.

## Important limitations
This is deliberately a first, non-disruptive integration stage. It does **not** yet:
- authenticate captive-portal clients through the cloud;
- sync vouchers to routers;
- execute `ndsctl` commands or change firewall/Wi-Fi;
- provide offline voucher fallback.

Do not describe a router as fully integrated until those later phases are implemented and tested.

## 1. Back up first
Export/backup the Supabase database and keep a copy of the current Render deployment settings. Do not replace the live deployment yet.

## 2. Supabase migration
Run `supabase_router_connector_phase1.sql` in Supabase SQL Editor. This creates the `public.routers` table. Do not run it until you have a database backup.

## 3. Server environment variable
Generate a random value of at least 32 characters and add it to Render Environment Variables as:
`ROUTER_KEY_PEPPER`

Keep this value private. It must never be put on the router. Do not change the existing Supabase secret, Telegram token, admin password, or session secret.

## 4. Local pre-deployment checks
From the project folder run:
```sh
npm install
npm run check
```
Also check the OpenWrt shell script syntax on a Linux/macOS/WSL shell:
```sh
sh -n openwrt/usr/bin/helmet-router-connector
```
These are syntax checks only. A real end-to-end test requires a separate staging Render service, its own Supabase staging project/database, and staging environment variables.

## 5. Deploy server files
Replace the project files in a staging/test deployment first:
- `server.js`
- `admin.html`
Keep existing `portal.html`, `package.json`, logo, and QR image unchanged.
Add `ROUTER_KEY_PEPPER` to the staging service environment. Run `npm install` and `npm run check`.

## 6. Create a router
Log into `/admin`, open Router, enter a name and location, then create it. Copy the API key immediately; it is displayed only once. If lost, revoke that router and create a replacement.

## 7. Install on OpenWrt (only after cloud-side test)
The router script requires `curl`, `ubus`, and `jsonfilter`.
- Copy `openwrt/usr/bin/helmet-router-connector` to `/usr/bin/` and set mode 700.
- Copy `openwrt/etc/init.d/helmet-router-connector` to `/etc/init.d/` and set mode 700.
- Create `/etc/helmet-router-connector.conf` with:
  ```
  HG_SERVER_URL='https://YOUR-STAGING-SERVER'
  HG_ROUTER_API_KEY='PASTE_THE_ONE_TIME_ROUTER_KEY'
  HG_INTERVAL_SECONDS='60'
  ```
- Set config mode 600.
- Start manually for a short test first: `/usr/bin/helmet-router-connector`
- Stop with Ctrl+C. If heartbeat is visible in Admin > Router, then enable:
  ` /etc/init.d/helmet-router-connector enable`
  ` /etc/init.d/helmet-router-connector start`

Use a real HTTPS certificate. The connector does not disable TLS verification.

## Rollback
Do not remove existing portal/voucher scripts. To stop this connector:
`/etc/init.d/helmet-router-connector stop`
`/etc/init.d/helmet-router-connector disable`
Then remove only the two connector files and its config after stopping it.

## Security
- Router API key is shown once and stored hashed server-side.
- No Supabase key, Telegram token, admin password, or session secret is copied to the router.
- Revoke a lost/stolen router from Admin > Router.
- This phase sends only router model, firmware, uptime and source IP metadata.


## Phase 1.1 security note
The routers table has RLS enabled and browser roles `anon` and `authenticated` have no table privileges. The server's service-role key remains server-side. Do not run this migration against production until a backup exists and you have confirmed the intended Supabase project.
