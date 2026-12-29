/**
 * iCloud MCP server — Mail (IMAP/SMTP) + Calendar (CalDAV) for one iCloud
 * account, packaged as a Home Assistant add-on.
 *
 * Transport: stateless streamable HTTP, POST /mcp, bearer-token auth.
 * Credentials: Apple ID + app-specific password, read from the add-on options
 * (/data/options.json) or environment variables. They never leave this host
 * except to Apple's own servers.
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import nodemailer from "nodemailer";
import { createDAVClient, type DAVCalendar } from "tsdav";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

interface Config {
  appleId: string;
  appPassword: string;
  bearerKey: string;
  fromAddress: string;
  port: number;
}

function loadConfig(): Config {
  let options: Record<string, string> = {};
  if (existsSync("/data/options.json")) {
    options = JSON.parse(readFileSync("/data/options.json", "utf8"));
  }
  const get = (env: string, key: string) => process.env[env] || options[key] || "";
  const cfg: Config = {
    appleId: get("APPLE_ID", "apple_id"),
    appPassword: get("APP_PASSWORD", "app_password"),
    bearerKey: get("BEARER_KEY", "bearer_key"),
    fromAddress: get("FROM_ADDRESS", "from_address"),
    port: Number(process.env.PORT || 8765),
  };
  if (!cfg.fromAddress) cfg.fromAddress = cfg.appleId;
  for (const [name, value] of [
    ["apple_id", cfg.appleId],
    ["app_password", cfg.appPassword],
    ["bearer_key", cfg.bearerKey],
  ] as const) {
    if (!value) throw new Error(`Missing required option: ${name}`);
  }
  if (cfg.bearerKey.length < 32) {
    throw new Error("bearer_key must be at least 32 characters (use: openssl rand -hex 32)");
  }
  return cfg;
}

const cfg = loadConfig();
const TIMEZONE = "Europe/Madrid";
const VERSION = "0.1.6";
const STARTED_AT = new Date();

// ---------------------------------------------------------------------------
// Idempotency: remember completed send/create calls so a retry after a
// network hiccup does not send the email or create the event twice.
// ---------------------------------------------------------------------------

const IDEMPOTENCY_FILE = existsSync("/data") ? "/data/idempotency.json" : "./idempotency.json";
type IdempotencyStore = Record<string, { result: string; at: string }>;

function loadIdempotency(): IdempotencyStore {
  try {
    return JSON.parse(readFileSync(IDEMPOTENCY_FILE, "utf8"));
  } catch {
    return {};
  }
}

async function idempotent(
  key: string | undefined,
  fn: () => Promise<string>,
): Promise<string> {
  if (!key) return fn();
  const store = loadIdempotency();
  if (store[key]) return store[key].result;
  const result = await fn();
  store[key] = { result, at: new Date().toISOString() };
  // Keep the store bounded.
  const keys = Object.keys(store);
  if (keys.length > 500) {
    for (const k of keys.slice(0, keys.length - 500)) delete store[k];
  }
  writeFileSync(IDEMPOTENCY_FILE, JSON.stringify(store));
  return result;
}

// ---------------------------------------------------------------------------
// Mail helpers (IMAP + SMTP)
// ---------------------------------------------------------------------------

async function withImap<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  const client = new ImapFlow({
    host: "imap.mail.me.com",
    port: 993,
    secure: true,
    auth: { user: cfg.appleId, pass: cfg.appPassword },
    logger: false,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.logout().catch(() => client.close());
  }
}

/** Resolve a folder by name or special-use role (\Trash, \Archive, ...). */
async function resolveFolder(client: ImapFlow, nameOrRole: string): Promise<string> {
  const boxes = await client.list();
  const byPath = boxes.find((b) => b.path.toLowerCase() === nameOrRole.toLowerCase());
  if (byPath) return byPath.path;
  const byRole = boxes.find((b) => b.specialUse === nameOrRole);
  if (byRole) return byRole.path;
  throw new Error(
    `Folder not found: ${nameOrRole}. Available: ${boxes.map((b) => b.path).join(", ")}`,
  );
}

function smtpTransport() {
  return nodemailer.createTransport({
    host: "smtp.mail.me.com",
    port: 587,
    secure: false,
    requireTLS: true,
    auth: { user: cfg.appleId, pass: cfg.appPassword },
  });
}

interface MailSummary {
  uid: number;
  folder: string;
  from: string;
  to: string;
  subject: string;
  date: string;
  seen: boolean;
  flagged: boolean;
  hasAttachments: boolean;
}

function summarize(folder: string, msg: any): MailSummary {
  const addr = (list: any[] | undefined) =>
    (list ?? []).map((a) => a.name ? `${a.name} <${a.address}>` : a.address).join(", ");
  return {
    uid: msg.uid,
    folder,
    from: addr(msg.envelope?.from),
    to: addr(msg.envelope?.to),
    subject: msg.envelope?.subject ?? "",
    date: msg.envelope?.date ? new Date(msg.envelope.date).toISOString() : "",
    seen: msg.flags?.has("\\Seen") ?? false,
    flagged: msg.flags?.has("\\Flagged") ?? false,
    hasAttachments: (msg.bodyStructure?.childNodes ?? []).some(
      (n: any) => n.disposition === "attachment",
    ),
  };
}

// ---------------------------------------------------------------------------
// Calendar helpers (CalDAV + minimal iCalendar handling)
// ---------------------------------------------------------------------------

async function davClient() {
  return createDAVClient({
    serverUrl: "https://caldav.icloud.com",
    credentials: { username: cfg.appleId, password: cfg.appPassword },
    authMethod: "Basic",
    defaultAccountType: "caldav",
  });
}

async function getCalendars(): Promise<DAVCalendar[]> {
  const client = await davClient();
  const calendars = await client.fetchCalendars();
  return calendars.filter(
    (c) => !c.components || c.components.includes("VEVENT"),
  );
}

async function findCalendar(nameOrUrl: string): Promise<DAVCalendar> {
  const calendars = await getCalendars();
  const match =
    calendars.find((c) => c.url === nameOrUrl) ??
    calendars.find(
      (c) => String(c.displayName ?? "").toLowerCase() === nameOrUrl.toLowerCase(),
    );
  if (!match) {
    throw new Error(
      `Calendar not found: ${nameOrUrl}. Available: ${calendars
        .map((c) => c.displayName)
        .join(", ")}`,
    );
  }
  return match;
}

/** Unfold iCalendar lines and split into property name/params/value. */
function parseIcs(ics: string): Map<string, { params: string; value: string }[]> {
  const unfolded = ics.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "");
  const props = new Map<string, { params: string; value: string }[]>();
  let inEvent = false;
  for (const line of unfolded.split(/\r?\n/)) {
    if (line === "BEGIN:VEVENT") { inEvent = true; continue; }
    if (line === "END:VEVENT") break;
    if (!inEvent) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const [name, ...params] = line.slice(0, colon).split(";");
    const entry = { params: params.join(";"), value: line.slice(colon + 1) };
    const list = props.get(name.toUpperCase()) ?? [];
    list.push(entry);
    props.set(name.toUpperCase(), list);
  }
  return props;
}

/** Unfolded lines of an ICS document. */
function icsLines(ics: string): string[] {
  return ics
    .replace(/\r\n[ \t]/g, "")
    .replace(/\n[ \t]/g, "")
    .split(/\r?\n/)
    .filter((l) => l.length > 0);
}

function propName(line: string): string {
  const colon = line.indexOf(":");
  const head = colon < 0 ? line : line.slice(0, colon);
  return head.split(";")[0].toUpperCase();
}

/** Lines inside the first VEVENT (excluding BEGIN/END:VEVENT), subcomponents
 *  such as VALARM included verbatim. */
function firstVeventLines(ics: string): string[] {
  const out: string[] = [];
  let inEvent = false;
  for (const line of icsLines(ics)) {
    if (!inEvent && line === "BEGIN:VEVENT") { inEvent = true; continue; }
    if (inEvent && line === "END:VEVENT") break;
    if (inEvent) out.push(line);
  }
  return out;
}

/** Whole VEVENT blocks after the first (recurrence exceptions), verbatim. */
function extraVeventBlocks(ics: string): string[] {
  const blocks: string[] = [];
  let current: string[] | null = null;
  let seenFirst = false;
  for (const line of icsLines(ics)) {
    if (line === "BEGIN:VEVENT") {
      if (!seenFirst) { seenFirst = true; continue; }
      current = [line];
    } else if (current) {
      current.push(line);
      if (line === "END:VEVENT") { blocks.push(current.join("\r\n")); current = null; }
    }
  }
  return blocks;
}

/** All VEVENT blocks as unfolded line arrays (master first, then exceptions). */
function veventBlocks(ics: string): string[][] {
  const blocks: string[][] = [];
  let current: string[] | null = null;
  for (const line of icsLines(ics)) {
    if (line === "BEGIN:VEVENT") current = [];
    else if (line === "END:VEVENT") {
      if (current) blocks.push(current);
      current = null;
    } else if (current) current.push(line);
  }
  return blocks;
}

/** Properties of one VEVENT block (subcomponent lines included by name). */
function blockProps(lines: string[]): Map<string, { params: string; value: string }[]> {
  const props = new Map<string, { params: string; value: string }[]>();
  let depth = 0;
  for (const line of lines) {
    const name = propName(line);
    if (name === "BEGIN") { depth++; continue; }
    if (name === "END") { depth--; continue; }
    if (depth > 0) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const [, ...params] = line.slice(0, colon).split(";");
    const list = props.get(name) ?? [];
    list.push({ params: params.join(";"), value: line.slice(colon + 1) });
    props.set(name, list);
  }
  return props;
}

/** Recurrence-exception blocks: RECURRENCE-ID instant -> block lines. */
function exceptionBlocks(ics: string): Map<number, string[]> {
  const out = new Map<number, string[]>();
  for (const block of veventBlocks(ics).slice(1)) {
    const rid = blockProps(block).get("RECURRENCE-ID")?.[0];
    if (rid) out.set(parseIcsDate(rid.value, rid.params).date.getTime(), block);
  }
  return out;
}

/** Properties event_update does not manage, preserved verbatim on rebuild:
 *  EXDATE, VALARM and any other unparsed property. Lines inside a
 *  subcomponent are always kept; SEQUENCE is bumped. */
function preservedLines(ics: string): string[] {
  const managed = new Set([
    "UID", "DTSTAMP", "DTSTART", "DTEND", "SUMMARY", "LOCATION",
    "DESCRIPTION", "RRULE",
  ]);
  const out: string[] = [];
  let depth = 0;
  for (const line of firstVeventLines(ics)) {
    const name = propName(line);
    if (name === "BEGIN") depth++;
    else if (name === "END") depth--;
    else if (depth === 0 && managed.has(name)) continue;
    else if (depth === 0 && name === "SEQUENCE") {
      const n = Number(line.slice(line.indexOf(":") + 1)) || 0;
      out.push(`SEQUENCE:${n + 1}`);
      continue;
    }
    out.push(line);
  }
  return out;
}

/** EXDATE instants (ms since epoch) declared on the first VEVENT. */
function exdateInstants(ics: string): Set<number> {
  const out = new Set<number>();
  for (const entry of parseIcs(ics).get("EXDATE") ?? []) {
    for (const value of entry.value.split(",")) {
      if (value.trim()) out.add(parseIcsDate(value.trim(), entry.params).date.getTime());
    }
  }
  return out;
}

function unescapeIcsText(value: string): string {
  return value
    .replace(/\\n/gi, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\");
}

function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;");
}

/** Offset (ms) of a timezone at an instant, via Intl. */
function tzOffsetMs(timeZone: string, date: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(date);
  const v: Record<string, number> = {};
  for (const part of parts) if (part.type !== "literal") v[part.type] = +part.value;
  const asUtc = Date.UTC(v.year, v.month - 1, v.day, v.hour % 24, v.minute, v.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Wall-clock time in a timezone -> instant. */
function zonedToUtc(timeZone: string, y: number, mo: number, d: number, h: number, mi: number, sec: number): Date {
  const guess = Date.UTC(y, mo - 1, d, h, mi, sec);
  let utc = guess - tzOffsetMs(timeZone, new Date(guess));
  utc = guess - tzOffsetMs(timeZone, new Date(utc));
  return new Date(utc);
}

/** Instant -> iCalendar local date-time string in a timezone. */
function formatIcsLocal(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(date);
  const v: Record<string, string> = {};
  for (const part of parts) if (part.type !== "literal") v[part.type] = part.value;
  const hour = v.hour === "24" ? "00" : v.hour;
  return `${v.year}${v.month}${v.day}T${hour}${v.minute}${v.second}`;
}

/** Parse an iCalendar date/date-time value to a Date. TZID params are
 *  honoured; floating times are treated as TIMEZONE wall time. */
function parseIcsDate(value: string, params = ""): { date: Date; allDay: boolean } {
  const v = value.trim();
  if (/^\d{8}$/.test(v)) {
    return {
      date: new Date(Date.UTC(+v.slice(0, 4), +v.slice(4, 6) - 1, +v.slice(6, 8))),
      allDay: true,
    };
  }
  const m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/);
  if (!m) return { date: new Date(v), allDay: false };
  const [, y, mo, d, h, mi, s, z] = m;
  const tzid = params.match(/TZID=([^;:]+)/i)?.[1]?.replace(/^"|"$/g, "");
  const date = z
    ? new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s))
    : zonedToUtc(tzid || TIMEZONE, +y, +mo, +d, +h, +mi, +s);
  return { date, allDay: false };
}

function formatIcsUtc(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/** Minimal VTIMEZONE so clients show the event in local time, not GMT.
 *  Europe/Madrid rules are spelled out; other zones rely on the TZID alone,
 *  which iCloud/Apple Calendar resolves from its own tz database. */
function vtimezoneLines(timeZone: string): string[] {
  if (timeZone !== "Europe/Madrid") return [];
  return [
    "BEGIN:VTIMEZONE",
    "TZID:Europe/Madrid",
    "BEGIN:DAYLIGHT",
    "DTSTART:19700329T020000",
    "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
    "TZOFFSETFROM:+0100",
    "TZOFFSETTO:+0200",
    "TZNAME:CEST",
    "END:DAYLIGHT",
    "BEGIN:STANDARD",
    "DTSTART:19701025T030000",
    "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
    "TZOFFSETFROM:+0200",
    "TZOFFSETTO:+0100",
    "TZNAME:CET",
    "END:STANDARD",
    "END:VTIMEZONE",
  ];
}

interface CalEvent {
  uid: string;
  calendar: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  notes?: string;
  attendees: string[];
  recurring: boolean;
  exception?: boolean;
  recurrence_id?: string;
  url: string;
}

/** Expand the common RRULE shapes (DAILY/WEEKLY/MONTHLY/YEARLY with
 *  INTERVAL, COUNT, UNTIL, weekly BYDAY) into occurrences inside a window. */
function expandOccurrences(
  start: Date,
  end: Date,
  rrule: string | undefined,
  windowStart: Date,
  windowEnd: Date,
  exdates: Set<number> = new Set(),
): { start: Date; end: Date }[] {
  const duration = end.getTime() - start.getTime();
  if (!rrule) {
    return start < windowEnd && end > windowStart ? [{ start, end }] : [];
  }
  const rule: Record<string, string> = {};
  for (const part of rrule.split(";")) {
    const [k, v] = part.split("=");
    if (k && v) rule[k.toUpperCase()] = v;
  }
  const freq = rule.FREQ;
  const interval = Math.max(1, Number(rule.INTERVAL || 1));
  const count = rule.COUNT ? Number(rule.COUNT) : Infinity;
  const until = rule.UNTIL ? parseIcsDate(rule.UNTIL).date : null;
  const byDay = rule.BYDAY?.split(",").map((d) => d.replace(/^[+-]?\d+/, ""));
  const dayIndex: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

  const occurrences: { start: Date; end: Date }[] = [];
  let produced = 0;
  const cursor = new Date(start);
  // Hard cap so a malformed rule cannot loop forever.
  for (let guard = 0; guard < 5000; guard++) {
    const candidates: Date[] = [];
    if (freq === "WEEKLY" && byDay?.length) {
      const weekStart = new Date(cursor);
      weekStart.setDate(weekStart.getDate() - weekStart.getDay());
      for (const d of byDay) {
        const c = new Date(weekStart);
        c.setDate(c.getDate() + dayIndex[d]);
        c.setHours(start.getHours(), start.getMinutes(), start.getSeconds());
        if (c >= start) candidates.push(c);
      }
      candidates.sort((a, b) => a.getTime() - b.getTime());
    } else {
      candidates.push(new Date(cursor));
    }
    let exhausted = false;
    for (const c of candidates) {
      if (produced >= count || (until && c > until)) { exhausted = true; break; }
      produced++;
      if (exdates.has(c.getTime())) continue;
      if (c >= windowEnd) { exhausted = true; break; }
      const occEnd = new Date(c.getTime() + duration);
      if (occEnd > windowStart) occurrences.push({ start: c, end: occEnd });
    }
    if (exhausted || cursor > windowEnd) break;
    if (freq === "DAILY") cursor.setDate(cursor.getDate() + interval);
    else if (freq === "WEEKLY") cursor.setDate(cursor.getDate() + 7 * interval);
    else if (freq === "MONTHLY") cursor.setMonth(cursor.getMonth() + interval);
    else if (freq === "YEARLY") cursor.setFullYear(cursor.getFullYear() + interval);
    else break;
  }
  return occurrences;
}

// ---------------------------------------------------------------------------
// MCP tools
// ---------------------------------------------------------------------------

// HTML-only mail (no text/plain part) would otherwise read as an empty body.
// Strip markup to readable text; keep link targets, they often carry the point.
function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1)")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|table)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

const text = (value: unknown) => ({
  content: [
    {
      type: "text" as const,
      text: typeof value === "string" ? value : JSON.stringify(value, null, 2),
    },
  ],
});

function buildServer(): McpServer {
  const server = new McpServer({ name: "icloud-mcp-ha", version: VERSION });

  // ----- Mail: read -----

  server.registerTool(
    "mail_folders",
    { description: "List mail folders with message and unread counts." },
    async () =>
      withImap(async (client) => {
        const boxes = await client.list();
        const folders = [];
        for (const box of boxes) {
          const status = await client.status(box.path, { messages: true, unseen: true });
          folders.push({
            path: box.path,
            specialUse: box.specialUse ?? null,
            messages: status ? (status.messages ?? 0) : 0,
            unseen: status ? (status.unseen ?? 0) : 0,
          });
        }
        return text(folders);
      }),
  );

  server.registerTool(
    "mail_search",
    {
      description:
        "Search a mail folder (default INBOX), newest first. Query matches subject, sender and body text. Returns summaries with UIDs; use mail_get for the full message.",
      inputSchema: {
        query: z.string().optional().describe("Free-text search; omit for most recent mail"),
        folder: z.string().default("INBOX"),
        unseen_only: z.boolean().default(false),
        since: z.string().optional().describe("ISO date, only mail on/after this day"),
        limit: z.number().int().min(1).max(100).default(20),
      },
    },
    async ({ query, folder, unseen_only, since, limit }) =>
      withImap(async (client) => {
        const path = await resolveFolder(client, folder);
        const lock = await client.getMailboxLock(path);
        try {
          const criteria: Record<string, unknown> = {};
          if (query) criteria.or = [{ subject: query }, { from: query }, { body: query }];
          if (unseen_only) criteria.seen = false;
          if (since) criteria.since = new Date(since);
          const uids = (await client.search(criteria as any, { uid: true })) || [];
          const selected = uids.slice(-limit).reverse();
          const results: MailSummary[] = [];
          if (selected.length) {
            for await (const msg of client.fetch(
              selected.join(","),
              { uid: true, envelope: true, flags: true, bodyStructure: true },
              { uid: true },
            )) {
              results.push(summarize(path, msg));
            }
          }
          results.sort((a, b) => b.date.localeCompare(a.date));
          return text(results);
        } finally {
          lock.release();
        }
      }),
  );

  server.registerTool(
    "mail_get",
    {
      description: "Fetch one full message by folder + UID, including body text and attachment list.",
      inputSchema: {
        uid: z.number().int(),
        folder: z.string().default("INBOX"),
        mark_seen: z.boolean().default(false),
      },
    },
    async ({ uid, folder, mark_seen }) =>
      withImap(async (client) => {
        const path = await resolveFolder(client, folder);
        const lock = await client.getMailboxLock(path);
        try {
          const msg = await client.fetchOne(
            String(uid),
            { uid: true, source: true, flags: true },
            { uid: true },
          );
          if (!msg || !msg.source) throw new Error(`Message ${uid} not found in ${path}`);
          const parsed = await simpleParser(msg.source);
          if (mark_seen) {
            await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
          }
          return text({
            uid,
            folder: path,
            from: parsed.from?.text ?? "",
            to: parsed.to && !Array.isArray(parsed.to) ? parsed.to.text : "",
            cc: parsed.cc && !Array.isArray(parsed.cc) ? parsed.cc.text : "",
            subject: parsed.subject ?? "",
            date: parsed.date?.toISOString() ?? "",
            messageId: parsed.messageId ?? "",
            text:
              parsed.text?.trim() ||
              (typeof parsed.html === "string" ? htmlToText(parsed.html) : ""),
            attachments: parsed.attachments.map((a) => ({
              filename: a.filename ?? "",
              contentType: a.contentType,
              size: a.size,
            })),
          });
        } finally {
          lock.release();
        }
      }),
  );

  // ----- Mail: write -----

  const moveSchema = {
    uids: z.array(z.number().int()).min(1),
    folder: z.string().default("INBOX").describe("Folder the UIDs belong to"),
  };

  async function moveMessages(uids: number[], from: string, destination: string) {
    return withImap(async (client) => {
      const fromPath = await resolveFolder(client, from);
      const toPath = await resolveFolder(client, destination);
      const lock = await client.getMailboxLock(fromPath);
      try {
        await client.messageMove(uids.join(","), toPath, { uid: true });
        return text(`Moved ${uids.length} message(s) from ${fromPath} to ${toPath}.`);
      } finally {
        lock.release();
      }
    });
  }

  server.registerTool(
    "mail_move",
    {
      description: "Move messages to another folder (by name, e.g. 'Archive' or a custom folder).",
      inputSchema: { ...moveSchema, destination: z.string() },
    },
    async ({ uids, folder, destination }) => moveMessages(uids, folder, destination),
  );

  server.registerTool(
    "mail_archive",
    { description: "Archive messages.", inputSchema: moveSchema },
    async ({ uids, folder }) => moveMessages(uids, folder, "\\Archive"),
  );

  server.registerTool(
    "mail_trash",
    {
      description: "Move messages to Trash. There is deliberately no permanent-delete tool.",
      inputSchema: moveSchema,
    },
    async ({ uids, folder }) => moveMessages(uids, folder, "\\Trash"),
  );

  server.registerTool(
    "mail_mark",
    {
      description: "Set or clear read/flagged state on messages.",
      inputSchema: {
        ...moveSchema,
        seen: z.boolean().optional(),
        flagged: z.boolean().optional(),
      },
    },
    async ({ uids, folder, seen, flagged }) =>
      withImap(async (client) => {
        const path = await resolveFolder(client, folder);
        const lock = await client.getMailboxLock(path);
        try {
          const range = uids.join(",");
          if (seen !== undefined) {
            if (seen) await client.messageFlagsAdd(range, ["\\Seen"], { uid: true });
            else await client.messageFlagsRemove(range, ["\\Seen"], { uid: true });
          }
          if (flagged !== undefined) {
            if (flagged) await client.messageFlagsAdd(range, ["\\Flagged"], { uid: true });
            else await client.messageFlagsRemove(range, ["\\Flagged"], { uid: true });
          }
          return text(`Updated ${uids.length} message(s) in ${path}.`);
        } finally {
          lock.release();
        }
      }),
  );

  const composeSchema = {
    to: z.array(z.string()).min(1),
    cc: z.array(z.string()).default([]),
    subject: z.string(),
    body: z.string().describe("Plain-text body"),
    in_reply_to: z.string().optional().describe("Message-ID being replied to, for threading"),
  };

  server.registerTool(
    "mail_send",
    {
      description:
        "Send an email from the iCloud account. Pass idempotency_key (any unique string) so a retried call cannot send twice.",
      inputSchema: { ...composeSchema, idempotency_key: z.string().optional() },
    },
    async ({ to, cc, subject, body, in_reply_to, idempotency_key }) =>
      text(
        await idempotent(idempotency_key, async () => {
          const info = await smtpTransport().sendMail({
            from: cfg.fromAddress,
            to,
            cc: cc.length ? cc : undefined,
            subject,
            text: body,
            inReplyTo: in_reply_to,
            references: in_reply_to,
          });
          // Keep a copy in Sent, like Mail.app does.
          await withImap(async (client) => {
            const sent = await resolveFolder(client, "\\Sent");
            const raw = [
              `From: ${cfg.fromAddress}`,
              `To: ${to.join(", ")}`,
              cc.length ? `Cc: ${cc.join(", ")}` : "",
              `Subject: ${subject}`,
              `Date: ${new Date().toUTCString()}`,
              `Message-ID: ${info.messageId}`,
              "Content-Type: text/plain; charset=utf-8",
              "",
              body,
            ]
              .filter(Boolean)
              .join("\r\n");
            await client.append(sent, raw, ["\\Seen"]);
          }).catch(() => undefined);
          return `Sent to ${to.join(", ")} (message-id ${info.messageId}).`;
        }),
      ),
  );

  server.registerTool(
    "mail_draft_create",
    {
      description: "Save a draft in the Drafts folder without sending.",
      inputSchema: composeSchema,
    },
    async ({ to, cc, subject, body, in_reply_to }) =>
      withImap(async (client) => {
        const drafts = await resolveFolder(client, "\\Drafts");
        const raw = [
          `From: ${cfg.fromAddress}`,
          `To: ${to.join(", ")}`,
          cc.length ? `Cc: ${cc.join(", ")}` : "",
          `Subject: ${subject}`,
          `Date: ${new Date().toUTCString()}`,
          in_reply_to ? `In-Reply-To: ${in_reply_to}` : "",
          "Content-Type: text/plain; charset=utf-8",
          "",
          body,
        ]
          .filter(Boolean)
          .join("\r\n");
        await client.append(drafts, raw, ["\\Draft"]);
        return text(`Draft saved in ${drafts}.`);
      }),
  );

  // ----- Calendar: read -----

  server.registerTool(
    "calendar_list",
    { description: "List calendars (name, URL, colour, read-only flag)." },
    async () => {
      const calendars = await getCalendars();
      return text(
        calendars.map((c) => ({
          name: c.displayName,
          url: c.url,
          color: (c as any).calendarColor ?? null,
          readOnly: (c as any).readOnly ?? false,
        })),
      );
    },
  );

  server.registerTool(
    "calendar_events",
    {
      description:
        "List events overlapping a time window across all calendars (or one named calendar). Recurring events are expanded into occurrences. Times are ISO 8601.",
      inputSchema: {
        start: z.string().describe("ISO 8601 window start"),
        end: z.string().describe("ISO 8601 window end"),
        calendar: z.string().optional().describe("Calendar name; omit for all"),
      },
    },
    async ({ start, end, calendar }) => {
      const windowStart = new Date(start);
      const windowEnd = new Date(end);
      const client = await davClient();
      const calendars = calendar ? [await findCalendar(calendar)] : await getCalendars();
      const events: CalEvent[] = [];
      for (const cal of calendars) {
        // Widen the CalDAV query so recurring series that started earlier are
        // returned; occurrences are filtered precisely below.
        const queryStart = new Date(windowStart.getTime() - 366 * 24 * 3600 * 1000);
        const objects = await client.fetchCalendarObjects({
          calendar: cal,
          timeRange: {
            start: queryStart.toISOString(),
            end: windowEnd.toISOString(),
          },
        });
        for (const obj of objects) {
          if (!obj.data) continue;
          const props = parseIcs(obj.data);
          const get = (name: string) => props.get(name)?.[0]?.value;
          const dtstart = get("DTSTART");
          if (!dtstart) continue;
          const { date: evStart, allDay } = parseIcsDate(dtstart, props.get("DTSTART")?.[0]?.params);
          const dtend = get("DTEND");
          const evEnd = dtend
            ? parseIcsDate(dtend, props.get("DTEND")?.[0]?.params).date
            : new Date(evStart.getTime() + (allDay ? 24 * 3600 * 1000 : 3600 * 1000));
          const rrule = get("RRULE");
          const exceptions = exceptionBlocks(obj.data);
          const suppressed = new Set([...exdateInstants(obj.data), ...exceptions.keys()]);
          const base = {
            uid: get("UID") ?? "",
            calendar: String(cal.displayName ?? ""),
            title: unescapeIcsText(get("SUMMARY") ?? ""),
            allDay,
            location: get("LOCATION") ? unescapeIcsText(get("LOCATION")!) : undefined,
            notes: get("DESCRIPTION") ? unescapeIcsText(get("DESCRIPTION")!) : undefined,
            attendees: (props.get("ATTENDEE") ?? []).map((a) =>
              a.value.replace(/^mailto:/i, ""),
            ),
            recurring: Boolean(rrule),
            url: obj.url,
          };
          for (const occ of expandOccurrences(evStart, evEnd, rrule, windowStart, windowEnd, suppressed)) {
            events.push({ ...base, start: occ.start.toISOString(), end: occ.end.toISOString() });
          }
          // Moved/edited occurrences live in exception VEVENT blocks with a
          // RECURRENCE-ID naming the original occurrence they replace.
          for (const [ridMs, block] of exceptions) {
            const blk = block!;
      const ep = blockProps(blk);
            const eget = (name: string) => ep.get(name)?.[0]?.value;
            if ((eget("STATUS") ?? "").toUpperCase() === "CANCELLED") continue;
            const eStartRaw = eget("DTSTART");
            if (!eStartRaw) continue;
            const eStart = parseIcsDate(eStartRaw, ep.get("DTSTART")?.[0]?.params).date;
            const eEnd = eget("DTEND")
              ? parseIcsDate(eget("DTEND")!, ep.get("DTEND")?.[0]?.params).date
              : new Date(eStart.getTime() + (evEnd.getTime() - evStart.getTime()));
            if (eStart >= windowEnd || eEnd <= windowStart) continue;
            events.push({
              ...base,
              title: eget("SUMMARY") ? unescapeIcsText(eget("SUMMARY")!) : base.title,
              start: eStart.toISOString(),
              end: eEnd.toISOString(),
              location: eget("LOCATION") ? unescapeIcsText(eget("LOCATION")!) : base.location,
              notes: eget("DESCRIPTION") ? unescapeIcsText(eget("DESCRIPTION")!) : base.notes,
              recurring: true,
              exception: true,
              recurrence_id: new Date(ridMs).toISOString(),
            });
          }
        }
      }
      events.sort((a, b) => a.start.localeCompare(b.start));
      return text(events);
    },
  );

  // ----- Calendar: write -----

  function buildIcs(fields: {
    uid: string;
    title: string;
    start: Date;
    end: Date;
    allDay: boolean;
    location?: string;
    notes?: string;
    attendees: string[];
    rrule?: string;
    extraLines?: string[];
    extraBlocks?: string[];
  }): string {
    const lines = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//icloud-mcp-ha//EN",
      ...vtimezoneLines(TIMEZONE),
      "BEGIN:VEVENT",
      `UID:${fields.uid}`,
      `DTSTAMP:${formatIcsUtc(new Date())}`,
    ];
    if (fields.allDay) {
      const day = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "");
      lines.push(`DTSTART;VALUE=DATE:${day(fields.start)}`);
      lines.push(`DTEND;VALUE=DATE:${day(fields.end)}`);
    } else {
      lines.push(`DTSTART;TZID=${TIMEZONE}:${formatIcsLocal(fields.start, TIMEZONE)}`);
      lines.push(`DTEND;TZID=${TIMEZONE}:${formatIcsLocal(fields.end, TIMEZONE)}`);
    }
    lines.push(`SUMMARY:${escapeIcsText(fields.title)}`);
    if (fields.location) lines.push(`LOCATION:${escapeIcsText(fields.location)}`);
    if (fields.notes) lines.push(`DESCRIPTION:${escapeIcsText(fields.notes)}`);
    if (fields.rrule) lines.push(`RRULE:${fields.rrule}`);
    if (fields.attendees.length) {
      lines.push(`ORGANIZER:mailto:${cfg.fromAddress}`);
      for (const a of fields.attendees) {
        lines.push(`ATTENDEE;ROLE=REQ-PARTICIPANT;RSVP=TRUE:mailto:${a}`);
      }
    }
    if (fields.extraLines?.length) lines.push(...fields.extraLines);
    lines.push("END:VEVENT");
    if (fields.extraBlocks?.length) lines.push(...fields.extraBlocks);
    lines.push("END:VCALENDAR");
    return lines.join("\r\n") + "\r\n";
  }

  server.registerTool(
    "event_create",
    {
      description:
        "Create a calendar event. Times ISO 8601 with offset (e.g. 2026-12-24T18:00:00+01:00). For all_day, start/end are dates and end is exclusive. Attendees receive an iCloud invitation. Pass idempotency_key so a retry cannot create duplicates.",
      inputSchema: {
        calendar: z.string().describe("Calendar name"),
        title: z.string(),
        start: z.string(),
        end: z.string(),
        all_day: z.boolean().default(false),
        location: z.string().optional(),
        notes: z.string().optional(),
        attendees: z.array(z.string()).default([]),
        rrule: z.string().optional().describe("e.g. FREQ=WEEKLY;BYDAY=MO"),
        idempotency_key: z.string().optional(),
      },
    },
    async (args) =>
      text(
        await idempotent(args.idempotency_key, async () => {
          const cal = await findCalendar(args.calendar);
          const uid = `${randomUUID()}@icloud-mcp-ha`;
          const client = await davClient();
          await client.createCalendarObject({
            calendar: cal,
            filename: `${uid}.ics`,
            iCalString: buildIcs({
              uid,
              title: args.title,
              start: new Date(args.start),
              end: new Date(args.end),
              allDay: args.all_day,
              location: args.location,
              notes: args.notes,
              attendees: args.attendees,
              rrule: args.rrule,
            }),
          });
          return JSON.stringify({ created: true, uid, calendar: cal.displayName });
        }),
      ),
  );

  server.registerTool(
    "event_update",
    {
      description:
        "Update an event by UID (from calendar_events). Only provided fields change; the whole series changes for recurring events. EXDATE, alarms and other unparsed properties are preserved.",
      inputSchema: {
        uid: z.string(),
        calendar: z.string(),
        title: z.string().optional(),
        start: z.string().optional(),
        end: z.string().optional(),
        location: z.string().optional(),
        notes: z.string().optional(),
      },
    },
    async ({ uid, calendar, title, start, end, location, notes }) => {
      const cal = await findCalendar(calendar);
      const client = await davClient();
      const objects = await client.fetchCalendarObjects({ calendar: cal });
      const obj = objects.find((o) => o.data?.includes(`UID:${uid}`));
      if (!obj?.data) throw new Error(`Event ${uid} not found in ${calendar}`);
      const props = parseIcs(obj.data);
      const get = (name: string) => props.get(name)?.[0]?.value;
      const { date: oldStart, allDay } = parseIcsDate(get("DTSTART")!, props.get("DTSTART")?.[0]?.params);
      const oldEnd = get("DTEND")
        ? parseIcsDate(get("DTEND")!, props.get("DTEND")?.[0]?.params).date
        : new Date(oldStart.getTime() + 3600 * 1000);
      await client.updateCalendarObject({
        calendarObject: {
          url: obj.url,
          etag: obj.etag,
          data: buildIcs({
            uid,
            title: title ?? unescapeIcsText(get("SUMMARY") ?? ""),
            start: start ? new Date(start) : oldStart,
            end: end ? new Date(end) : oldEnd,
            allDay,
            location: location ?? (get("LOCATION") ? unescapeIcsText(get("LOCATION")!) : undefined),
            notes: notes ?? (get("DESCRIPTION") ? unescapeIcsText(get("DESCRIPTION")!) : undefined),
            // ORGANIZER/ATTENDEE ride along verbatim in extraLines.
            attendees: [],
            rrule: get("RRULE"),
            extraLines: preservedLines(obj.data),
            extraBlocks: extraVeventBlocks(obj.data),
          }),
        },
      });
      return text(`Updated event ${uid}.`);
    },
  );

  server.registerTool(
    "event_delete",
    {
      description: "Delete an event by UID (whole series for recurring events).",
      inputSchema: { uid: z.string(), calendar: z.string() },
    },
    async ({ uid, calendar }) => {
      const cal = await findCalendar(calendar);
      const client = await davClient();
      const objects = await client.fetchCalendarObjects({ calendar: cal });
      const obj = objects.find((o) => o.data?.includes(`UID:${uid}`));
      if (!obj) throw new Error(`Event ${uid} not found in ${calendar}`);
      await client.deleteCalendarObject({ calendarObject: { url: obj.url, etag: obj.etag } });
      return text(`Deleted event ${uid}.`);
    },
  );

  server.registerTool(
    "event_delete_occurrence",
    {
      description:
        "Delete a single occurrence of a recurring event by UID, leaving the rest of the series intact (adds an EXDATE). occurrence_start is the occurrence's start as ISO 8601, as returned by calendar_events. Use event_delete to remove the whole series.",
      inputSchema: {
        uid: z.string(),
        calendar: z.string(),
        occurrence_start: z.string().describe("ISO 8601 start of the occurrence to delete"),
      },
    },
    async ({ uid, calendar, occurrence_start }) => {
      const cal = await findCalendar(calendar);
      const client = await davClient();
      const objects = await client.fetchCalendarObjects({ calendar: cal });
      const obj = objects.find((o) => o.data?.includes(`UID:${uid}`));
      if (!obj?.data) throw new Error(`Event ${uid} not found in ${calendar}`);
      const props = parseIcs(obj.data);
      const get = (name: string) => props.get(name)?.[0]?.value;
      const rrule = get("RRULE");
      if (!rrule) {
        throw new Error(`Event ${uid} is not recurring; use event_delete instead.`);
      }
      const dtstartParams = props.get("DTSTART")?.[0]?.params ?? "";
      const { date: evStart, allDay } = parseIcsDate(get("DTSTART")!, dtstartParams);
      const evEnd = get("DTEND")
        ? parseIcsDate(get("DTEND")!, props.get("DTEND")?.[0]?.params).date
        : new Date(evStart.getTime() + 3600 * 1000);
      const occurrence = new Date(occurrence_start);
      if (Number.isNaN(occurrence.getTime())) {
        throw new Error(`Invalid occurrence_start: ${occurrence_start}`);
      }
      // All-day occurrences are identified by calendar date.
      const target = allDay
        ? Date.UTC(occurrence.getUTCFullYear(), occurrence.getUTCMonth(), occurrence.getUTCDate())
        : occurrence.getTime();
      if (exdateInstants(obj.data).has(target)) {
        return text(`Occurrence ${occurrence_start} of ${uid} was already deleted.`);
      }
      // A moved/edited occurrence lives in an exception block: deleting it
      // removes that block and EXDATEs the original occurrence it replaced.
      const exceptions = exceptionBlocks(obj.data);
      for (const [ridMs, block] of exceptions) {
        const blk = block!;
      const ep = blockProps(blk);
        const eStartRaw = ep.get("DTSTART")?.[0];
        if (!eStartRaw) continue;
        const eStart = parseIcsDate(eStartRaw.value, eStartRaw.params).date.getTime();
        if (eStart !== target && ridMs !== target) continue;
        const tzid0 = dtstartParams.match(/TZID=([^;:]+)/i)?.[1]?.replace(/^"|"$/g, "");
        const exLine = allDay
          ? `EXDATE;VALUE=DATE:${new Date(ridMs).toISOString().slice(0, 10).replace(/-/g, "")}`
          : tzid0
            ? `EXDATE;TZID=${tzid0}:${formatIcsLocal(new Date(ridMs), tzid0)}`
            : `EXDATE:${formatIcsUtc(new Date(ridMs))}`;
        const kept = veventBlocks(obj.data).filter((b) => b !== block);
        const head = icsLines(obj.data).slice(0, icsLines(obj.data).indexOf("BEGIN:VEVENT"));
        const master = [...kept[0]];
        if (!exdateInstants(obj.data).has(ridMs)) master.push(exLine);
        const seqI = master.findIndex((l) => propName(l) === "SEQUENCE");
        if (seqI >= 0) master[seqI] = `SEQUENCE:${(Number(master[seqI].slice(master[seqI].indexOf(":") + 1)) || 0) + 1}`;
        const stampI = master.findIndex((l) => propName(l) === "DTSTAMP");
        if (stampI >= 0) master[stampI] = `DTSTAMP:${formatIcsUtc(new Date())}`;
        const rebuilt = [
          ...head,
          "BEGIN:VEVENT", ...master, "END:VEVENT",
          ...kept.slice(1).flatMap((b) => ["BEGIN:VEVENT", ...b, "END:VEVENT"]),
          "END:VCALENDAR",
        ];
        await client.updateCalendarObject({
          calendarObject: { url: obj.url, etag: obj.etag, data: rebuilt.join("\r\n") + "\r\n" },
        });
        return text(`Deleted occurrence ${occurrence_start} of ${uid}; series otherwise unchanged.`);
      }
      const dayMs = 24 * 3600 * 1000;
      const matches = expandOccurrences(
        evStart, evEnd, rrule,
        new Date(target - dayMs), new Date(target + dayMs),
        exdateInstants(obj.data),
      ).some((o) => o.start.getTime() === target);
      if (!matches) {
        throw new Error(
          `${occurrence_start} is not an occurrence of ${uid}; check calendar_events for exact occurrence starts.`,
        );
      }
      // EXDATE in the same form as DTSTART so clients match it exactly.
      const tzid = dtstartParams.match(/TZID=([^;:]+)/i)?.[1]?.replace(/^"|"$/g, "");
      const exdateLine = allDay
        ? `EXDATE;VALUE=DATE:${new Date(target).toISOString().slice(0, 10).replace(/-/g, "")}`
        : tzid
          ? `EXDATE;TZID=${tzid}:${formatIcsLocal(new Date(target), tzid)}`
          : `EXDATE:${formatIcsUtc(new Date(target))}`;
      const lines = icsLines(obj.data);
      const endIdx = lines.indexOf("END:VEVENT");
      lines.splice(endIdx, 0, exdateLine);
      const seqIdx = lines.findIndex(
        (l, i) => i < endIdx && propName(l) === "SEQUENCE",
      );
      if (seqIdx >= 0) {
        const n = Number(lines[seqIdx].slice(lines[seqIdx].indexOf(":") + 1)) || 0;
        lines[seqIdx] = `SEQUENCE:${n + 1}`;
      }
      const stampIdx = lines.findIndex(
        (l, i) => i < endIdx && propName(l) === "DTSTAMP",
      );
      if (stampIdx >= 0) lines[stampIdx] = `DTSTAMP:${formatIcsUtc(new Date())}`;
      await client.updateCalendarObject({
        calendarObject: { url: obj.url, etag: obj.etag, data: lines.join("\r\n") + "\r\n" },
      });
      return text(`Deleted occurrence ${occurrence_start} of ${uid}; series otherwise unchanged.`);
    },
  );

  server.registerTool(
    "event_update_occurrence",
    {
      description:
        "Update a single occurrence of a recurring event by UID, leaving the rest of the series intact. occurrence_start is the occurrence's current start as ISO 8601, as returned by calendar_events (for a moved occurrence, its moved start). Only provided fields change. Creates or edits a recurrence-exception block.",
      inputSchema: {
        uid: z.string(),
        calendar: z.string(),
        occurrence_start: z.string().describe("ISO 8601 start of the occurrence to update"),
        title: z.string().optional(),
        start: z.string().optional(),
        end: z.string().optional(),
        location: z.string().optional(),
        notes: z.string().optional(),
      },
    },
    async ({ uid, calendar, occurrence_start, title, start, end, location, notes }) => {
      const cal = await findCalendar(calendar);
      const client = await davClient();
      const objects = await client.fetchCalendarObjects({ calendar: cal });
      const obj = objects.find((o) => o.data?.includes(`UID:${uid}`));
      if (!obj?.data) throw new Error(`Event ${uid} not found in ${calendar}`);
      const props = parseIcs(obj.data);
      const get = (name: string) => props.get(name)?.[0]?.value;
      const rrule = get("RRULE");
      if (!rrule) throw new Error(`Event ${uid} is not recurring; use event_update instead.`);
      const dtstartParams = props.get("DTSTART")?.[0]?.params ?? "";
      const { date: evStart, allDay } = parseIcsDate(get("DTSTART")!, dtstartParams);
      const evEnd = get("DTEND")
        ? parseIcsDate(get("DTEND")!, props.get("DTEND")?.[0]?.params).date
        : new Date(evStart.getTime() + 3600 * 1000);
      const occurrence = new Date(occurrence_start);
      if (Number.isNaN(occurrence.getTime())) throw new Error(`Invalid occurrence_start: ${occurrence_start}`);
      const target = occurrence.getTime();
      const exceptions = exceptionBlocks(obj.data);
      let ridMs: number | null = null;
      let block: string[] | null = null;
      for (const [rid, b] of exceptions) {
        const eStartRaw = blockProps(b).get("DTSTART")?.[0];
        if (eStartRaw && parseIcsDate(eStartRaw.value, eStartRaw.params).date.getTime() === target) {
          ridMs = rid; block = b; break;
        }
      }
      if (ridMs === null) {
        const dayMs = 24 * 3600 * 1000;
        const suppressed = new Set([...exdateInstants(obj.data), ...exceptions.keys()]);
        const matches = expandOccurrences(evStart, evEnd, rrule, new Date(target - dayMs), new Date(target + dayMs), suppressed)
          .some((o) => o.start.getTime() === target);
        if (!matches) throw new Error(`${occurrence_start} is not an occurrence of ${uid}; check calendar_events for exact occurrence starts.`);
        ridMs = target;
        // Clone the master block minus series-only properties.
        block = firstVeventLines(obj.data).filter((l) => !["RRULE", "EXDATE", "RECURRENCE-ID"].includes(propName(l)));
      }
      const tzid = dtstartParams.match(/TZID=([^;:]+)/i)?.[1]?.replace(/^"|"$/g, "");
      const dateLine = (name: string, d: Date) => allDay
        ? `${name};VALUE=DATE:${d.toISOString().slice(0, 10).replace(/-/g, "")}`
        : tzid
          ? `${name};TZID=${tzid}:${formatIcsLocal(d, tzid)}`
          : `${name}:${formatIcsUtc(d)}`;
      const setLine = (lines: string[], name: string, line: string | null) => {
        const i = lines.findIndex((l) => propName(l) === name);
        if (line === null) { if (i >= 0) lines.splice(i, 1); }
        else if (i >= 0) lines[i] = line;
        else lines.push(line);
      };
      const blk = block!;
      const ep = blockProps(blk);
      const oldStart = ep.get("DTSTART")?.[0]
        ? parseIcsDate(ep.get("DTSTART")![0].value, ep.get("DTSTART")![0].params).date
        : occurrence;
      const oldEnd = ep.get("DTEND")?.[0]
        ? parseIcsDate(ep.get("DTEND")![0].value, ep.get("DTEND")![0].params).date
        : new Date(oldStart.getTime() + (evEnd.getTime() - evStart.getTime()));
      setLine(blk, "RECURRENCE-ID", dateLine("RECURRENCE-ID", new Date(ridMs)));
      setLine(blk, "DTSTART", dateLine("DTSTART", start ? new Date(start) : oldStart));
      setLine(blk, "DTEND", dateLine("DTEND", end ? new Date(end) : oldEnd));
      if (title !== undefined) setLine(blk, "SUMMARY", `SUMMARY:${escapeIcsText(title)}`);
      if (location !== undefined) setLine(blk, "LOCATION", location ? `LOCATION:${escapeIcsText(location)}` : null);
      if (notes !== undefined) setLine(blk, "DESCRIPTION", notes ? `DESCRIPTION:${escapeIcsText(notes)}` : null);
      setLine(blk, "DTSTAMP", `DTSTAMP:${formatIcsUtc(new Date())}`);
      const seqI = blk.findIndex((l) => propName(l) === "SEQUENCE");
      if (seqI >= 0) blk[seqI] = `SEQUENCE:${(Number(blk[seqI].slice(blk[seqI].indexOf(":") + 1)) || 0) + 1}`;
      else blk.push("SEQUENCE:1");
      const blocks = veventBlocks(obj.data);
      const others = blocks.slice(1).filter((b) => {
        const rid = blockProps(b).get("RECURRENCE-ID")?.[0];
        return !rid || parseIcsDate(rid.value, rid.params).date.getTime() !== ridMs;
      });
      const head = icsLines(obj.data).slice(0, icsLines(obj.data).indexOf("BEGIN:VEVENT"));
      const rebuilt = [
        ...head,
        "BEGIN:VEVENT", ...blocks[0], "END:VEVENT",
        ...others.flatMap((b) => ["BEGIN:VEVENT", ...b, "END:VEVENT"]),
        "BEGIN:VEVENT", ...blk, "END:VEVENT",
        "END:VCALENDAR",
      ];
      await client.updateCalendarObject({
        calendarObject: { url: obj.url, etag: obj.etag, data: rebuilt.join("\r\n") + "\r\n" },
      });
      return text(`Updated occurrence ${occurrence_start} of ${uid}; series otherwise unchanged.`);
    },
  );

  return server;
}

// ---------------------------------------------------------------------------
// HTTP layer: bearer auth + stateless streamable HTTP
// ---------------------------------------------------------------------------

function bearerOk(header: string | undefined): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const presented = createHash("sha256").update(header.slice(7)).digest();
  const expected = createHash("sha256").update(cfg.bearerKey).digest();
  return timingSafeEqual(presented, expected);
}

const app = express();
app.use(express.json({ limit: "4mb" }));

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "icloud-mcp-ha" });
});

/** One log line per MCP call, visible in the HA app Log tab. Tool name and
 *  outcome only — never arguments, mail content or credentials. */
function logCall(req: express.Request, status: number, started: number): void {
  const body = (req.body ?? {}) as { method?: string; params?: { name?: string } };
  const what = body.method === "tools/call" && body.params?.name
    ? `tools/call ${body.params.name}`
    : body.method ?? "unknown";
  const at = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIMEZONE, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).format(new Date());
  console.log(`[${at}] ${what} -> ${status} (${Date.now() - started}ms) from ${req.ip}`);
}

app.post("/mcp", async (req, res) => {
  const started = Date.now();
  res.on("finish", () => logCall(req, res.statusCode, started));
  if (!bearerOk(req.header("authorization"))) {
    res.status(401).json({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Unauthorized" },
      id: null,
    });
    return;
  }
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on("close", () => {
    transport.close().catch(() => undefined);
    server.close().catch(() => undefined);
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP request failed:", err instanceof Error ? err.message : err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

// Stateless server: no server-initiated streams, no sessions to delete.
const methodNotAllowed = (_req: express.Request, res: express.Response) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed" },
    id: null,
  });
};
app.get("/mcp", methodNotAllowed);
app.delete("/mcp", methodNotAllowed);

app.listen(cfg.port, "0.0.0.0", () => {
  const local = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIMEZONE, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).format(STARTED_AT);
  console.log(`icloud-mcp-ha v${VERSION} started ${local} (${TIMEZONE}) / ${STARTED_AT.toISOString()}`);
  console.log(`  node ${process.version}, pid ${process.pid}, uptime ${process.uptime().toFixed(1)}s`);
  console.log(`  listening on :${cfg.port} (POST /mcp, bearer auth), 16 tools`);
  console.log(`  apple_id ${cfg.appleId}, from ${cfg.fromAddress || cfg.appleId}, timezone ${TIMEZONE}`);
});
