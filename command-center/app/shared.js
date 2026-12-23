"use strict";

// Project the board into display fields. Free text never enters the broadcast
// view, including hidden tooltips. The API deliberately omits worktree paths.
const Board = (() => {
  // The caps here only count until the server sends its own (an older server that is still running does not).
  const crew = [
    {id:"claude", full:"Claude", weekly:100},
    {id:"codex", full:"Codex", weekly:100},
    {id:"agy-gemini", full:"Antigravity Gemini", weekly:100, moveAway:true},
    {id:"agy-claude", full:"Antigravity Claude", weekly:100}
  ];
  const names = new Map(Object.entries({
    claude:"Claude", codex:"Codex", "agy-gemini":"Gemini", "agy-claude":"agy Claude",
    tl:"tl", jarvis:"Jarvis"
  }));
  const statuses = new Map(Object.entries({
    done:"Done", running:"Running", review:"In review", proposed:"Proposed",
    approved:"Approved", escalated:"Escalated", failed:"Failed", blocked:"Blocked",
    fix:"Needs fix", cancelled:"Cancelled"
  }));
  const finalStatuses = new Set(["done", "failed", "cancelled"]);
  const models = new Set(["gpt-6.3-astra","claude-opus-5-6","claude-sonnet-5-6","claude-opus-5-5","claude-sonnet-5-5","gemini-4-neon"]);
  const esc = value => String(value ?? "").replace(/[&<>"']/g, c =>
    ({"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"})[c]);
  const id = value => /^T\d+$/.test(value) ? value : "—";
  const stamp = value => /^\d{4}-\d\d-\d\dT[\d:.+Z-]+$/.test(value) && Number.isFinite(Date.parse(value)) ? value : "";
  const hm = ts => ts.slice(11,16);
  const hms = ts => ts.slice(11,19);
  const date = new Intl.DateTimeFormat("en-GB", {timeZone:"UTC", weekday:"long", day:"numeric", month:"long", year:"numeric"});
  const weekday = new Intl.DateTimeFormat("en-GB", {timeZone:"UTC", weekday:"short"});
  const dateLong = ts => date.format(new Date(ts.slice(0,10))).replace(",", "");

  function gauge(quota, name, cap = null) {
    const win = quota.windows?.find(w => w.name === name);
    const value = Number.isFinite(win?.used_percent) ? Math.min(100, Math.max(0, win.used_percent)) : null;
    const level = value == null ? "none" : cap == null ? "ok" : value >= cap ? "over" : cap - value <= 15 ? "near" : "ok";
    return {value, level, cap, pct:value == null ? null : Math.round(value),
      resetsAt:win?.resets_at, reset:win?.note === "reset since data was read"};
  }

  function view(raw, broadcast) {
    const snapshot = stamp(raw.snapshot);
    const activityTime = ts => {
      const day = ts.slice(0,10);
      return day === snapshot.slice(0,10) ? hm(ts) : `${weekday.format(new Date(day))} ${hm(ts)}`;
    };
    // The owner's id is a setting (TL_OWNER). The screens always call that person "boss" inside, so that
    // broadcast mode shows neither the id nor the name nor the place, not even in an attribute.
    const owner = raw.owner || "owner", boss = broadcast ? "Owner" : raw.boss || "Owner";
    const zone = broadcast ? "local" : raw.zone || "local";
    const acceptedBy = new RegExp(`^Accepted by ${boss.replace(/[^\p{L}\p{N} ]/gu, "\\$&")} [^:]+: (.+)`);
    const actor = key => key === owner ? "boss" : names.has(key) ? key : broadcast ? "Private" : key || "—";
    const actorName = key => esc(key === "boss" ? boss : names.get(key) || key);
    const tasks = raw.tasks.map(t => ({
      id:id(t.id), parent:t.parent, worker:actor(t.worker),
      status:statuses.has(t.status) ? t.status : "unknown",
      title:broadcast ? "Private task" : t.title,
      model:!broadcast || models.has(t.model) ? t.model : null,
      acceptance:t.kind === "acceptance", kind:broadcast ? "Private task" : t.kind,
      started:stamp(t.started), finished:stamp(t.finished),
      decision:t.status === "review" && t.reviewer === owner,
      accepted:!broadcast && t.verdict === "pass" && t.status === "done"
        ? t.result?.match(acceptedBy)?.[1] || t.title : null
    }));
    const byId = Object.fromEntries(tasks.map(t => [t.id,t]));
    const runs = (raw.runs || []).map(r => ({
      ...byId[id(r.task)], id:id(r.task), worker:actor(r.worker),
      started:stamp(r.start), finished:stamp(r.end)
    })).filter(r => r.started && crew.some(w => w.id === r.worker) &&
      // A killed process can leave an open attempt after the task is final.
      (r.finished || !finalStatuses.has(r.status)));
    // A running task can start before its first run event reaches the server.
    for (const t of tasks) {
      if (t.status === "running" && t.started && crew.some(w => w.id === t.worker) &&
          !runs.some(r => r.id === t.id && r.worker === t.worker)) {
        runs.push({...t, finished:""});
      }
    }
    const roots = [], children = new Map();
    for (const t of tasks) {
      if (!byId[t.parent]) roots.push(t);
      else {
        if (!children.has(t.parent)) children.set(t.parent, []);
        children.get(t.parent).push(t);
      }
    }
    const descendants = t => (children.get(t.id) || []).flatMap(child => [child, ...descendants(child)]);
    const groups = roots.reverse().map(task => ({task, children:descendants(task)}));
    const counts = {total:tasks.length, done:tasks.filter(t => t.status === "done").length};
    const waiting = tasks.filter(t => t.status === "proposed" || t.status === "escalated" || t.decision);
    const events = raw.events.slice().reverse().map(e => ({
      actor:actor(e.actor), task:id(e.task), ts:stamp(e.ts), type:e.type,
      msg:broadcast && !publicMessage(e) ? "" : e.msg
    }));
    // The radar file is written by a model's helper: only plain strings and real dates get through.
    const text = value => typeof value === "string" ? value : "";
    const listed = value => (Array.isArray(value) ? value : []).filter(r => r && typeof r === "object");
    const day = text(raw.radar?.date);
    const radar = !stamp(`${day}T00:00Z`) || new Date(day).toISOString().slice(0,10) !== day ? null : {date:day,
      items:listed(raw.radar.items).filter(r => text(r.repo)).map(r => ({name:r.repo, stars:Number.isFinite(r.stars) ? r.stars : 0,
        language:text(r.language), what:broadcast ? "" : text(r.what)})),
      releases:listed(raw.radar.releases).filter(r => text(r.tool)).map(r => ({tool:r.tool, version:text(r.version).replace(/^rust-/, "")}))};
    // Open Claude chats that work, or that finished in the last minutes (the server drops "finished" after ten).
    const chats = (raw.sessions || []).filter(s => s.kind === "interactive" && s.status && (s.status !== "idle" || s.finished))
      .map(s => {
        const name = broadcast ? [] : Array.from(s.name || "");
        return {id:"chat" + s.started, worker:"claude", status:s.status === "idle" ? "delivered" : "running",
          label:name.length > 22 ? name.slice(0,21).join("") + "…" : name.join("") || "Chat"};
      });
    const workers = crew.map(meta => {
      const q = raw.quota?.[meta.id] || {}, cap = raw.caps?.[meta.id] || meta;
      const mine = tasks.filter(t => t.worker === meta.id);
      const attempts = runs.filter(r => r.worker === meta.id);
      // An attempt can end while its task is still in review.
      const last = [...mine, ...attempts].filter(t => t.finished)
        .sort((a,b) => Date.parse(b.finished) - Date.parse(a.finished))[0];
      return {...meta, status:raw.error?.quota ? "stale" : q.status, dataTime:stamp(q.data_time),
        wk:gauge(q,"weekly",cap.weekly), h5:gauge(q,"5h",cap.hourly),
        running:[...new Set([...mine.filter(t => t.status === "running"),
          ...attempts.filter(r => !r.finished)].map(t => t.id))],
        chats:meta.id === "claude" ? chats.filter(c => c.status === "running").length : 0, last};
    });
    return {broadcast, boss:esc(boss), zone:esc(zone), runs, pending:raw.pending || {}, snapshot, tasks, byId, groups, counts, waiting, events, workers, chats,
      sessionCount:raw.sessions?.length, blockedSessions:(raw.sessions || []).filter(s => s.state === "blocked").length,
      radar, bossLast:events.find(e => e.actor === "boss"),
      ceoLast:events.find(e => e.actor === "claude" && e.type === "log"),
      actorName, statusName:s => statuses.get(s) || "Unknown", hm, hms, esc, dateLong, activityTime};
  }

  const changes = new Map(Object.entries({
    "status, cost, finished, result":"Recorded final result", "reviewer, verdict":"Recorded review",
    "status, started":"Marked as started", "status, worktree, started":"Marked as started",
    "status, verdict, rounds":"Updated review round", status:"Changed status", verdict:"Updated verdict"
  }));
  function publicMessage(e) {
    return (e.type === "set" && changes.has(e.msg)) ||
      (e.type === "run" && ["start","end"].includes(e.msg)) ||
      (e.type === "review" && ["pass","fail"].includes(e.msg));
  }
  function describe(e) {
    switch (e.type) {
      case "set": return changes.get(e.msg) || (e.msg ? "Updated " + esc(e.msg) : "Updated task");
      case "run": return e.msg === "start" ? "Run started" : e.msg === "end" ? "Run ended" : "Run updated";
      case "review": return e.msg === "pass" ? "Review passed" : e.msg === "fail" ? "Review failed" : "Reviewed task";
      case "created": return "Created";
      default: return esc(e.msg.split("\n")[0]) || "Activity logged";
    }
  }
  return {view, describe, esc};
})();
