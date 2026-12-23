"use strict";
// office is the block world (block.js), or null where the browser cannot draw it.
function Television(put, reduced, requested, office = null) {
  let T, A;
  const stage = document.getElementById("stage");
  const sequence = document.getElementById("sequence");
  const indicator = document.querySelector(".indicator");
  const titles = ["Today", "Crew", "Lanes", "Quotas", "Feed", "Radar"];
  const scenes = [today, crew, lanes, quotas, feed, radar];
  if (office) {
    titles.splice(1, 0, "Office");
    scenes.splice(1, 0, () => { office.draw(T, A); return {head:"", body:""}; });
  }
  const inOffice = () => titles[displayed] === "Office";
  const frozen = Number.isInteger(requested) && requested >= 1 && requested <= scenes.length;
  let current = frozen ? requested - 1 : 0;
  let displayed = current;
  const body = document.getElementById("body");

  function heading(title, sub, legend = "") {
    return `<div><h1 class="item">${title}</h1><p class="sub item">${sub}</p></div>` +
      (legend ? `<div class="legend item">${legend}</div>` : "");
  }

  function today() {
    const {done, total} = T.counts;
    return {
      head: heading(A.headline, A.note),
      body: `<div class="hero item"><span class="tag">Tasks done</span>
        <div class="score"><span class="figure" data-count="${done}">${done}</span><span class="of">/ ${total}</span></div>
        <p>Across ${T.groups.length} root tasks, newest first</p><p>${A.sessions}</p></div>
        <ol class="ledger" aria-label="Root tasks and their subtasks">${A.rows(true)}</ol>`
    };
  }
  function crew() {
    const check = T.ceoLast ? `, checked ${T.ceoLast.task} at ${T.hm(T.ceoLast.ts)}` : "";
    const member = w => `<li class="member item" title="${w.full}">${A.identity(w)}
      ${w.last ? `<p>Last ${w.last.id} at ${T.activityTime(w.last.finished)}</p>
        <p class="truncate"${A.tooltip(w.last.title)}>${T.esc(w.last.title)}</p>` : "<p>No recent tasks</p>"}
      <p>${w.wk.pct == null ? "Weekly use —" : w.wk.pct + "% of the week"}</p></li>`;
    return {
      head: heading("Chain of command", `Boss, CEO and ${T.workers.length} workers`),
      body: `<div class="node item"><i class="dot"></i><h2>${T.boss}</h2><span>Boss</span><p>${A.action}</p></div>
        <div class="node item"><i class="dot"></i><h2>Jarvis</h2><span>CEO, Claude Code</span>
          <p>${A.sessions}${check}</p></div>
        <ul class="members" aria-label="Workers reporting to Jarvis">${T.workers.map(member).join("")}</ul>`
    };
  }
  function lanes() {
    const time = T.hm(T.snapshot);
    const hours = [0,4,8,12,16,20].map(h => {
      const hour = (Number(time.slice(0,2)) + h) % 24;
      return `<span style="left:${h * 100 / 24}%">${String(hour).padStart(2,"0")}${time.slice(2)}</span>`;
    }).join("");
    const key = `<span class="key"><i class="k-run"></i>Task run</span><span class="key"><i class="k-frame"></i>Acceptance</span>`;
    const rows = T.workers.map(w => `<div class="lane item">
      <div class="lane-top" data-worker="${w.id}">${A.glyph(A.stateOf(w))}<strong>${T.actorName(w.id)}</strong>
        <span>${A.runCount(A.runsOf(w).length)}</span></div>${A.strip(w)}</div>`).join("");
    return {
      head: heading("Last 24 hours", `${T.runs.length} worker runs, ${T.zone} time`, key),
      body: `<div class="ruler item">${hours}<span class="now" style="left:100%">Now</span></div>
        <div class="tracks">${rows}<i class="needle"></i></div>`
    };
  }
  function quotas() {
    return {
      head: heading("Quota use", "This week and the last five hours", A.legend),
      body: `<div class="cols">${T.workers.map(w => A.column(w, true)).join("")}</div>
        <div class="note item"><span>${A.assumption}</span><span>${A.reserveNote}</span></div>`
    };
  }
  function feed() {
    const actors = [...T.workers.map(w => w.id), "tl", "boss"];
    return {
      head: heading("Event feed", "Newest first"),
      body: `<ol class="stream">${A.rows(true,true)}</ol>
        <div class="note item"><span>Live events</span>
          <div class="actors">${actors.map(a => `<span data-actor="${a}"><i></i>${T.actorName(a)}</span>`).join("")}</div>
        </div>`
    };
  }
  function radar() {
    return {
      head: heading("Repository radar", A.radarDay(true)),
      body: `<ul class="repos">${A.repositories(true)}</ul><p class="releases">${A.releases}</p>`
    };
  }

  // Preserve the remaining scene time while the page is hidden.
  let timer, frame, countFrame, deadline;
  let remaining = 11800;
  let started = false;
  let exiting = false;
  function arm() {
    if (document.hidden || frozen || exiting || timer != null) return;
    deadline = performance.now() + remaining;
    timer = setTimeout(change, remaining);
  }
  function pause() {
    if (timer != null) {
      clearTimeout(timer);
      timer = null;
      remaining = Math.max(0, deadline - performance.now());
    }
    cancelAnimationFrame(frame);
    office?.pause();
  }
  function resume() {
    if (started && !exiting && inOffice()) office.play();
    if (!started) {
      if (T) draw();
      return;
    }
    if (countFrame) countFrame();
    arm();
  }
  function fade(node, from, to, duration, delay = 0, easing = "ease-out") {
    return node.animate([{opacity:from},{opacity:to}], {duration, delay, easing, fill:"backwards"});
  }
  function select(index, move) {
    const previous = current;
    current = index;
    Array.from(sequence.children).forEach((li,i) => {
      if (i === index) li.setAttribute("aria-current","step");
      else li.removeAttribute("aria-current");
    });
    const child = indicator.firstElementChild;
    const edge = i => `inset(${i * 100 / titles.length}% 0 0 0)`;
    const mask = i => `inset(0 0 ${(titles.length - i - 1) * 100 / titles.length}% 0)`;
    // Nested clips intersect at the trailing and leading edges of the selected sixth.
    indicator.style.clipPath = edge(index);
    child.style.clipPath = mask(index);
    if (!move) return;
    if (reduced.matches) {
      fade(indicator, 0, 1, 240);
      return;
    }
    const lead = {duration:360, easing:"ease-out"};
    const trail = {duration:550, easing:"ease-in-out"};
    const forward = index > previous;
    indicator.animate({clipPath:[edge(previous),edge(index)]}, forward ? trail : lead);
    // The fill moves in the coordinate system of the track, independent of its parent.
    child.animate({clipPath:[mask(previous),mask(index)]}, forward ? lead : trail);
  }
  function grow() {
    const options = {duration:700, delay:320, easing:"cubic-bezier(0.16, 1, 0.3, 1)", fill:"backwards"};
    const bars = Array.from(stage.querySelectorAll(".grow"), bar =>
      bar.animate({transform:["scaleX(0)","scaleX(1)"]}, options));
    for (const bar of stage.querySelectorAll(".grow-y")) {
      bars.push(bar.animate({transform:["scaleY(0)","scaleY(1)"]}, options));
    }
    const values = Array.from(stage.querySelectorAll("[data-count]"));
    if (values.length && bars.length) {
      // Sample the browser's own eased progress. No second easing approximation or idle rAF.
      countFrame = () => {
        if (document.hidden) return;
        const progress = reduced.matches ? 1 : bars[0].effect.getComputedTiming().progress ?? 1;
        values.forEach(node => {
          const text = String(Math.round(Number(node.dataset.count) * progress));
          if (node.textContent !== text) node.textContent = text;
        });
        if (progress < 1) frame = requestAnimationFrame(countFrame);
        else countFrame = null;
      };
      countFrame();
    }
    const reveal = options.delay + options.duration + 220;
    stage.querySelectorAll(".late").forEach(node => fade(node, 0, 1, 220, reveal));
  }
  function change(next = (current + 1) % scenes.length) {
    timer = null;
    if (document.hidden) return;
    exiting = true;
    select(next, true);
    const exits = Array.from(stage.children, el =>
      el.animate({opacity:[1,0]}, {duration:200, easing:"ease-in", fill:"forwards"}));
    exits[0].onfinish = () => {
      exits.forEach(animation => animation.cancel());
      exiting = false;
      if (!document.hidden) draw();
      else started = false;
    };
  }
  // A scene picked by hand stays up for two minutes, then the rotation goes on.
  let picked = false;
  function go(index) {
    picked = true;
    if (!started || exiting) return select(index, true);  // the first draw, or the running exit, draws whatever is current
    clearTimeout(timer);
    timer = null;
    if (index === current) {
      remaining = 120000;
      return arm();
    }
    // Finish a count that is still running, or its half-way number could stay on the next scene.
    cancelAnimationFrame(frame);
    countFrame = null;
    for (const node of stage.querySelectorAll("[data-count]")) node.textContent = node.dataset.count;
    change(index);
  }
  const step = by => go((current + by + scenes.length) % scenes.length);

  function draw() {
    started = true;
    displayed = current;
    if (office) {
      document.body.classList.toggle("at-office", inOffice());
      if (inOffice()) office.play();
      else office.leave();
    }
    paint();
    stage.setAttribute("aria-label", titles[current]);
    if (frozen) return;
    if (reduced.matches) {
      for (const el of stage.children) fade(el, 0, 1, 320);
    } else {
      stage.querySelectorAll(".item").forEach((el,i) => {
        el.animate({opacity:[0,1],transform:["translateY(8px)","translateY(0)"]},
          {duration:320, delay:i*50, easing:"ease-out", fill:"backwards"});
      });
      const needle = stage.querySelector(".needle");
      if (needle) needle.animate({transform:["translateX(-8px)","translateX(0)"]},
        {duration:11800, easing:"linear"});
      grow();
    }
    remaining = picked ? 120000 : inOffice() ? 40000 : 11800;  // people move in the office; give them time
    picked = false;
    arm();
  }

  sequence.innerHTML = titles.map(name => `<li><button type="button">${name}</button></li>`).join("");
  select(current, false);
  function paint() {
    const scene = scenes[displayed]();
    body.className = "s-" + titles[displayed].toLowerCase();
    put("#head", scene.head);
    put("#body", scene.body);
    if (displayed === 0) fitRows(".ledger");
    if (titles[displayed] === "Feed") fitRows(".stream");
  }
  function update(view, aurora) {
    T = view;
    A = aurora;
    A.mast(true);
    if (!started) draw();
    else paint();
  }
  return {frozen, update, pause, resume, go, step};
}
