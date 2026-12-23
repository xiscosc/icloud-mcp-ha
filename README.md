# iCloud MCP for Home Assistant

An MCP server for one iCloud account — Mail (IMAP/SMTP) and Calendar
(CalDAV) — packaged as a Home Assistant add-on. Built so an MCP client
(e.g. Muse) can read, move, archive, trash and send mail, and list,
create, update and delete calendar events, without the Apple credentials
ever leaving the Home Assistant host.

## Tools

Mail: `mail_folders`, `mail_search`, `mail_get`, `mail_move`,
`mail_archive`, `mail_trash`, `mail_mark`, `mail_send`,
`mail_draft_create`. There is deliberately no permanent-delete tool.

Calendar: `calendar_list`, `calendar_events` (recurring events expanded,
including moved/edited occurrences), `event_create`, `event_update`,
`event_delete`, `event_delete_occurrence`, `event_update_occurrence`.

`mail_send` and `event_create` accept an `idempotency_key` so a retried
call cannot send or create twice.

## Setup

1. Create an Apple **app-specific password**: account.apple.com →
   Sign-In and Security → App-Specific Passwords (requires 2FA).
2. Generate a bearer key: `openssl rand -hex 32`.
3. Install the add-on, either:
   - add this repo in Settings → Add-ons → Add-on Store → ⋮ →
     Repositories, then install **iCloud MCP**, or
   - copy the `icloud_mcp/` folder to `/addons/icloud_mcp/` on the HA host
     (Samba/SSH add-on) and refresh the store; it appears under
     Local add-ons.
4. In the add-on Configuration tab set `apple_id`, `app_password`,
   `bearer_key`, and optionally `from_address` (defaults to `apple_id`;
   set it if you send from an alias).
5. Start the add-on and check the log: `icloud-mcp-ha listening on :8765`.

## Exposing it to the MCP client

The endpoint is `POST /mcp` with `Authorization: Bearer <bearer_key>`,
stateless streamable HTTP. Do **not** port-forward it. The intended route
is Tailscale: keep the add-on port unmapped and use `tailscale serve` to
proxy `https://<ha-host>.<tailnet>.ts.net/mcp` to the add-on
(`local-icloud-mcp:8765` from the Tailscale add-on container), with an ACL
allowing only the client's device to reach that host on 443.

## Security notes

- The app-specific password lives only in the add-on options on the HA
  host and is sent only to Apple's IMAP/SMTP/CalDAV servers. Revoke it
  any time at account.apple.com.
- The bearer key is compared in constant time; requests without it get
  401. `/health` is unauthenticated and reveals nothing.
- Message bodies and credentials are never logged.

## Development

```sh
cd icloud_mcp
npm install
APPLE_ID=you@icloud.com APP_PASSWORD=xxxx-xxxx-xxxx-xxxx \
BEARER_KEY=$(openssl rand -hex 32) npm run build && npm start
```
