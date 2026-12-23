// Series scheduling: pure date logic + an optional "your next video is
// ready" email. This module NEVER posts anywhere - it only answers
// "when is the next run due?" and can email the owner. A human (or the
// normal job queue) decides what actually gets made/published.
//
// A series schedule is deliberately simple:
//   { id, enabled?, frequency: "daily" | "weekly",
//     time: "HH:MM"           // wall-clock time in the series timezone
//     utcOffsetMinutes: 240,  // e.g. Dubai = +240, no DST handling
//     daysOfWeek: [1,3,5],    // weekly only, 0=Sunday .. 6=Saturday (local)
//     lastRunAt: ISO string | Date | null }

const DAY_MS = 86_400_000;

function parseSchedule(series) {
  if (!series || typeof series !== "object") throw new Error("series must be an object");
  const frequency = series.frequency ?? "daily";
  if (frequency !== "daily" && frequency !== "weekly") {
    throw new Error(`Unknown series frequency: ${frequency}`);
  }
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(series.time ?? "09:00"));
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) {
    throw new Error(`series.time must be "HH:MM", got: ${series.time}`);
  }
  const offset = Number(series.utcOffsetMinutes ?? 0);
  if (!Number.isFinite(offset) || offset < -720 || offset > 840) {
    throw new Error(`utcOffsetMinutes out of range: ${series.utcOffsetMinutes}`);
  }
  let days = null;
  if (frequency === "weekly") {
    days = [...new Set((series.daysOfWeek ?? []).map(Number))];
    if (!days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
      throw new Error("weekly series needs daysOfWeek: [0..6] (0=Sunday)");
    }
  }
  return { frequency, hour: Number(m[1]), minute: Number(m[2]), offset, days };
}

// The scheduled instant on a given LOCAL calendar day (expressed as the
// UTC ms of that local midnight), converted back to a real UTC Date.
function instantOnLocalDay(localMidnightMs, { hour, minute, offset }) {
  return new Date(localMidnightMs + (hour * 60 + minute - offset) * 60_000);
}

function localMidnightMs(date, offset) {
  const local = new Date(date.getTime() + offset * 60_000);
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
}

// Next scheduled run STRICTLY AFTER `from` (default: now). Returns a Date.
export function nextRun(series, from = new Date()) {
  const s = parseSchedule(series);
  const fromDate = from instanceof Date ? from : new Date(from);
  if (Number.isNaN(fromDate.getTime())) throw new Error(`Invalid from date: ${from}`);
  const startDay = localMidnightMs(fromDate, s.offset);
  for (let i = 0; i < 370; i++) {
    const dayMs = startDay + i * DAY_MS;
    if (s.days && !s.days.includes(new Date(dayMs).getUTCDay())) continue;
    const at = instantOnLocalDay(dayMs, s);
    if (at.getTime() > fromDate.getTime()) return at;
  }
  throw new Error("No next run found within a year (check the schedule)");
}

// Most recent scheduled run at or before `at`, or null if none in the
// last year. Exported for tests/debugging.
export function previousRun(series, at = new Date()) {
  const s = parseSchedule(series);
  const atDate = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(atDate.getTime())) throw new Error(`Invalid date: ${at}`);
  const startDay = localMidnightMs(atDate, s.offset);
  for (let i = 0; i < 370; i++) {
    const dayMs = startDay - i * DAY_MS;
    if (s.days && !s.days.includes(new Date(dayMs).getUTCDay())) continue;
    const run = instantOnLocalDay(dayMs, s);
    if (run.getTime() <= atDate.getTime()) return run;
  }
  return null;
}

// Which series are due at `now`: enabled, and a scheduled run has passed
// that is newer than lastRunAt (never run = due once its first slot has
// passed). Returns [{ series, dueAt }] oldest first. Pure: callers mark
// lastRunAt themselves after acting, so a crash cannot double-post.
export function dueSeries(list, now = new Date()) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const due = [];
  for (const series of list ?? []) {
    if (series?.enabled === false) continue;
    const dueAt = previousRun(series, nowDate);
    if (!dueAt) continue;
    const last = series.lastRunAt ? new Date(series.lastRunAt) : null;
    if (last && !Number.isNaN(last.getTime()) && last.getTime() >= dueAt.getTime()) continue;
    due.push({ series, dueAt });
  }
  return due.sort((a, b) => a.dueAt - b.dueAt);
}

// Email the owner via Resend, only when RESEND_API_KEY and EMAIL_FROM are
// set in the environment. Otherwise logs and returns { sent:false, reason }
// - never throws for missing config, never posts to any platform.
export async function sendSeriesEmail({ to, subject, text, html } = {}, log = console.log) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (!apiKey || !from) {
    const reason = `email not configured (missing ${[!apiKey && "RESEND_API_KEY", !from && "EMAIL_FROM"].filter(Boolean).join(", ")})`;
    log(`[series] ${reason}; would have emailed ${to ?? "(no recipient)"}: ${subject ?? ""}`);
    return { sent: false, reason };
  }
  if (!to || !subject || (!text && !html)) {
    return { sent: false, reason: "to, subject and text/html are required" };
  }
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ from, to: [to], subject, ...(text ? { text } : {}), ...(html ? { html } : {}) }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return { sent: false, reason: `Resend error ${res.status}: ${(await res.text()).slice(0, 200)}` };
    const data = await res.json().catch(() => ({}));
    return { sent: true, id: data.id ?? null };
  } catch (e) {
    return { sent: false, reason: `email failed: ${e.message}` };
  }
}
