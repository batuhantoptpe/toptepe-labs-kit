"use strict";

(() => {
  drawBackdrop();
  const params = new URLSearchParams(location.search);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const scene = Number(params.get("scene"));
  const tv = document.body.classList.contains("tv") &&
    Television(put, reduced, scene, Block(Lodge, document.getElementById("office"), {still:scene > 0, reduced}));
  const frozen = !!tv.frozen;
  document.body.classList.toggle("frozen", frozen);
  let broadcast = params.get("broadcast") === "1";
  try {
    if (!params.has("broadcast")) broadcast = sessionStorage.getItem("broadcast") === "1";
    else sessionStorage.setItem("broadcast", broadcast ? "1" : "0");
  } catch { /* Storage can be disabled. The URL and keyboard still work. */ }

  const viewLink = document.querySelector('a[href="/tv"], a[href="/"]');
  function syncBroadcast() {
    const value = broadcast ? "1" : "0";
    viewLink.search = "?broadcast=" + value;
    if (params.get("broadcast") !== value) {
      params.set("broadcast", value);
      history.replaceState(history.state, "", "?" + params + location.hash);
    }
  }
  if (broadcast || params.has("broadcast")) syncBroadcast();

  const approval = ApprovalLight(reduced, () => broadcast);
  window.addEventListener("approval-test", event => approval.show([event.detail]));

  // Keep the live nodes (including the heartbeat and animated bars) across
  // readings. Only scene changes in tv.js start a fresh entrance sequence.
  function patch(parent, source) {
    let node = parent.firstChild;
    for (const next of Array.from(source.childNodes)) {
      if (!node) {
        parent.append(next);
        continue;
      }
      const sibling = node.nextSibling;
      if (node.nodeName !== next.nodeName) node.replaceWith(next);
      else if (node.nodeType === Node.TEXT_NODE) {
        if (node.data !== next.data) node.data = next.data;
      } else if (!node.isEqualNode(next)) {
        const counting = node.hasAttribute("data-count") &&
          node.getAttribute("data-count") === next.getAttribute("data-count");
        for (const name of node.getAttributeNames()) {
          if (!next.hasAttribute(name)) node.removeAttribute(name);
        }
        for (const attr of next.attributes) {
          if (node.getAttribute(attr.name) !== attr.value) node.setAttribute(attr.name, attr.value);
        }
        // The TV counter may be midway through an entrance.
        if (!counting) patch(node, next);
      }
      node = sibling;
    }
    while (node) {
      const extra = node;
      node = node.nextSibling;
      extra.remove();
    }
  }
  function put(selector, html) {
    const target = document.querySelector(selector);
    const template = document.createElement("template");
    template.innerHTML = html;
    patch(target, template.content);
  }

  let state;
  function render(arrivals = 0) {
    if (!state || document.hidden) return;
    const view = Board.view(state, broadcast);
    const aurora = Aurora(view, put);
    const list = arrivals && document.querySelector("#feed ol, .stream");
    // Make room at the head before patching so retained rows keep their identity.
    if (list) {
      const count = Math.min(arrivals, list.children.length);
      for (let i = 0; i < count; i++) list.prepend(document.createElement("li"));
    }
    if (tv) tv.update(view, aurora);
    else aurora.overview();
    document.querySelector(".mast").hidden = true;
    if (list?.isConnected) {
      const count = Math.min(arrivals, list.children.length);
      const options = {duration:300, easing:"ease-out"};
      if (reduced.matches) list.animate({opacity:[0,1]}, options);
      else {
        const pitch = list.firstElementChild.getBoundingClientRect().height + (parseFloat(getComputedStyle(list).rowGap) || 0);
        Array.from(list.children).forEach((row, i) => {
          const frames = i < count ? {opacity:[0,1], transform:["translateY(-32%)","translateY(0)"]}
            : {transform:[`translateY(-${count * pitch}px)`,"translateY(0)"]};
          row.animate(frames, options);
        });
      }
    }
    if (arrivals && !reduced.matches) {
      const actors = new Set();
      for (const e of view.events.slice(0,arrivals)) {
        actors.add(e.actor);
        if (e.actor === "tl") actors.add(view.byId[e.task]?.worker);
      }
      for (const node of document.querySelectorAll("[data-worker], [data-actor]")) {
        if (!actors.has(node.dataset.worker || node.dataset.actor)) continue;
        const dot = node.querySelector("i");
        if (dot) dot.animate({opacity:[0,1,1,0]}, {duration:300});
        else node.animate({opacity:[0,1,1,0]}, {duration:300, pseudoElement:"::before"});
      }
    }
    return view;
  }
  window.addEventListener("resize", () => render());

  const full = document.getElementById("full");
  full.hidden = !document.fullscreenEnabled;
  full.addEventListener("click", () => {
    (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(console.error);
  });
  document.addEventListener("fullscreenchange", () => {
    full.textContent = document.fullscreenElement ? "Exit full screen" : "Full screen";
  });

  if (tv) {
    document.getElementById("sequence").addEventListener("click", event => {
      const item = event.target.closest("li");
      if (item) tv.go(Array.from(item.parentNode.children).indexOf(item));
    });
    document.addEventListener("keydown", event => {
      const by = {ArrowRight:1, ArrowDown:1, ArrowLeft:-1, ArrowUp:-1}[event.key];
      if (!by || document.hidden || event.ctrlKey || event.altKey || event.metaKey) return;
      event.preventDefault();
      tv.step(by);
    });
  }
  document.addEventListener("keydown", event => {
    if (document.hidden || event.key.toLowerCase() !== "b" || event.repeat || event.ctrlKey || event.altKey || event.metaKey) return;
    broadcast = !broadcast;
    approval.redact();
    try { sessionStorage.setItem("broadcast", broadcast ? "1" : "0"); } catch {}
    render();
    syncBroadcast();
  });

  // /events has an exclusive cursor. Reconcile with the rolling state window
  // too, as several log entries can have the same timestamp, even across polls.
  function arrivalsIn(previous, rows) {
    const keys = rows.map(e => JSON.stringify(e));
    const old = previous.map(e => JSON.stringify(e));
    for (let n = Math.min(old.length, keys.length); n > 0; n--) {
      if (keys.slice(0,n).every((key,i) => key === old[old.length - n + i])) return rows.length - n;
    }
    return rows.length;
  }
  let interval, reading, polling, warmup;
  async function read(path, request) {
    const response = await fetch(path, {signal:request.signal, cache:"no-store"});
    if (!response.ok) throw new Error("Command Center unavailable");
    return response.json();
  }
  async function refresh() {
    if (reading || document.hidden) return;
    const request = reading = new AbortController();
    try {
      const next = await read("/api/state", request);
      if (request.signal.aborted || document.hidden) return;
      const previous = state?.events || [];
      // A slow provider refresh must not roll back an already delivered event.
      if (previous.length && (next.error?.events || !next.events.length ||
          Date.parse(next.events.at(-1).ts) < Date.parse(previous.at(-1).ts))) next.events = previous;
      const arrivals = state ? arrivalsIn(previous, next.events) : 0;
      state = next;
      document.body.classList.toggle("stale-data", !!next.error);
      const view = render(arrivals);
      if (!next.error?.tasks) approval.observe(view.waiting);
    } catch (error) {
      if (request.signal.aborted || document.hidden) return;
      if (!document.body.classList.contains("stale-data")) {
        document.body.classList.add("stale-data");
        render(); // Refit the feed with the delay notice above the clock.
      }
      if (!state) document.querySelector(".mast").textContent = "Command Center unavailable";
      console.error(error);
    } finally {
      if (reading === request) {
        reading = null;
        clearTimeout(warmup);
        if (state?.pending && !document.hidden) warmup = setTimeout(refresh, 1000);
      }
    }
  }
  async function poll() {
    if (!state) return refresh();
    if (polling || document.hidden) return;
    const request = polling = new AbortController();
    const since = state.events.at(-1)?.ts;
    try {
      const url = "/api/events" + (since ? "?since=" + encodeURIComponent(since) : "");
      const batch = await read(url, request);
      if (document.hidden || request.signal.aborted) return;
      // A previous state request can finish while this poll is in flight.
      const last = Date.parse(state.events.at(-1)?.ts);
      const incoming = batch.events.filter(e => !Number.isFinite(last) || Date.parse(e.ts) > last);
      if (incoming.length) {
        state.events = state.events.concat(incoming).slice(-40);
        render(incoming.length);
      }
    } catch (error) {
      if (!request.signal.aborted) console.error(error);
    } finally {
      if (polling === request) {
        polling = null;
        refresh(); // Tasks, sessions and quotas are absent from /events.
      }
    }
  }

  let paused = [];
  function visibility() {
    document.body.classList.toggle("hidden", document.hidden);
    if (document.hidden) {
      approval.dismiss();
      clearInterval(interval);
      clearTimeout(warmup);
      interval = null;
      reading?.abort();
      polling?.abort();
      reading = polling = null;
      if (tv) tv.pause();
      paused = document.getAnimations().filter(a => a.playState === "running" && !(a instanceof CSSAnimation));
      paused.forEach(a => a.pause());
    } else {
      paused.forEach(a => reduced.matches ? a.finish() : a.play());
      paused = [];
      if (tv) tv.resume();
      if (!state || state.pending) refresh();
      else if (!frozen) poll();
      if (!frozen && interval == null) interval = setInterval(poll, 5000);
    }
  }
  reduced.addEventListener("change", () => {
    if (reduced.matches && !document.hidden) {
      for (const a of document.getAnimations()) {
        if (!(a instanceof CSSAnimation)) a.finish();
      }
    }
  });
  document.addEventListener("visibilitychange", visibility);
  visibility();
})();

// Compare only successful, visible task snapshots. Redraws, event batches
// and changes of broadcast mode must never advance the baseline.
function ApprovalLight(reduced, broadcasting) {
  let previous, active;
  function observe(waiting) {
    if (document.hidden) return;
    const added = previous ? waiting.filter(t => !previous.has(t.id)) : [];
    previous = new Set(waiting.map(t => t.id));
    if (added.length) show(added);
  }
  function dismiss() {
    active?.remove();
    active = null;
  }
  function redact() {
    if (active && broadcasting()) active.querySelector(".panel").textContent = "Approval needed";
  }
  function show(tasks) {
    if (document.hidden) return;
    dismiss();
    const layer = active = document.createElement("div");
    layer.className = "approval";
    const panel = document.createElement("div");
    panel.className = "panel";
    panel.setAttribute("role", "status");
    layer.append(panel);
    if (broadcasting()) redact();
    else {
      const label = document.createElement("b");
      label.textContent = tasks.length > 1 ? `${tasks.length} tasks need your approval` : `${tasks[0].id} needs your approval`;
      const title = document.createElement("span");
      title.textContent = tasks.length > 1 ? tasks.map(t => t.id).join(", ") : tasks[0].title;
      title.title = title.textContent;
      title.className = "truncate";
      panel.append(label, title);
    }
    document.body.append(layer);
    const closed = reduced.matches ? {opacity:0} : {opacity:0, transform:"scale(.3,.43)"};
    const open = reduced.matches ? {opacity:1} : {opacity:1, transform:"none"};
    const animation = panel.animate([
      {...closed, easing:"cubic-bezier(.16,1,.3,1)"}, {...open, offset:.08},
      {...open, offset:.95, easing:"ease-in"}, closed
    ], {duration:8000});
    animation.onfinish = () => { if (layer === active) dismiss(); };
    if (reduced.matches) return;

    const flash = document.createElement("div");
    flash.className = "flash";
    flash.innerHTML = '<i class="dim"></i><i class="wave"></i><i class="wave"></i>';
    layer.prepend(flash);
    flash.querySelector(".dim").animate({opacity:[0,.35,0]}, {duration:2200});
    flash.querySelectorAll(".wave").forEach((wave, i) => {
      const sweep = wave.animate([
        {transform:"translateY(-50%) scale(.2)", opacity:0},
        {opacity:i ? .45 : 1, offset:.14},
        {transform:"translateY(-50%) scale(4)", opacity:0}
      ], {delay:140 + i * 240, duration:2200});
      if (i === 1) sweep.onfinish = () => flash.remove();
    });
  }
  return {observe, show, redact, dismiss};
}
