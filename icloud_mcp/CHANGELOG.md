# Changelog

## 0.1.6

- App icon and logo.
- Startup log now shows version, start time (Europe/Madrid and UTC), Node
  version, pid, port, tool count, Apple ID and from address.
- This changelog.

## 0.1.5

- `mail_get` falls back to the HTML body stripped to text when a message has
  no plain-text part (HTML-only mail previously read as an empty body). Link
  targets are kept in the text.

## 0.1.4

- `calendar_events` expands recurrence-exception blocks, so moved occurrences
  are visible.
- New `event_update_occurrence` tool for editing a single occurrence.
- `event_delete_occurrence` handles moved occurrences.

## 0.1.3

- New `event_delete_occurrence` tool (EXDATE) for deleting a single occurrence.
- `event_update` preserves EXDATE/VALARM and unparsed properties.
- `calendar_events` honours EXDATE.

## 0.1.2

- Timezone fix for calendar events (Europe/Madrid).

## 0.1.0

- Initial release: iCloud Mail (IMAP/SMTP) and Calendar (CalDAV) over MCP,
  bearer-token protected.
