"use strict";

function drawBackdrop() {
  // Small seeded generator, so a backdrop is identical on every load.
  const random = seed => () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const stops = list => list.map(([o, c, a = 1]) => `<stop offset="${o}" stop-color="${c}" stop-opacity="${a}"/>`).join("");
  const down = (id, list) => `<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">${stops(list)}</linearGradient>`;
  const blur = (id, s) => `<filter id="${id}" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="${s}"/></filter>`;
  const full = fill => `<rect width="1600" height="900" fill="${fill}"/>`;

  // A mountain skyline by midpoint displacement, closed at the bottom edge.
  function ridge(seed, y, height, rough = .52) {
    const r = random(seed);
    let p = [r() - .5, r() - .5];
    for (let amp = 1, n = 0; n < 8; n++, amp *= rough) p = p.flatMap((v, i) => i ? [(p[i - 1] + v) / 2 + (r() - .5) * amp, v] : [v]);
    return `M0 900L${p.map((v, i) => `${(i * 1600 / (p.length - 1)).toFixed(1)} ${(y - v * height).toFixed(1)}`).join("L")}L1600 900Z`;
  }

  function aurora() {
    const curtain = (base, amp, tall, phase, id) => {
      let rays = "";
      for (let x = -20; x < 1640; x += 7) {
        const u = x / 1600;
        const foot = base + amp * Math.sin(u * 6.1 + phase) + amp * .4 * Math.sin(u * 14 + phase * 2);
        const h = tall * (.55 + .3 * Math.sin(u * 9 + phase) + .15 * Math.sin(u * 47 + phase * 3));
        const a = .6 + .3 * Math.sin(u * 23 + phase) + .2 * Math.sin(u * 71);
        rays += `<rect x="${x}" y="${(foot - h).toFixed(1)}" width="9" height="${h.toFixed(1)}" fill="url(#${id})" opacity="${Math.max(.05, a).toFixed(2)}"/>`;
      }
      return rays;
    };
    return `<defs>${down("bg", [[0, "#070a14"], [.6, "#0a1822"], [1, "#0c2229"]])}
      ${down("c1", [[0, "#7a5be0", 0], [.35, "#6d6fe6", .45], [.75, "#36b6b4", .8], [.97, "#8ff0cf", .95], [1, "#8ff0cf", 0]])}
      ${down("c2", [[0, "#c264c9", 0], [.5, "#6a62d8", .5], [1, "#3aa9c4", .5]])}${blur("b1", 5)}${blur("b2", 16)}</defs>${full("url(#bg)")}
      <g filter="url(#b2)">${curtain(430, 90, 560, 2.4, "c2")}</g><g filter="url(#b1)">${curtain(690, 80, 520, .4, "c1")}</g>
      <path d="${ridge(61, 800, 130)}" fill="#050b10"/>
      ${document.body.classList.contains("tv") ? `<linearGradient id="rail">${stops([[0, "#060a13", .9], [.17, "#060a13", .82], [.3, "#060a13", 0]])}</linearGradient>${full("url(#rail)")}` : ""}`;
  }

  document.body.insertAdjacentHTML("afterbegin", `
      <svg class="backdrop" aria-hidden="true" viewBox="0 0 1600 900" preserveAspectRatio="xMidYMid slice">
        ${aurora()}
      </svg>
      <svg class="grain" aria-hidden="true">
        <filter id="grain-filter">
          <feTurbulence type="fractalNoise" baseFrequency=".85" numOctaves="2" stitchTiles="stitch"/>
          <feColorMatrix type="saturate" values="0"/>
        </filter>
        <rect width="100%" height="100%" filter="url(#grain-filter)"/>
      </svg>`);
}

function Aurora(T, put) {
  const paths = {
    running: "M5 6l6 6-6 6M13 6l6 6-6 6",
    idle: "M12 3a9 9 0 1 1 0 18a9 9 0 1 1 0-18M8 12h8",
    limited: "M12 3a9 9 0 1 1 0 18a9 9 0 1 1 0-18M5.7 5.7l12.6 12.6",
    stale: "M12 7.5V12l3 2M3.5 9A9 9 0 1 1 3 12",
  };
  function glyph(name) {
    return `<svg class="glyph ${name}" aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[name]}"/></svg>`;
  }
  // Two hills, the name Toptepe, in one stroke of Aurora light. Master files: brand/logo/.
  const mark = `<svg aria-hidden="true" viewBox="0 0 40 28"><defs><linearGradient id="aurora-light" gradientUnits="userSpaceOnUse" x1="2" y1="26" x2="38" y2="12"><stop offset="0" stop-color="#8ff0cf"/><stop offset=".5" stop-color="#7fb4ff"/><stop offset="1" stop-color="#c3a6ff"/></linearGradient></defs>
    <path d="M2 26 14 6 21 17 26 10 38 26" fill="none" stroke="url(#aurora-light)" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

  const {workers, events, groups, counts, snapshot, hm, hms, esc, broadcast, waiting} = T;
  const tooltip = title => broadcast ? "" : ` title="${esc(title)}"`;
  const first = waiting[0];
  const headline = first ? `${waiting.length} ${waiting.length === 1 ? "task needs" : "tasks need"} your decision`
    : "Nothing needs your decision";
  const latest = T.bossLast;
  const action = latest && T.byId[latest.task]?.accepted && latest.msg === "status, cost, finished, result"
    ? `Accepted ${latest.task} at ${hm(latest.ts)}`
    : latest ? `Last activity, ${latest.task} at ${hm(latest.ts)}` : "No recent activity";
  const note = first
    ? `<span class="truncate"${tooltip(first.title)}>${first.id} ${esc(first.title)}</span>`
    : latest ? `${T.boss} · ${action}` : `No recent activity by ${T.boss}`;
  const sessions = T.pending.sessions ? "Loading sessions…" : T.sessionCount == null ? "Sessions unavailable"
    : `${T.sessionCount} open session${T.sessionCount === 1 ? "" : "s"}, <span class="${T.blockedSessions ? "alert" : ""}">${T.blockedSessions} blocked</span>`;
  const spare = 100 - (workers.find(w => w.id === "codex")?.wk.cap ?? 100);
  const reserveNote = spare ? `Codex keeps ${spare}% in reserve` : "";

  function mast(tv) {
    put("#brand", `${mark}Toptepe Labs${tv ? "" : "<span>Command Center</span>"}`);
    const beat = tv ? '<p class="live"><i class="beat" aria-hidden="true"></i>Live</p>' : "";
    const date = T.dateLong(snapshot);
    put("#clock", `${beat}<time datetime="${snapshot}">${hm(snapshot)}</time><p>${tv ? date.slice(0,-5) : date}</p>`);
  }

  function stateOf(w) {
    if (w.running.length || w.chats) return "running";
    if (!["ok","warning","limited"].includes(w.status)) return "stale";
    return w.status === "limited" || w.wk.level === "over" || w.h5.level === "over" ? "limited" : "idle";
  }
  function identity(w) {
    const state = stateOf(w);
    const detail = {
      running: !w.running.length ? `Working in ${w.chats} chat${w.chats === 1 ? "" : "s"}` : `Running ${w.running[0]}${w.running.length > 1 ? " +" + (w.running.length - 1) : ""}`,
      idle: w.last ? `Idle since ${T.activityTime(w.last.finished)}` : "Idle",
      limited: w.wk.level === "over" ? "Weekly limit reached" : "Quota limit reached",
      stale: T.pending.quota ? "Loading quota…" : w.wk.value == null ? "Idle, quota unavailable"
        : w.dataTime ? `Quota read at ${hm(w.dataTime)}` : "Stale quota data"
    };
    return `<div class="who" data-worker="${w.id}">${glyph(state)}<div><strong>${T.actorName(w.id)}</strong><p>${detail[state]}</p></div></div>`;
  }

  // Forecast the pace at the reading, even if it is stale.
  function forecastOf(w) {
    const elapsed = 1 - (Date.parse(w.wk.resetsAt) - Date.parse(w.dataTime)) / (7 * 86400000);
    if (w.wk.value == null || w.wk.value >= w.wk.cap || !(elapsed > 0 && elapsed <= 1)) return null;
    return Math.min(100, Math.round(w.wk.value / elapsed));
  }
  function caption(w) {
    return w.moveAway ? `Shift at ${w.wk.cap}%` : `Cap ${w.wk.cap}%`;
  }
  function hours({h5}) {
    const value = h5.value == null ? (h5.reset ? "reset" : "—") : `${h5.pct}%`;
    return `<span>5 hours</span> <b>${value}${h5.cap == null ? "" : `, cap ${h5.cap}%`}</b>`;
  }
  function vessel(w) {
    const wk = w.wk;
    const h5 = w.h5;
    const fc = forecastOf(w);
    const close = fc != null && Math.abs(fc - wk.cap) < 16;
    const over = close && fc > wk.cap;
    const weekFill = wk.value == null ? "" : `<i class="fill grow-y ${wk.level}" style="height:${wk.value}%"></i>`;
    const hourFill = h5.value == null ? "" : `<i class="fill grow-y ${h5.level}" style="height:${h5.value}%"></i>`;
    const reserve = wk.cap < 100 ? `<i class="reserve" style="bottom:${wk.cap}%"></i>` : "";
    const fore = fc == null ? "" : `<span class="f${close && !over ? " down" : ""}" style="bottom:${fc}%">${fc}</span>`;
    const hourTick = h5.cap == null ? "" : `<i class="tick late" style="bottom:${h5.cap}%"></i>`;
    const used = g => g.value == null ? (g.reset ? "Reset since last reading" : "Unavailable") : `${g.pct}% used`;
    const label = [
      "Weekly", used(wk), `cap ${wk.cap}%`, fc == null ? "" : `forecast ${fc}%`,
      "Five hours", used(h5), h5.cap == null ? "" : `cap ${h5.cap}%`
    ].filter(Boolean).join(", ");
    return `<div class="vessel" role="img" aria-label="${label}">
      <div class="scale"></div>
      <div class="tube week"><div class="well">${reserve}${weekFill}</div><i class="tick late" style="bottom:${wk.cap}%"></i></div>
      <div class="marks late"><span class="c${over ? " down" : close ? " up" : ""}" style="bottom:${wk.cap}%">${wk.cap}</span>${fore}</div>
      <div class="tube hour"><div class="well">${hourFill}</div>${hourTick}</div>
    </div>`;
  }
  const legend = `<span class="key"><i class="k-cap"></i>Company cap</span>` +
    `<span class="key"><i class="k-reserve"></i>Reserved</span>` +
    `<span class="key"><i class="k-fore"></i>Week forecast</span>`;
  const assumption = "Forecast assumes the pace since reset continues";

  const DAY = 86400000;
  const end = Date.parse(snapshot);
  const start = end - DAY;
  const at = ts => Math.max(0, Math.min(100, (Date.parse(ts) - start) * 100 / DAY));
  const runsOf = w => T.runs.filter(t => t.worker === w.id);
  // Work runs stack into tracks where they overlap; acceptance runs are drawn as a frame around their work.
  function strip(w) {
    const mine = runsOf(w).sort((a, b) => Date.parse(a.started) - Date.parse(b.started));
    const ends = [];
    const parts = mine.map(t => {
      const left = at(t.started);
      const right = at(t.finished || snapshot);
      const title = tooltip(`${t.id} · ${t.title || "Task"} · ${hm(t.started)}–${t.finished ? hm(t.finished) : "now"}`);
      // A just-started run still needs a visible pixel inside the strip.
      const place = `left:${left}%;width:${Math.max(0, right - left)}%;--remaining:${100 - left}%`;
      if (t.acceptance && t.finished) return `<i class="frame late"${title} style="${place}"></i>`;
      let track = ends.findIndex(x => x + 0.35 <= left);
      if (track === -1) track = ends.length;
      ends[track] = right;
      return `<i class="run${t.finished ? "" : " active"} grow"${title} style="${place};--track:${track}"></i>`;
    });
    return `<div class="strip" style="--tracks:${Math.max(1, ends.length)}">${parts.join("")}</div>`;
  }
  const runCount = n => `${n} ${n === 1 ? "run" : "runs"}`;

  function column(w, tv) {
    const reading = w.wk.pct == null ? '<span class="figure">—</span>' :
      `<span class="figure" data-count="${w.wk.pct}">${w.wk.pct}</span><span class="unit">%</span>`;
    const history = tv ? "" : `<div class="history">${strip(w)}<p>${runCount(runsOf(w).length)}, last 24 h</p></div>`;
    return `<article class="col item" title="${w.full}">${identity(w)}
      <div class="reading">${tv ? "" : '<span class="tag">Weekly</span>'}<div>${reading}</div></div>
      <p class="caption">${tv ? "Weekly, " + caption(w).toLowerCase() : caption(w)}</p>
      ${vessel(w)}<p class="hours">${hours(w)}</p>${history}</article>`;
  }

  function boardRow({task, children}, tv) {
    const done = children.filter(t => t.status === "done").length;
    const right = children.length ? `${done} of ${children.length}` : T.statusName(task.status);
    const list = children.length ? children : [task];
    const steps = list.map(t => `<i class="${t.status === "done" ? "done" : "open"}"></i>`).join("");
    const label = `<b class="truncate">${esc(task.title)}</b>`;
    const bar = `<div class="${tv ? "blocks grow" : "steps"}" style="--n:${list.length}">${steps}</div>`;
    return `<li class="item"${tooltip(task.title)}>` + (tv
      ? `${label}${bar}<span class="count late">${right}</span>`
      : `<span class="id">${task.id}</span>${label}<span class="of">${right}</span>${bar}`) + "</li>";
  }
  function eventRow(e, tv) {
    const accepted = e.actor === "boss" && e.msg === "status, cost, finished, result" && T.byId[e.task]?.accepted;
    const message = accepted ? "Accepted " + esc(accepted) : Board.describe(e);
    const tag = tv ? "strong" : "p";
    const title = broadcast ? "" : ` title="${e.type === "log" ? esc(e.msg) : message}"`;
    return `<li class="event item"><time datetime="${e.ts}">${hms(e.ts)}</time>` +
      `<b class="truncate">${T.actorName(e.actor)}</b><span>${e.task}</span>` +
      `<${tag} class="truncate"${title}>${message}</${tag}></li>`;
  }
  function rows(tv, feed = false) {
    const items = feed ? events : groups;
    if (!items.length) return `<li class="empty">No ${feed ? "events" : "tasks"} yet</li>`;
    const row = feed ? eventRow : boardRow;
    return items.map(item => row(item, tv)).join("");
  }

  // The morning radar's picks: public repositories, described by a model. Everything is untrusted text.
  const radarDay = tv => {
    if (!T.radar) return "Every morning";
    const all = T.radar.items.length, shown = Math.min(all, tv ? 4 : 3);
    return (T.radar.date === snapshot.slice(0,10) ? "This morning" : `From ${T.dateLong(T.radar.date)}`)
      + (all > shown ? `, top ${shown} of ${all}` : all > 1 ? `, ${all} picks` : "");
  };
  const count = n => n >= 1000 ? (n / 1000).toFixed(n < 10000 ? 1 : 0).replace(".0", "") + "k" : String(n);
  function repositories(tv) {
    if (!T.radar) return `<li class="item empty"><p>The radar has not run yet.</p></li>`;
    if (!T.radar.items.length) return `<li class="item empty"><p>No pick was worth your time.</p></li>`;
    return T.radar.items.slice(0, tv ? 4 : 3).map(r => `<li class="item"><strong>${esc(r.name)}</strong>
      <span>${[`${count(r.stars)} stars`, tv && r.language].filter(Boolean).map(esc).join(", ")}</span><p lang="tr">${esc(r.what)}</p></li>`).join("");
  }
  const releases = T.radar?.releases.length ? `New versions: ${T.radar.releases.map(r => esc(`${r.tool} ${r.version}`)).join(", ")}` : "";

  function overview() {
    mast(false);
    put("#decision", `<h1>${headline}</h1><p>${note}</p>`);
    put("#reporting", `<ol aria-label="Chain of command">
      <li><strong>${T.boss}</strong><span>Boss</span><p>${action}</p></li>
      <li><strong>Jarvis</strong><span>CEO, Claude Code</span><p>${sessions}</p></li>
      <li class="to-crew"><strong>${workers.length} workers</strong><p>${workers.map(w => T.actorName(w.id)).join(", ")}</p></li>
    </ol>`);
    put("#lanes", `<header class="crew-head"><div><h2>Crew</h2><p>Each worker's week and last five hours against the company caps</p></div>
        <div class="legend">${legend}</div></header>
      <div class="cols">${workers.map(w => column(w, false)).join("")}</div>
      <footer class="crew-foot"><span>${assumption}</span><span>${reserveNote}</span><span>Strips cover the last 24 hours</span></footer>`);
    put("#board", `<div class="heading"><h2>Board</h2><span>${groups.length} root tasks, ${counts.total} in all</span></div>
      <ol>${rows(false)}</ol>`);
    put("#feed", `<div class="heading"><h2>Feed</h2><span>Newest first</span></div>
      <ol>${rows(false,true)}</ol>`);
    put("#radar", `<div class="heading"><h2>Radar</h2><span>${radarDay(false)}</span></div><ul>${repositories(false)}</ul>`);
    fitRows("#board ol");
    fitRows("#feed ol");
  }

  return {overview, mast, headline, note, action, sessions, tooltip, identity, glyph, stateOf, rows,
    strip, runsOf, runCount, column, legend, assumption, reserveNote, repositories, radarDay, releases};
}

// The panel gives the list a definite height. Rows have one line per field
// and never shrink. Reserve space for the overflow count only if needed.
function fitRows(selector) {
  const list = document.querySelector(selector);
  if (!list?.firstElementChild) return;
  const height = list.getBoundingClientRect().height;
  const gap = parseFloat(getComputedStyle(list).rowGap) || 0;
  const row = list.firstElementChild.getBoundingClientRect().height;
  const total = list.children.length;
  if (row * total + gap * (total - 1) <= height) return;
  const more = document.createElement("li");
  more.className = "more";
  more.textContent = `${total} more`;
  list.append(more);
  const visible = Math.max(0, Math.floor((height - more.getBoundingClientRect().height) / (row + gap)));
  for (let i = total; i > visible; i--) more.previousElementSibling.remove();
  more.textContent = `${total - visible} more`;
}
