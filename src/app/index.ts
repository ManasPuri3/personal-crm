/**
 * Application orchestration. A model (or the typed-command parser) only extracts fields;
 * this code decides which actions may execute, persists action state before each write,
 * and never reports a write that was not confirmed.
 */
import { DateTime } from "luxon";
import type { ActionResult, Candidate, EventIntent, Intent, NoteIntent, PendingAction, PendingKind, RescheduleIntent } from "../contracts";
import type { z } from "zod";
import { eventIdForAction, planEvent, toCalendarEventInput } from "../calendar";
import type { PendingHint } from "../extract";
import { FALLBACK, buildRequestBody, parseLocalCommand, preflightReservation, resolveDateText, resolveTimeText } from "../extract";
import type { AppDeps, EventRecord, HandleOutcome } from "./types";

export type { AppDeps, AppStore, EventRecord, HandleInbound, HandleOutcome } from "./types";

type Event_ = z.infer<typeof EventIntent>;
type Note_ = z.infer<typeof NoteIntent>;
type Resched_ = z.infer<typeof RescheduleIntent>;

/** Optional capability: an extractor that reports what the last request cost. */
export interface UsageReporter {
  takeUsage?(): { requested: boolean; tokens: number | null };
}

const DAY_MS = 24 * 60 * 60 * 1000;

type Payload =
  | { pid?: string; type: "create"; title: string; startIso: string; endIso: string; timeZone: string; location?: string }
  | { pid?: string; type: "update"; eventId: string; title: string; startIso: string; endIso: string; timeZone: string; link?: string }
  | { type: "event_draft"; draft: Event_; missing: "date" | "time" | "clarify"; question: string }
  | { type: "note_draft"; draft: Note_; question: string }
  | { type: "person_choice"; intent: Note_; candidates: Candidate[] }
  | { type: "event_choice"; intent: Resched_; events: EventRecord[] };

export async function handleInbound(deps: AppDeps, msg: import("../contracts").InboundMessage): Promise<HandleOutcome> {
  if (msg.sender !== deps.ownerSender) return { outcome: "rejected" };
  const claim = await deps.store.receipts.claim(msg.providerMessageId, msg.receivedAtIso, deps.newId());
  if (claim === "duplicate") return { outcome: "duplicate" };
  try {
    const text = await route(deps, msg);
    await reply(deps, msg, text);
  } catch {
    await reply(
      deps,
      msg,
      "Something went wrong while handling that. I did not retry any write, so check Attio, Airtable, and your calendar before sending it again.",
    ).catch(() => undefined);
  } finally {
    await deps.store.receipts.markDone(msg.providerMessageId);
  }
  return { outcome: "processed" };
}

// ---------- replies ----------

async function reply(deps: AppDeps, msg: { providerMessageId: string }, text: string): Promise<void> {
  const actionId = `reply:${msg.providerMessageId}`;
  const begun = await deps.store.actions.begin({ actionId, jobId: msg.providerMessageId, kind: "reply" });
  if (begun.state === "exists") return; // never resend, even after an uncertain send
  const result = await deps.messenger.send(deps.ownerSender, text, actionId);
  await deps.store.actions.finish(actionId, result);
}

// ---------- routing ----------

async function route(deps: AppDeps, msg: import("../contracts").InboundMessage): Promise<string> {
  const now = deps.clock.nowIso();
  let pending = await deps.store.pending.get(deps.ownerSender);
  let expired = false;
  if (pending && Date.parse(pending.expiresAtIso) <= Date.parse(now)) {
    await deps.store.pending.delete(deps.ownerSender);
    pending = null;
    expired = true;
  }

  const local = parseLocalCommand(msg.text);
  if (local) {
    switch (local.type) {
      case "ping":
        return "pong";
      case "cancel":
        if (!pending) return "Nothing to cancel.";
        await deps.store.pending.delete(deps.ownerSender);
        return "Cancelled.";
      case "yes":
        if (expired) return "That confirmation expired after 24 hours and nothing was written. Send the request again.";
        return confirm(deps, msg, pending);
      case "choose":
        if (expired) return "That choice expired after 24 hours and nothing was written. Send the request again.";
        return choose(deps, msg, pending, local.index);
      case "typed":
        return runIntent(deps, msg, local.intent, pending);
    }
  }

  // Cheap local completion of a pending question, with no model call.
  if (pending?.kind === "need_field") {
    const filled = await fillLocally(deps, msg, pending);
    if (filled !== null) return filled;
  }
  return freeText(deps, msg, pending);
}

// ---------- free text (at most one model call) ----------

async function freeText(deps: AppDeps, msg: import("../contracts").InboundMessage, pending: PendingAction | null): Promise<string> {
  if (msg.text.length > 1500) return FALLBACK.tooLong;
  if (msg.text.trim() === "") return FALLBACK.unclear;
  if (!deps.config.aiEnabled) return FALLBACK.unavailable;

  const hint = toHint(pending);
  const body = buildRequestBody({ model: deps.config.openaiModel, message: msg.text, pending: hint });
  if (!(await deps.budget.reserve(preflightReservation(body)))) return FALLBACK.unavailable;

  let result: Intent | { type: string } | null = null;
  try {
    result = (await deps.extractor.extract(msg, hint)) as Intent | { type: string };
  } catch {
    result = null;
  } finally {
    const usage = (deps.extractor as UsageReporter).takeUsage?.();
    // A reporting extractor that sent nothing refunds to 0. One without a report keeps the reservation.
    await deps.budget.record(usage ? (usage.requested ? usage.tokens : 0) : null);
  }
  if (!result) return FALLBACK.unavailable;
  if (result.type === "typed") return runIntent(deps, msg, (result as unknown as { intent: Intent }).intent, pending);
  if (!["note", "event", "reschedule", "clarify"].includes(result.type)) return FALLBACK.unclear;
  return runIntent(deps, msg, result as Intent, pending);
}

function toHint(p: PendingAction | null): PendingHint | undefined {
  if (!p) return undefined;
  const pl = p.payload as Payload;
  switch (pl.type) {
    case "event_draft":
      return { kind: p.kind, draftType: "event", missing: [pl.missing], title: pl.draft.title, date: pl.draft.date, time: pl.draft.time };
    case "note_draft":
      return { kind: p.kind, draftType: "note", missing: ["identifier"], personName: pl.draft.personName };
    case "person_choice":
      return { kind: p.kind, draftType: "note", personName: pl.intent.personName };
    case "event_choice":
      return { kind: p.kind, draftType: "reschedule" };
    case "create":
    case "update":
      return { kind: p.kind, draftType: "event", title: pl.title };
  }
}

async function fillLocally(deps: AppDeps, msg: import("../contracts").InboundMessage, pending: PendingAction): Promise<string | null> {
  const pl = pending.payload as Payload;
  const text = msg.text.trim();
  if (pl.type === "event_draft") {
    const time = resolveTimeText(text);
    if (time) return runIntent(deps, msg, { ...pl.draft, time }, null);
    const date = resolveDateText(text, msg.receivedAtIso, deps.config.timeZone);
    if (date) return runIntent(deps, msg, { ...pl.draft, date }, null);
    return null;
  }
  if (pl.type === "note_draft" && text.length <= 40 && text.split(/\s+/).length <= 3 && !text.includes("\n")) {
    if (text.includes("@")) return runIntent(deps, msg, { ...pl.draft, email: text }, null);
    const first = pl.draft.personName.trim();
    const name = /\s/.test(text) ? text : `${first} ${text}`;
    return runIntent(deps, msg, { ...pl.draft, personName: name }, null);
  }
  return null;
}

// ---------- intents ----------

async function runIntent(
  deps: AppDeps,
  msg: import("../contracts").InboundMessage,
  intent: Intent,
  pending: PendingAction | null,
): Promise<string> {
  let prefix = "";
  if (pending) {
    const pl = pending.payload as Payload;
    const isDraftOfSameKind =
      (pl.type === "event_draft" && intent.type === "event") || (pl.type === "note_draft" && intent.type === "note");
    if (isDraftOfSameKind) intent = mergeDraft(pl, intent);
    else if (pending.kind === "confirm_event" || pending.kind === "choose_candidate") {
      prefix = "Replaced your earlier pending request. ";
    }
    await deps.store.pending.delete(deps.ownerSender);
  }
  switch (intent.type) {
    case "clarify":
      return prefix + intent.question;
    case "event":
      return prefix + (await processEvent(deps, msg, intent));
    case "reschedule":
      return prefix + (await processReschedule(deps, msg, intent));
    case "note":
      return prefix + (await processNote(deps, msg, intent));
  }
}

function mergeDraft(pl: Payload, intent: Intent): Intent {
  if (pl.type === "event_draft" && intent.type === "event") {
    const defined = Object.fromEntries(Object.entries(intent).filter(([, v]) => v !== undefined));
    return { ...pl.draft, ...defined, type: "event" } as Intent;
  }
  if (pl.type === "note_draft" && intent.type === "note") {
    return {
      ...pl.draft,
      personName: intent.personName,
      ...(intent.email ? { email: intent.email } : {}),
      ...(intent.context ? { context: intent.context } : {}),
    };
  }
  return intent;
}

async function putPending(deps: AppDeps, kind: PendingKind, payload: Payload): Promise<void> {
  const prev = await deps.store.pending.get(deps.ownerSender);
  const now = deps.clock.nowIso();
  await deps.store.pending.put({
    sender: deps.ownerSender,
    kind,
    payload: { ...payload, pid: deps.newId() },
    version: (prev?.version ?? 0) + 1,
    createdAtIso: now,
    expiresAtIso: new Date(Date.parse(now) + DAY_MS).toISOString(),
  });
}

const dayLabel = (iso: string, zone: string): string =>
  DateTime.fromISO(iso, { setZone: true }).setZone(zone).setLocale("en-US").toFormat("ccc, LLL d, h:mm a");
const dateOnlyLabel = (ymd: string): string => DateTime.fromISO(ymd, { zone: "UTC" }).setLocale("en-US").toFormat("ccc, LLL d");

// ---------- events ----------

async function processEvent(deps: AppDeps, msg: import("../contracts").InboundMessage, intent: Event_): Promise<string> {
  const c = deps.config;
  const plan = planEvent({
    title: intent.title,
    date: intent.date,
    time: intent.time,
    durationMinutes: intent.durationMinutes,
    kind: intent.kind,
    location: intent.location,
    receivedAtIso: msg.receivedAtIso,
    timeZone: c.timeZone,
    defaults: { callMinutes: c.callMinutes, dinnerMinutes: c.dinnerMinutes, otherMinutes: c.otherMinutes },
  });
  switch (plan.status) {
    case "needs_date":
      await putPending(deps, "need_field", { type: "event_draft", draft: intent, missing: "date", question: plan.question });
      return plan.question;
    case "needs_time":
      await putPending(deps, "need_field", { type: "event_draft", draft: intent, missing: "time", question: plan.question });
      return plan.question;
    case "ambiguous":
      await putPending(deps, "need_field", { type: "event_draft", draft: intent, missing: "clarify", question: plan.question });
      return plan.question;
    case "invalid":
      return `I can't schedule that: ${plan.reason}.`;
    case "ready":
      await putPending(deps, "confirm_event", {
        type: "create",
        title: plan.title,
        startIso: plan.startIso,
        endIso: plan.endIso,
        timeZone: plan.timeZone,
        ...(plan.location !== undefined ? { location: plan.location } : {}),
      });
      return `${plan.preview}\n\nReply yes to add this to your calendar, or cancel.`;
  }
}

async function processReschedule(deps: AppDeps, msg: import("../contracts").InboundMessage, intent: Resched_): Promise<string> {
  const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  const hint = norm(intent.eventHint);
  const events = (await deps.store.events.list()).filter((e) => {
    const t = norm(e.title);
    return t.includes(hint) || hint.includes(t);
  });
  if (events.length === 0) return `I can't find an event I created that matches "${intent.eventHint}". Nothing was changed.`;
  if (events.length > 1) {
    await putPending(deps, "choose_candidate", { type: "event_choice", intent, events });
    const lines = events.map((e, i) => `${i + 1}) ${e.title} - ${dayLabel(e.startIso, deps.config.timeZone)}`);
    return `Which event do you mean? Several match:\n${lines.join("\n")}\nReply with a number, or cancel.`;
  }
  return previewReschedule(deps, msg, intent, events[0] as EventRecord);
}

async function previewReschedule(deps: AppDeps, msg: import("../contracts").InboundMessage, intent: Resched_, ev: EventRecord): Promise<string> {
  const c = deps.config;
  const cur = DateTime.fromISO(ev.startIso, { setZone: true }).setZone(c.timeZone);
  const curEnd = ev.endIso ? DateTime.fromISO(ev.endIso, { setZone: true }) : null;
  const minutes = curEnd ? Math.round(curEnd.diff(DateTime.fromISO(ev.startIso, { setZone: true }), "minutes").minutes) : c.otherMinutes;
  const plan = planEvent({
    title: ev.title,
    date: intent.date ?? cur.toFormat("yyyy-LL-dd"),
    time: intent.time ?? cur.toFormat("HH:mm"),
    durationMinutes: minutes > 0 ? minutes : c.otherMinutes,
    kind: "other",
    receivedAtIso: msg.receivedAtIso,
    timeZone: c.timeZone,
    defaults: { callMinutes: c.callMinutes, dinnerMinutes: c.dinnerMinutes, otherMinutes: c.otherMinutes },
  });
  if (plan.status !== "ready") {
    return plan.status === "invalid" ? `I can't move that: ${plan.reason}.` : plan.question;
  }
  await putPending(deps, "confirm_event", {
    type: "update",
    eventId: ev.eventId,
    title: plan.title,
    startIso: plan.startIso,
    endIso: plan.endIso,
    timeZone: plan.timeZone,
    ...(ev.link ? { link: ev.link } : {}),
  });
  const preview = plan.preview.replace("(as you set it)", "(kept from the original event)");
  return `Move this existing event?\n${preview}\n\nReply yes to update the same event, or cancel.`;
}

// ---------- confirmation ----------

async function confirm(deps: AppDeps, msg: import("../contracts").InboundMessage, pending: PendingAction | null): Promise<string> {
  if (!pending) return "Nothing is waiting for confirmation.";
  const pl = pending.payload as Payload;
  if (pending.kind === "choose_candidate") return "Please reply with the number of your choice, or cancel.";
  if (pl.type === "event_draft" || pl.type === "note_draft") return `I'm still waiting on your answer: ${pl.question}`;
  if (pl.type !== "create" && pl.type !== "update") return "Nothing is waiting for confirmation.";

  const stamp = `${pending.sender}:${pending.createdAtIso}:${pending.version}:${pl.pid ?? ""}`;
  if (pl.type === "create") {
    const actionId = `cal-create:${stamp}`;
    const eventId = await eventIdForAction(actionId);
    const begun = await deps.store.actions.begin({ actionId, jobId: msg.providerMessageId, kind: "calendar_create" });
    await deps.store.pending.delete(deps.ownerSender);
    if (begun.state === "exists") return priorOutcome(begun.row.status);
    const input = toCalendarEventInput(
      { status: "ready", title: pl.title, location: pl.location, kind: "other", timeZone: pl.timeZone, startIso: pl.startIso, endIso: pl.endIso, durationMinutes: 0, durationSource: "explicit", preview: "" },
      eventId,
    );
    const result = await deps.calendar.create(input);
    await deps.store.actions.finish(actionId, result);
    if (result.status === "succeeded") {
      await deps.store.events.remember({ eventId, title: pl.title, startIso: pl.startIso, endIso: pl.endIso, ...(result.link ? { link: result.link } : {}) });
      return `Added "${pl.title}" for ${dayLabel(pl.startIso, pl.timeZone)} (${pl.timeZone}) to your calendar.${result.link ? ` ${result.link}` : ""}`;
    }
    return failureText(result, "calendar event", "Nothing was added.");
  }

  const actionId = `cal-update:${pl.eventId}:${stamp}`;
  const begun = await deps.store.actions.begin({ actionId, jobId: msg.providerMessageId, kind: "calendar_update" });
  await deps.store.pending.delete(deps.ownerSender);
  if (begun.state === "exists") return priorOutcome(begun.row.status);
  const result = await deps.calendar.update(pl.eventId, { startIso: pl.startIso, endIso: pl.endIso, timeZone: pl.timeZone });
  await deps.store.actions.finish(actionId, result);
  if (result.status === "succeeded") {
    await deps.store.events.remember({ eventId: pl.eventId, title: pl.title, startIso: pl.startIso, endIso: pl.endIso, ...(pl.link ? { link: pl.link } : {}) });
    return `Updated "${pl.title}" to ${dayLabel(pl.startIso, pl.timeZone)} (${pl.timeZone}). It is the same event, not a new one.${result.link ? ` ${result.link}` : ""}`;
  }
  return failureText(result, "calendar update", "The event was not changed.");
}

function priorOutcome(status: string): string {
  return status === "succeeded"
    ? "That was already done, so I did nothing more."
    : `An earlier attempt of that action ended as "${status}". I did not retry it, so check your calendar before sending it again.`;
}

function failureText(r: ActionResult, what: string, tail: string): string {
  if (r.status === "uncertain") {
    return `I could not confirm the ${what} (outcome uncertain), and I did not retry. Check your calendar before sending it again.`;
  }
  return `The ${what} failed: ${r.detail} ${tail}`;
}

// ---------- choices ----------

async function choose(deps: AppDeps, msg: import("../contracts").InboundMessage, pending: PendingAction | null, index: number): Promise<string> {
  const pl = pending?.payload as Payload | undefined;
  if (!pending || pending.kind !== "choose_candidate" || !pl) return "There is nothing to choose from right now.";
  const list = pl.type === "person_choice" ? pl.candidates : pl.type === "event_choice" ? pl.events : [];
  if (!Number.isInteger(index) || index < 1 || index > list.length) {
    return `Please choose a number from 1 to ${list.length}, or cancel.`;
  }
  await deps.store.pending.delete(deps.ownerSender);
  if (pl.type === "person_choice") return writeNote(deps, msg, pl.intent, pl.candidates[index - 1] as Candidate);
  if (pl.type === "event_choice") return previewReschedule(deps, msg, pl.intent, pl.events[index - 1] as EventRecord);
  return "There is nothing to choose from right now.";
}

// ---------- notes and follow-ups ----------

async function processNote(deps: AppDeps, msg: import("../contracts").InboundMessage, intent: Note_): Promise<string> {
  let found;
  try {
    found = await deps.crm.findPerson({ attioId: intent.attioId, email: intent.email, name: intent.personName, context: intent.context });
  } catch {
    return `I couldn't look up ${intent.personName} in Attio, so nothing was written. Try again shortly.`;
  }
  if (found.kind === "match") return writeNote(deps, msg, intent, found.person);
  if (found.kind === "ambiguous") {
    await putPending(deps, "choose_candidate", { type: "person_choice", intent, candidates: found.candidates });
    const lines = found.candidates.map((p, i) => `${i + 1}) ${p.name}${p.context ? ` - ${p.context}` : ""}`);
    return `Which ${intent.personName} do you mean?\n${lines.join("\n")}\nReply with a number, or cancel. Nothing was written yet.`;
  }
  const hasFullName = /\s/.test(intent.personName.trim());
  if (!hasFullName && !intent.email) {
    const question = `I don't have a ${intent.personName} in Attio yet. What is their last name or email (or another identifier)?`;
    await putPending(deps, "need_field", { type: "note_draft", draft: intent, question });
    return question;
  }
  try {
    const person = await deps.crm.createPerson({ name: intent.personName, email: intent.email });
    return writeNote(deps, msg, intent, person);
  } catch {
    return `I could not confirm creating ${intent.personName} in Attio, so I wrote no note. Check Attio before sending it again.`;
  }
}

async function runAction(
  deps: AppDeps,
  msg: import("../contracts").InboundMessage,
  actionId: string,
  kind: string,
  exec: () => Promise<ActionResult>,
): Promise<{ status: "succeeded" | "failed" | "uncertain"; detail: string; replayed: boolean }> {
  const begun = await deps.store.actions.begin({ actionId, jobId: msg.providerMessageId, kind });
  if (begun.state === "exists") {
    const s = begun.row.status === "succeeded" ? "succeeded" : begun.row.status === "failed" ? "failed" : "uncertain";
    return { status: s, detail: "already attempted", replayed: true };
  }
  let result: ActionResult;
  try {
    result = await exec();
  } catch {
    result = { actionId, kind, status: "uncertain", detail: "request ended without a confirmed result" };
  }
  await deps.store.actions.finish(actionId, result);
  return { status: result.status, detail: result.detail, replayed: false };
}

async function writeNote(deps: AppDeps, msg: import("../contracts").InboundMessage, intent: Note_, person: Candidate): Promise<string> {
  const job = msg.providerMessageId;
  const noteId = `note:${job}:${person.id}`;
  const note = await runAction(deps, msg, noteId, "attio_note", () =>
    deps.crm.appendNote(person.id, { actionId: noteId, dateIso: msg.receivedAtIso, text: intent.noteText }),
  );
  const parts: string[] = [];
  if (note.status === "succeeded") parts.push(`Saved ${person.name} in Attio.`);
  else if (note.status === "uncertain") {
    parts.push(`I could not confirm the Attio note for ${person.name} (outcome uncertain), so I did not retry it.`);
  } else parts.push(`The Attio note for ${person.name} failed (${note.detail}), so it was not saved.`);

  if (intent.followUp) {
    const task = intent.followUp.task.trim();
    const actionKey = `fu:${person.id}:${task.toLowerCase().replace(/\s+/g, " ")}`;
    const fu = await runAction(deps, msg, `fu:${job}:${actionKey}`, "airtable_upsert", () =>
      deps.crm.upsertFollowUp({ actionKey, attioId: person.id, task, dueDate: intent.followUp?.dueDate }),
    );
    const due = intent.followUp.dueDate ? ` for ${dateOnlyLabel(intent.followUp.dueDate)}` : "";
    if (fu.status === "succeeded") parts.push(`Added '${task}'${due} in Airtable.`);
    else if (fu.status === "uncertain") parts.push(`I could not confirm the Airtable follow-up '${task}' (outcome uncertain).`);
    else parts.push(`The Airtable follow-up '${task}' failed (${fu.detail}), so it was not added.`);
  }
  return parts.join(" ");
}
