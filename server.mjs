import express from "express";
import { ImapFlow } from "imapflow";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { z } from "zod";
import { expandIcsInstances } from "./calendar-recurrence.mjs";

const PORT = Number(process.env.PORT || 10000);
const YANDEX_EMAIL = process.env.YANDEX_EMAIL;
const YANDEX_OAUTH_TOKEN = process.env.YANDEX_OAUTH_TOKEN;
const MCP_PATH_SECRET = process.env.MCP_PATH_SECRET;

if (!YANDEX_EMAIL || !YANDEX_OAUTH_TOKEN || !MCP_PATH_SECRET) {
  console.error("Missing YANDEX_EMAIL, YANDEX_OAUTH_TOKEN or MCP_PATH_SECRET");
  process.exit(1);
}

const CALDAV_BASE = "https://caldav.yandex.ru/calendars";
const TELEMOST_BASE = "https://cloud-api.yandex.net/v1/telemost-api";

function authHeaders(extra = {}) {
  return { Authorization: `OAuth ${YANDEX_OAUTH_TOKEN}`, ...extra };
}

function escapeIcsText(value = "") {
  return String(value)
    .replace(/\\/g, "\\\\")
    .replace(/\r?\n/g, "\\n")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;");
}

function toIcsUtc(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid datetime: ${iso}`);
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function decodeXml(value = "") {
  return String(value)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

async function readBodySafe(response) {
  const text = await response.text();
  if (!text) return "";
  try { return JSON.parse(text); } catch { return text; }
}

const upstreamStats = { requests: 0, failures: 0, retries: 0, last_error: null };
let activeUpstream = 0;
const waiters = [];
async function acquireUpstream() {
  if (activeUpstream < 4) { activeUpstream++; return; }
  if (waiters.length >= 32) throw new Error("Upstream queue full");
  await new Promise((resolve, reject) => {
    const entry = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      const i = waiters.indexOf(entry);
      if (i >= 0) waiters.splice(i, 1);
      reject(new Error("Upstream queue timeout"));
    }, 10000);
    waiters.push(entry);
  });
}
function releaseUpstream() {
  const next = waiters.shift();
  if (next) next(); else activeUpstream--;
}
async function yandexFetch(url, options = {}) {
  const method = (options.method || "GET").toUpperCase();
  const safe = ["GET","HEAD","REPORT","PROPFIND"].includes(method);
  await acquireUpstream();
  try {
    for (let attempt = 0; ; attempt++) {
      let response;
      try {
        upstreamStats.requests++;
        response = await fetch(url, { ...options, signal: AbortSignal.timeout(12000) });
        const body = await readBodySafe(response);
        if (!response.ok) {
          const err = new Error("Yandex API HTTP " + response.status);
          err.status = response.status;
          throw err;
        }
        return { response, body };
      } catch (error) {
        upstreamStats.failures++;
        upstreamStats.last_error = { service: new URL(url).hostname, code: error.status || error.cause?.code || error.name, at: new Date().toISOString() };
        console.warn("[UPSTREAM]", JSON.stringify(upstreamStats.last_error));
        const retryAfter = response?.headers.get("retry-after");
        const delay = retryAfter ? (/^\d+$/.test(retryAfter) ? Number(retryAfter)*1000 : Math.max(0,Date.parse(retryAfter)-Date.now())) : 700;
        if (!safe || attempt >= 1 || (error.status && ![429,502,503,504].includes(error.status)) || !Number.isFinite(delay) || delay > 3000) throw error;
        upstreamStats.retries++;
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  } finally { releaseUpstream(); }
}

function calendarCollectionUrl() {
  return `${CALDAV_BASE}/${encodeURIComponent(YANDEX_EMAIL)}/events-default/`;
}

function eventUrl(uid) {
  return `${calendarCollectionUrl()}${encodeURIComponent(uid)}.ics`;
}


function extractDavEventHrefs(xml, baseUrl) {
  const blocks = String(xml).match(/<(?:[A-Za-z0-9_-]+:)?response\b[\s\S]*?<\/(?:[A-Za-z0-9_-]+:)?response>/gi) || [];
  const hrefs = [];
  for (const block of blocks) {
    const hrefMatch = block.match(/<(?:[A-Za-z0-9_-]+:)?href[^>]*>([^<]+)<\/(?:[A-Za-z0-9_-]+:)?href>/i);
    if (!hrefMatch) continue;
    const href = decodeXml(hrefMatch[1].trim());
    let url;
    try { url = new URL(href, baseUrl).toString(); } catch { continue; }
    const isCollection = /<(?:[A-Za-z0-9_-]+:)?collection\b/i.test(block);
    const isIcs = /\.ics(?:$|[?#])/i.test(url) || /text\/calendar/i.test(block);
    if (!isCollection && isIcs) hrefs.push(url);
  }
  return [...new Set(hrefs)];
}

function dedupeAndSortEvents(events) {
  const map = new Map();
  for (const event of events) {
    if (!event?.uid || !event?.start_iso) continue;
    const key = event.uid + "|" + (event.recurrence_id || event.start_iso);
    map.set(key, event);
  }
  return [...map.values()].sort(
    (x, y) => new Date(x.start_iso) - new Date(y.start_iso) ||
      String(x.title || "").localeCompare(String(y.title || ""))
  );
}

async function listCalendarEventsViaPropfind(startIso, endIso) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop><d:getcontenttype/><d:resourcetype/></d:prop>
</d:propfind>`;

  const { body } = await yandexFetch(calendarCollectionUrl(), {
    method: "PROPFIND",
    headers: authHeaders({
      "Content-Type": "application/xml; charset=utf-8",
      Depth: "1",
    }),
    body: xml,
  });

  const hrefs = extractDavEventHrefs(String(body), calendarCollectionUrl());
  console.log("[CALENDAR] PROPFIND fallback found " + hrefs.length + " event resources");

  const events = [];
  const batchSize = 4;
  for (let i = 0; i < hrefs.length; i += batchSize) {
    const batch = hrefs.slice(i, i + batchSize);
    const results = await Promise.all(batch.map(async (url) => {
      try {
        const { body: ics } = await yandexFetch(url, { method: "GET", headers: authHeaders() });
        return expandIcsInstances(String(ics), startIso, endIso, "Europe/Moscow");
      } catch (error) {
        console.warn("[CALENDAR] GET fallback skipped one resource: " + error.message);
        return [];
      }
    }));
    events.push(...results.flat());
  }

  return dedupeAndSortEvents(events);
}

async function listCalendarEvents(startIso, endIso) {
  const start = toIcsUtc(startIso);
  const end = toIcsUtc(endIso);
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><c:calendar-data/></d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">
        <c:time-range start="${start}" end="${end}"/>
      </c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;

  try {
    const { body } = await yandexFetch(calendarCollectionUrl(), {
      method: "REPORT",
      headers: authHeaders({
        "Content-Type": "application/xml; charset=utf-8",
        Depth: "1",
      }),
      body: xml,
    });

    const responseText = String(body);
    const chunks = [];
    const re = /<(?:[A-Za-z0-9_-]+:)?calendar-data[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?calendar-data>/gi;
    let match;
    while ((match = re.exec(responseText))) chunks.push(decodeXml(match[1]));

    const events = chunks.flatMap((ics) => {
      try {
        return expandIcsInstances(ics, startIso, endIso, "Europe/Moscow");
      } catch (error) {
        console.warn("[CALENDAR] REPORT resource skipped: " + error.message);
        return [];
      }
    });

    const result = dedupeAndSortEvents(events);
    console.log("[CALENDAR] REPORT expanded " + result.length + " actual instances in requested range");
    return result;
  } catch (error) {
    console.warn("[CALENDAR] REPORT failed (" + error.message + "); using PROPFIND+GET fallback");
    return listCalendarEventsViaPropfind(startIso, endIso);
  }
}

function buildEventIcs({ uid, title, start_iso, end_iso, description, attendees, create_telemost }) {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//ChatGPT Yandex Calendar MCP//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:REQUEST",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${toIcsUtc(new Date().toISOString())}`,
    `DTSTART:${toIcsUtc(start_iso)}`,
    `DTEND:${toIcsUtc(end_iso)}`,
    `SUMMARY:${escapeIcsText(title)}`,
    `DESCRIPTION:${escapeIcsText(description || "")}`,
    `ORGANIZER:mailto:${YANDEX_EMAIL}`,
  ];

  if (create_telemost) lines.push("X-TELEMOST-REQUIRED:TRUE");
  for (const email of attendees || []) lines.push(`ATTENDEE;RSVP=TRUE:mailto:${email}`);
  lines.push("END:VEVENT", "END:VCALENDAR", "");
  return lines.join("\r\n");
}

function parseTelemostFromIcs(ics) {
  const match = String(ics).match(/^X-TELEMOST-CONFERENCE:(.+)$/mi);
  if (!match) return null;
  const join_url = match[1].trim();
  const idMatch = join_url.match(/\/j\/([^/?#]+)/);
  return { join_url, id: idMatch?.[1] || null };
}

async function createCalendarEvent(args) {
  const uid = randomUUID();
  const ics = buildEventIcs({ ...args, uid });
  await yandexFetch(eventUrl(uid), {
    method: "PUT",
    headers: authHeaders({ "Content-Type": "text/ics; charset=utf-8" }),
    body: ics,
  });
  const { body } = await yandexFetch(eventUrl(uid), { method: "GET", headers: authHeaders() });
  return { uid, telemost: parseTelemostFromIcs(body), ics: body };
}

async function updateTelemost(conferenceId, payload) {
  const { body } = await yandexFetch(`${TELEMOST_BASE}/conferences/${encodeURIComponent(conferenceId)}`, {
    method: "PATCH",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
  return body;
}

async function replaceCohosts(conferenceId, emails) {
  const { body } = await yandexFetch(`${TELEMOST_BASE}/conferences/${encodeURIComponent(conferenceId)}/cohosts`, {
    method: "PUT",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ cohosts: emails.map(email => ({ email })) }),
  });
  return body;
}

function jsonText(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function buildMcpServer() {
  const server = new McpServer({ name: "yandex-calendar-mcp", version: "1.2.0" });
  server.tool("connection_status", "Check MCP, CalDAV and IMAP independently; return latency, process resources and recent upstream errors. Read only.", {}, async () => {
    const probe = async fn => {
      const started = Date.now();
      try { await fn(); return { ok: true, latency_ms: Date.now()-started }; }
      catch (e) { return { ok: false, latency_ms: Date.now()-started, code: e.status || e.code || e.name }; }
    };
    const [calendar, mail] = await Promise.all([
      probe(async () => {
        await yandexFetch(calendarCollectionUrl(), { method: "PROPFIND", headers: authHeaders({ Depth: "0", "Content-Type": "application/xml" }), body: '<propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>' });
      }),
      probe(async () => {
        const client = new ImapFlow({host:"imap.yandex.ru",port:993,secure:true,auth:{user:YANDEX_EMAIL,pass:process.env.YANDEX_MAIL_APP_PASSWORD},logger:false,connectionTimeout:8000,greetingTimeout:8000,socketTimeout:8000});
        client.on("error", () => {});
        const timer = setTimeout(() => client.close(), 10000);
        try { await client.connect(); await client.noop(); }
        finally { clearTimeout(timer); client.close(); }
      })
    ]);
    const mem = process.memoryUsage();
    return jsonText({mcp:{ok:true,transport:"stateless-json",uptime_seconds:Math.round(process.uptime()),active_requests:activeRequests,rss_mb:Math.round(mem.rss/1048576),heap_mb:Math.round(mem.heapUsed/1048576),cpu_usage_us:process.cpuUsage()},calendar,mail,upstream:{...upstreamStats,active:activeUpstream,queued:waiters.length}});
  });

  server.tool(
    "list_yandex_events",
    "List Yandex Calendar events that overlap a time range. Use this before scheduling when you need to inspect the user's calendar or detect conflicts.",
    {
      start_iso: z.string().describe("Range start as ISO-8601 datetime with timezone"),
      end_iso: z.string().describe("Range end as ISO-8601 datetime with timezone"),
      query: z.string().optional().describe("Optional case-insensitive text filter for title or description"),
    },
    async ({ start_iso, end_iso, query }) => {
      try {
        let events = await listCalendarEvents(start_iso, end_iso);
        if (query) {
          const q = query.toLowerCase();
          events = events.filter((e) => `${e.title}\n${e.description}`.toLowerCase().includes(q));
        }
        return jsonText({ ok: true, count: events.length, events });
      } catch (error) {
        return jsonText({ ok: false, error: error.message });
      }
    }
  );

  server.tool(
    "find_yandex_free_slots",
    "Find free time slots in Yandex Calendar inside a requested window. Use this when the user asks when they are free.",
    {
      window_start_iso: z.string().describe("Search window start as ISO-8601 datetime with timezone"),
      window_end_iso: z.string().describe("Search window end as ISO-8601 datetime with timezone"),
      duration_minutes: z.number().int().min(5).max(720).default(60),
      step_minutes: z.number().int().min(5).max(120).default(30),
      max_results: z.number().int().min(1).max(20).default(10),
    },
    async ({ window_start_iso, window_end_iso, duration_minutes, step_minutes, max_results }) => {
      try {
        const windowStart = new Date(window_start_iso);
        const windowEnd = new Date(window_end_iso);
        if (Number.isNaN(windowStart.getTime()) || Number.isNaN(windowEnd.getTime()) || windowEnd <= windowStart) {
          throw new Error("Invalid search window");
        }
        const events = await listCalendarEvents(window_start_iso, window_end_iso);
        const busy = events
          .map((e) => ({ start: e.start_iso ? new Date(e.start_iso) : null, end: e.end_iso ? new Date(e.end_iso) : null, title: e.title }))
          .filter((e) => e.start && e.end && e.end > e.start)
          .sort((a, b) => a.start - b.start);

        const durationMs = duration_minutes * 60000;
        const stepMs = step_minutes * 60000;
        const slots = [];
        for (let t = windowStart.getTime(); t + durationMs <= windowEnd.getTime() && slots.length < max_results; t += stepMs) {
          const s = new Date(t);
          const e = new Date(t + durationMs);
          const conflict = busy.some((b) => s < b.end && e > b.start);
          if (!conflict) slots.push({ start_iso: s.toISOString(), end_iso: e.toISOString() });
        }
        return jsonText({ ok: true, slots, busy_events: busy.map((b) => ({ title: b.title, start_iso: b.start.toISOString(), end_iso: b.end.toISOString() })) });
      } catch (error) {
        return jsonText({ ok: false, error: error.message });
      }
    }
  );

  server.tool(
    "schedule_yandex_meeting",
    "Create a Yandex Calendar event, optionally generate a Yandex Telemost link, invite attendees, assign Telemost cohosts, and set the waiting-room policy for that specific meeting.",
    {
      title: z.string().min(1),
      start_iso: z.string().describe("ISO-8601 datetime with timezone, e.g. 2026-09-09T15:00:00+03:00"),
      end_iso: z.string().describe("ISO-8601 datetime with timezone"),
      description: z.string().optional().default(""),
      attendees: z.array(z.string().email()).optional().default([]),
      create_telemost: z.boolean().optional().default(true),
      cohosts: z.array(z.string().email()).optional().default([]),
      waiting_room_level: z.enum(["PUBLIC", "ORGANIZATION", "ADMINS"]).optional().default("PUBLIC"),
    },
    async (args) => {
      try {
        const created = await createCalendarEvent(args);
        let telemost_configuration = null;
        if (args.create_telemost && created.telemost?.id) {
          if (args.cohosts.length) await replaceCohosts(created.telemost.id, args.cohosts);
          telemost_configuration = await updateTelemost(created.telemost.id, { waiting_room_level: args.waiting_room_level });
        }
        return jsonText({ ok: true, event_uid: created.uid, calendar: "discovered-calendar", telemost: created.telemost, invited_attendees: args.attendees, cohosts: args.cohosts, waiting_room_level: args.waiting_room_level, telemost_configuration });
      } catch (error) {
        return jsonText({ ok: false, error: error.message });
      }
    }
  );

  server.tool(
    "get_yandex_event",
    "Read a Yandex Calendar event by its UID.",
    { event_uid: z.string().min(1) },
    async ({ event_uid }) => {
      try {
        const { body } = await yandexFetch(eventUrl(event_uid), { method: "GET", headers: authHeaders() });
        return { content: [{ type: "text", text: String(body) }] };
      } catch (error) {
        return jsonText({ ok: false, error: error.message });
      }
    }
  );

  server.tool(
    "delete_yandex_event",
    "Delete a Yandex Calendar event by UID.",
    { event_uid: z.string().min(1) },
    async ({ event_uid }) => {
      try {
        await yandexFetch(eventUrl(event_uid), { method: "DELETE", headers: authHeaders() });
        return jsonText({ ok: true, deleted_event_uid: event_uid });
      } catch (error) {
        return jsonText({ ok: false, error: error.message });
      }
    }
  );

  server.tool(
    "configure_telemost_meeting",
    "Change a specific Telemost meeting: waiting-room policy and/or the complete cohost list.",
    {
      conference_id: z.string().min(1),
      waiting_room_level: z.enum(["PUBLIC", "ORGANIZATION", "ADMINS"]).optional(),
      cohosts: z.array(z.string().email()).optional(),
    },
    async ({ conference_id, waiting_room_level, cohosts }) => {
      try {
        if (cohosts) await replaceCohosts(conference_id, cohosts);
        let meeting = null;
        if (waiting_room_level) meeting = await updateTelemost(conference_id, { waiting_room_level });
        return jsonText({ ok: true, conference_id, waiting_room_level, cohosts, meeting });
      } catch (error) {
        return jsonText({ ok: false, error: error.message });
      }
    }
  );

  server.tool(
    "get_telemost_meeting",
    "Read a Yandex Telemost meeting by conference ID.",
    { conference_id: z.string().min(1) },
    async ({ conference_id }) => {
      try {
        const { body } = await yandexFetch(`${TELEMOST_BASE}/conferences/${encodeURIComponent(conference_id)}`, { method: "GET", headers: authHeaders({ "Content-Type": "application/json" }) });
        return jsonText(body);
      } catch (error) {
        return jsonText({ ok: false, error: error.message });
      }
    }
  );

  return server;
}

const app = express();
app.use(express.json({ limit: "1mb" }));

app.use((req, res, next) => {
  const started = Date.now();
  const safePath = req.path.startsWith("/mcp/") ? "/mcp/[redacted]" : req.path;
  const session = req.get("mcp-session-id") ? "yes" : "no";
  const ua = (req.get("user-agent") || "-").slice(0, 160);
  console.log(`[HTTP] ${req.method} ${safePath} session=${session} ua=${ua}`);
  res.on("finish", () => {
    console.log(`[HTTP] ${req.method} ${safePath} -> ${res.statusCode} ${Date.now() - started}ms`);
  });
  next();
});

app.get("/", (_req, res) => res.status(200).send("Yandex Calendar MCP is running"));
app.get("/health", (_req, res) => res.json({ ok: true }));

const mcpPath = `/mcp/${MCP_PATH_SECRET}`;
let activeRequests = 0;
app.all(mcpPath, async (req, res) => {
  if (req.method !== "POST") {
    res.set("Allow", "POST").status(405).json({jsonrpc:"2.0",error:{code:-32000,message:"Method not allowed"},id:null});
    return;
  }
  activeRequests++;
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const server = buildMcpServer();
  let finished = false;
  const cleanup = async () => {
    if (finished) return;
    finished = true;
    activeRequests--;
    try { await server.close(); } catch {}
  };
  res.once("finish", cleanup);
  res.once("close", () => {
    if (!res.writableFinished) console.warn("[MCP] response closed before finish");
    void cleanup();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req,res,req.body);
  } catch (error) {
    console.error("[MCP] request failed", error.name, error.code || "");
    if (!res.headersSent) res.status(500).json({jsonrpc:"2.0",error:{code:-32603,message:"MCP server error"},id:null});
    else if (!res.writableEnded) res.end();
    await cleanup();
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Yandex Calendar MCP listening on port ${PORT}`);
  console.log("MCP endpoint ready (path secret redacted)");
});
