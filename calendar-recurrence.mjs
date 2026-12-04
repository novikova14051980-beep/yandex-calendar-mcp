import ICAL from "ical.js";

const DEFAULT_TIMEZONE = "Europe/Moscow";
const MAX_RECURRENCE_ITERATIONS = 25000;

function text(component, name, fallback = "") {
  const value = component?.getFirstPropertyValue?.(name);
  return value === null || value === undefined || value === "" ? fallback : String(value);
}

function statusOf(component) { return text(component, "status").trim().toUpperCase(); }
function cancelled(component) { return statusOf(component) === "CANCELLED"; }

function jsDate(time) {
  if (!time) return null;
  try { const value = time.toJSDate(); return Number.isNaN(value.getTime()) ? null : value; }
  catch { return null; }
}

function formatInZone(date, timeZone = DEFAULT_TIMEZONE) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return null;
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone, year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", second:"2-digit", hourCycle:"h23" });
  const parts = Object.fromEntries(fmt.formatToParts(d).filter(p => p.type !== "literal").map(p => [p.type, p.value]));
  const localAsUtc = Date.UTC(Number(parts.year), Number(parts.month)-1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  const offsetMinutes = Math.round((localAsUtc - d.getTime()) / 60000);
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return parts.year+"-"+parts.month+"-"+parts.day+"T"+parts.hour+":"+parts.minute+":"+parts.second+sign+hh+":"+mm;
}

function overlaps(start, end, rangeStart, rangeEnd) {
  if (!(start instanceof Date) || Number.isNaN(start.getTime())) return false;
  const effectiveEnd = end instanceof Date && !Number.isNaN(end.getTime()) ? end : start;
  if (effectiveEnd.getTime() === start.getTime()) return start >= rangeStart && start < rangeEnd;
  return start < rangeEnd && effectiveEnd > rangeStart;
}

function telemost(component, fallback = null) {
  const direct = text(component, "x-telemost-conference") || text(fallback, "x-telemost-conference");
  if (direct) return direct;
  const description = text(component, "description") || text(fallback, "description");
  const match = description.match(/https:\/\/telemost(?:\.360)?\.yandex\.ru\/j\/[^\s\\]+/i);
  return match ? match[0] : null;
}

function registerTimezones(root) {
  for (const zone of root.getAllSubcomponents("vtimezone")) {
    try { ICAL.TimezoneService.register(zone); }
    catch (error) { console.warn("[CALENDAR] timezone register skipped: " + error.message); }
  }
}

function eventJson(master, item, startTime, endTime, recurrenceId = null, timezone = DEFAULT_TIMEZONE) {
  const masterComponent = master?.component || null;
  const itemComponent = item?.component || masterComponent;
  const start = jsDate(startTime);
  const end = jsDate(endTime) || start;
  return {
    uid: item?.uid || master?.uid || text(itemComponent, "uid"),
    title: text(itemComponent, "summary", text(masterComponent, "summary")),
    start_raw: startTime?.toString?.() || null,
    end_raw: endTime?.toString?.() || null,
    start_iso: start ? formatInZone(start, timezone) : null,
    end_iso: end ? formatInZone(end, timezone) : null,
    timezone,
    recurrence_id: recurrenceId?.toString?.() || null,
    is_recurring: Boolean(master?.isRecurring?.()),
    is_exception: Boolean(item?.isRecurrenceException?.()),
    status: statusOf(itemComponent) || statusOf(masterComponent) || "CONFIRMED",
    description: text(itemComponent, "description", text(masterComponent, "description")),
    telemost_url: telemost(itemComponent, masterComponent)
  };
}

function rangeShiftMargin(exceptions) {
  let max = 0;
  for (const ex of exceptions) {
    try {
      if (!ex.modifiesFuture()) continue;
      const original = jsDate(ex.recurrenceId); const moved = jsDate(ex.startDate);
      if (original && moved) max = Math.max(max, Math.abs(moved.getTime() - original.getTime()));
    } catch {}
  }
  return max;
}

export function expandIcsInstances(ics, startIso, endIso, timezone = DEFAULT_TIMEZONE) {
  const rangeStart = new Date(startIso); const rangeEnd = new Date(endIso);
  if (Number.isNaN(rangeStart.getTime()) || Number.isNaN(rangeEnd.getTime()) || rangeEnd <= rangeStart) throw new Error("Invalid calendar range");
  const root = new ICAL.Component(ICAL.parse(String(ics)));
  registerTimezones(root);
  const byUid = new Map();
  for (const component of root.getAllSubcomponents("vevent")) {
    const uid = text(component, "uid"); if (!uid) continue;
    if (!byUid.has(uid)) byUid.set(uid, []); byUid.get(uid).push(component);
  }
  const out = []; const seen = new Set();
  const push = value => {
    if (!value?.uid || !value.start_iso) return;
    const key = value.uid+"|"+(value.recurrence_id || value.start_iso);
    if (seen.has(key)) return; seen.add(key); out.push(value);
  };

  for (const [uid, group] of byUid) {
    const masters = group.filter(c => !c.hasProperty("recurrence-id"));
    const exceptionComponents = group.filter(c => c.hasProperty("recurrence-id"));
    if (!masters.length) {
      for (const component of exceptionComponents) {
        if (cancelled(component)) continue;
        const ex = new ICAL.Event(component); const start = jsDate(ex.startDate); const end = jsDate(ex.endDate) || start;
        if (overlaps(start, end, rangeStart, rangeEnd)) push(eventJson(ex, ex, ex.startDate, ex.endDate, ex.recurrenceId, timezone));
      }
      continue;
    }

    for (const masterComponent of masters) {
      if (cancelled(masterComponent)) continue;
      const exceptions = exceptionComponents.filter(c => text(c, "uid") === uid).map(c => new ICAL.Event(c));
      let master;
      try { master = new ICAL.Event(masterComponent, { strictExceptions:true, exceptions }); }
      catch (error) { console.warn("[CALENDAR] exception relation failed uid="+uid+": "+error.message); master = new ICAL.Event(masterComponent, { exceptions:[] }); }
      if (!master.startDate) continue;

      if (!master.isRecurring()) {
        const start = jsDate(master.startDate); const end = jsDate(master.endDate) || start;
        if (overlaps(start, end, rangeStart, rangeEnd)) push(eventJson(master, master, master.startDate, master.endDate, null, timezone));
      } else {
        const startDate = jsDate(master.startDate); const endDate = jsDate(master.endDate);
        const durationMs = startDate && endDate ? Math.max(0, endDate.getTime()-startDate.getTime()) : 0;
        const stopAt = rangeEnd.getTime()+rangeShiftMargin(exceptions)+durationMs+86400000;
        const iterator = master.iterator(); let occurrence; let iterations = 0;
        while ((occurrence = iterator.next())) {
          iterations += 1; if (iterations > MAX_RECURRENCE_ITERATIONS) throw new Error("Recurrence expansion limit exceeded for UID "+uid);
          const originalStart = jsDate(occurrence); if (originalStart && originalStart.getTime() > stopAt) break;
          const details = master.getOccurrenceDetails(occurrence);
          if (cancelled(details.item?.component)) continue;
          const actualStart = jsDate(details.startDate); const actualEnd = jsDate(details.endDate) || actualStart;
          if (!overlaps(actualStart, actualEnd, rangeStart, rangeEnd)) continue;
          push(eventJson(master, details.item, details.startDate, details.endDate, details.recurrenceId || occurrence, timezone));
        }
      }

      for (const ex of exceptions) {
        if (cancelled(ex.component)) continue;
        const start = jsDate(ex.startDate); const end = jsDate(ex.endDate) || start;
        if (overlaps(start, end, rangeStart, rangeEnd)) push(eventJson(master, ex, ex.startDate, ex.endDate, ex.recurrenceId, timezone));
      }
    }
  }
  out.sort((a,b) => new Date(a.start_iso)-new Date(b.start_iso) || String(a.title).localeCompare(String(b.title)));
  return out;
}
