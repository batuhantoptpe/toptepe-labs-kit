// Exercise the HTML generators offline, including text that only appears in
// tooltips. The browser checks cover layout, animation and live DOM updates.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";

const read = file => readFileSync(new URL("../command-center/" + file, import.meta.url), "utf8");
const sample = JSON.parse(readFileSync(new URL("fixtures/sample.json", import.meta.url), "utf8"));
const stage = {setAttribute() {}};
const sequence = {children:[]};
const indicator = {style:{}, firstElementChild:{style:{}}};
const document = {
  getElementById: id => ({stage, sequence, body:{}})[id],
  querySelector: selector => selector === ".indicator" && indicator
};
const context = vm.createContext({document});
for (const name of ["shared", "aurora", "tv"]) vm.runInContext(read("app/" + name + ".js"), context);
const {Board, Aurora, Television} = vm.runInContext("({Board, Aurora, Television})", context);

function render(state, broadcast = false) {
  const view = Board.view(state, broadcast);
  const parts = {};
  const put = (selector, html) => { parts[selector] = html; };
  const aurora = Aurora(view, put);
  aurora.overview();
  const scenes = [];
  for (let i = 1; i <= 6; i++) {
    const tv = Television(put, {matches:false}, i);
    assert.equal(tv.frozen, true);
    tv.update(view, aurora);
    scenes.push(parts["#head"] + parts["#body"]);
  }
  return {parts, scenes, html:[...Object.values(parts), ...scenes].join("\n")};
}

test("Aurora shows live board progress, quota windows and all six frozen scenes", () => {
  const {parts, scenes} = render(sample);
  assert.match(parts["#board"], /6 of 6/);
  assert.match(parts["#lanes"], /Weekly, 30% used, cap 50%/);
  assert.match(parts["#lanes"], /Five hours, Reset since last reading, cap 60%/);
  assert.match(parts["#feed"], /Accepted Lantern Walk/);
  ["Nothing needs", "Chain of command", "Last 24 hours", "Quota use", "Event feed", "Repository radar"]
    .forEach((title,i) => assert.ok(scenes[i].includes(title)));
});

test("empty board and missing providers need no sample tasks or quota readings", () => {
  const {html} = render({...sample, tasks:[], events:[], sessions:[], quota:{}});
  assert.doesNotMatch(html, /undefined|NaN|Infinity|null%|Lantern|T004/);
  assert.match(html, /quota unavailable/);
  assert.match(html, /0 open sessions/);
});

test("live data is escaped and broadcast removes private text from every view", () => {
  const state = structuredClone(sample);
  const secret = `ClientName <img src=x> "PersonName"`;
  state.tasks.push({id:"T900", title:secret, model:secret, worker:secret, status:"proposed"});
  state.tasks.push({id:"T901", title:secret, kind:secret, worker:"codex", status:"done",
    started:"2030-01-06T21:55:00+00:00", finished:state.snapshot});
  state.events.push({ts:state.snapshot, task:"T900", actor:secret, type:"log", msg:secret});
  state.sessions.push({name:secret, project:secret, state:"blocked"});
  const normal = render(state);
  assert.match(normal.parts["#decision"], /1 task needs your decision/);
  assert.match(normal.parts["#feed"], /ClientName &lt;img/);
  assert.doesNotMatch(normal.html, /<img/);
  const {html} = render(state, true);
  assert.doesNotMatch(html, /ClientName|PersonName|Lantern|harbour/i);
  assert.match(html, /Private task/);
  assert.match(html, /Antigravity Gemini/);
  assert.match(html, /2 blocked/);
});

test("owner, time zone and caps come from the server, with a fallback while an older server runs", () => {
  const event = {ts:sample.snapshot, actor:"sam", task:"T004", type:"set", msg:"status, cost, finished, result"};
  const tasks = [...sample.tasks.map(t => t.id === "T004" ? {...t, result:"Accepted by Sam-O'Lee 2026: Harbour"} : t),
    {id:"T900", title:"Plan", status:"review", reviewer:"sam"}];
  const {html, parts, scenes} = render({...sample, tasks, events:[event], owner:"sam", boss:"Sam-O'Lee", zone:"Oslo",
    caps:{...sample.caps, codex:{weekly:55}}});
  assert.match(parts["#reporting"], /<strong>Sam-O&#39;Lee<\/strong><span>Boss/);
  assert.match(parts["#feed"], /Sam-O&#39;Lee<\/b>.*Accepted Harbour/);
  assert.match(parts["#decision"], /1 task needs your decision/);
  assert.match(scenes[2], /worker runs, Oslo time/);
  assert.match(html, /Weekly, 30% used, cap 55%/);
  assert.match(html, /Codex keeps 45% in reserve/);
  const all = render({...sample, caps:{codex:{weekly:100}}});
  assert.doesNotMatch(all.html, /in reserve/);
  const {caps, owner, zone, ...older} = sample;
  assert.match(render(older).parts["#lanes"], /Weekly, 30% used, cap \d+%.*Five hours, Reset since last reading/);
  assert.match(render(older).parts["#feed"], /Accepted Lantern Walk/);
});

test("broadcast hides the owner's name, id and place in every view and in the office", () => {
  const events = [{ts:"2030-01-08T11:59:00+00:00", actor:"quentin", task:"T900", type:"run", msg:"start"}];
  const state = boardOf([{id:"T900", worker:"quentin", status:"review", reviewer:"quentin"}],
    {events, owner:"quentin", boss:"Quentin-O'Lee", zone:"Oslo"});
  const o = office();
  o.scene.play();
  o.show(state);
  assert.match(o.text(), /Quentin-O&#39;Lee.*T900 needs you/);
  o.scene.leave();
  assert.doesNotMatch(o.text(), /Quentin/);
  o.show(state, true);
  assert.match(o.text(), /OwnerT900 needs you/);
  assert.match(render(state).html, /Quentin-O&#39;Lee[^]*Oslo time/);
  const {html, scenes} = render(state, true);
  assert.doesNotMatch(o.made.map(el => el.innerHTML).join() + html, /quentin|O&#39;Lee|Oslo/i);
  assert.match(scenes[2], /worker runs, local time/);
  assert.match(scenes[4], /data-actor="boss"><i><\/i>Owner</);
});

test("lanes use individual attempts and stop at run end even during review", () => {
  const state = {...sample, snapshot:"2030-01-07T12:00:00+00:00",
    tasks:[{id:"T900", title:"Client", worker:"codex", status:"review",
      started:"2030-01-06T14:00:00+00:00", finished:"2030-01-07T11:00:00+00:00"}],
    runs:[{task:"T900", worker:"agy-gemini", start:"2030-01-06T18:00:00+00:00", end:"2030-01-06T21:00:00+00:00"},
      {task:"T900", worker:"codex", start:"2030-01-07T06:00:00+00:00", end:null}]};
  const {parts, scenes} = render(state);
  for (const lanes of [parts["#lanes"], scenes[2]]) {
    assert.equal(lanes.match(/class="run /g).length, 2);
    assert.match(lanes, /18:00–21:00" style="left:25%;width:12.5%/);
    assert.match(lanes, /run active grow".*06:00–now" style="left:75%;width:25%/);
  }
  assert.doesNotMatch(render(state, true).html, /Client/);
  assert.doesNotMatch(render({...state, runs:[]}).parts["#lanes"], /class="run /);
});

test("worker activity uses the latest task or run end and dates earlier days", () => {
  const state = {...sample, snapshot:"2030-01-08T15:00:00+00:00", quota:{codex:{status:"ok"}},
    tasks:[
      {id:"T701", worker:"codex", title:"Previous task", status:"done", finished:"2030-01-07T17:30:00+00:00"},
      {id:"T702", worker:"codex", title:"Second task", status:"review"}
    ],
    runs:[
      {task:"T702", worker:"codex", start:"2030-01-08T14:04:00+00:00", end:"2030-01-08T14:05:00+00:00"},
      {task:"T701", worker:"codex", start:"2030-01-07T17:00:00+00:00", end:"2030-01-07T17:10:00+00:00"}
    ]};
  for (const broadcast of [false, true]) {
    const {parts, scenes} = render(state, broadcast);
    for (const html of [parts["#lanes"], scenes[1], scenes[3]]) assert.match(html, /Idle since 14:05/);
    assert.match(scenes[1], /Last T702 at 14:05/);
    assert.match(scenes[1], broadcast ? />Private task</ : />Second task</);
    if (broadcast) assert.doesNotMatch(scenes[1], /Second task/);
  }
  const previous = render({...state, runs:state.runs.slice(1)});
  for (const html of [previous.parts["#lanes"], previous.scenes[1], previous.scenes[3]]) {
    assert.match(html, /Idle since Mon 17:30/);
  }
  assert.match(previous.scenes[1], /Last T701 at Mon 17:30/);
  const tomorrow = render({...state, snapshot:"2030-01-09T00:01:00+00:00"});
  assert.match(tomorrow.scenes[1], /Last T702 at Tue 14:05/);
});

test("pending providers leave the board visible", () => {
  const {parts, html} = render({...sample, sessions:[], quota:{}, pending:{sessions:true, quota:true}});
  assert.match(parts["#board"], /6 of 6/);
  assert.match(html, /Loading sessions/);
  assert.match(html, /Loading quota/);
  assert.doesNotMatch(html, /0 open sessions|quota unavailable/);
});

test("long titles retain escaped tooltips, and only children get progress blocks", () => {
  const title = 'Private "project" <proposal> ' + "x".repeat(250);
  const tasks = Array.from({length:50}, (_,i) => ({id:"T" + (100+i), title, status:"proposed"}));
  const state = {...sample, tasks};
  const {parts, scenes} = render(state);
  for (const html of [parts["#board"], parts["#decision"], scenes[0]]) {
    assert.ok(html.includes('title="Private &quot;project&quot; &lt;proposal&gt; ' + "x".repeat(250) + '"'));
    assert.match(html, /class="truncate"/);
  }
  assert.match(parts["#decision"], /50 tasks need your decision/);
  assert.doesNotMatch(render(state,true).html, /project|proposal|x{250}/);
  const pilot = render(sample);
  for (const html of [pilot.parts["#board"], pilot.scenes[0]]) {
    const row = html.match(/<li [^>]*>.*?6 of 6.*?<\/li>/)[0];
    assert.equal(row.match(/<i class="done">/g).length, 6);
  }
});

test("unknown and full windows, overlapping forecasts and missing sessions", () => {
  const state = structuredClone(sample);
  delete state.sessions;
  const week = state.quota.codex.windows.find(w => w.name === "weekly");
  week.used_percent = null;
  const missing = render(state);
  assert.match(missing.html, /Sessions unavailable/);
  for (const html of [missing.parts["#lanes"], missing.scenes[3]]) {
    assert.match(html, /Weekly, Unavailable, cap 50%/);
    assert.doesNotMatch(html, /undefined|NaN|Infinity|null%|data-count="null"/);
  }
  week.used_percent = 100;
  assert.match(render(state).scenes[3], /class="fill grow-y over" style="height:100%"/);
  state.quota.codex.data_time = "2030-01-06T00:00:00Z";
  week.resets_at = "2030-01-09T12:00:00Z";
  week.used_percent = 25;
  assert.match(render(state).scenes[3], /class="c up".*class="f down"/);
  week.used_percent = 26;
  assert.match(render(state).scenes[3], /class="c down".*class="f".*52%/);
});

test("a running worker has a glyph and extends to now before its run event arrives", () => {
  const state = {...sample, snapshot:"2030-01-07T12:00:00+00:00", runs:[],
    tasks:[{id:"T500", title:"Live", status:"running", worker:"codex", started:"2030-01-07T00:00:00+00:00"}]};
  const {parts, scenes} = render(state);
  for (const html of [parts["#lanes"], scenes[2]]) {
    assert.match(html, /glyph running/);
    assert.match(html, /run active grow".*00:00–now" style="left:50%;width:50%/);
  }
});

test("open runs count before the card catches up but stop counting at a final status", () => {
  const run = {task:"T500", worker:"codex", start:"2030-01-07T00:00:00+00:00", end:null};
  const previous = {...run, start:"2030-01-06T22:00:00+00:00", end:"2030-01-06T23:00:00+00:00"};
  for (const status of ["approved", "fix", "done", "failed", "cancelled"]) {
    const state = {...sample, snapshot:"2030-01-07T12:00:00+00:00", runs:[previous, run],
      tasks:[{id:"T500", title:"Task", worker:"codex", status}]};
    const {parts, scenes} = render(state);
    const active = status === "approved" || status === "fix";
    assert.equal(parts["#lanes"].includes("Running T500"), active, status);
    for (const lanes of [parts["#lanes"], scenes[2]]) {
      assert.equal(lanes.includes("run active grow"), active, status);
      assert.match(lanes, /22:00–23:00/);
    }
    for (const board of [parts["#board"], scenes[0]]) {
      if (status === "fix") assert.match(board, />Needs fix</);
      if (status === "cancelled") assert.match(board, />Cancelled</);
    }
  }
});

// Run the live controller with a hidden document so it cannot start a fetch
// or timer. Record the real panel text and animation requests.
function lights(calm = false, path = "/") {
  const shown = [], animations = [];
  class Element {
    children = [];
    append(...nodes) { this.children.push(...nodes); }
    prepend(node) { this.children.unshift(node); }
    remove() { this.removed = true; }
    setAttribute() {}
    set textContent(text) { this.children = []; this.text = text; }
    get textContent() { return this.text || this.children.map(c => c.textContent).join(" "); }
    querySelector(selector) { return this.children.find(c => "." + c.className === selector); }
    querySelectorAll(selector) { return this.children.filter(c => "." + c.className === selector); }
    set innerHTML(html) {
      for (const [,name] of html.matchAll(/class="(\w+)"/g)) this.append(Object.assign(new Element(), {className:name}));
    }
    animate(frames, options) {
      const animation = {frames, options, target:this};
      animations.push(animation);
      return animation;
    }
  }
  const page = new URL(path, "http://localhost");
  const tv = page.pathname === "/tv";
  const html = read(tv ? "app/tv.html" : "app/index.html");
  const link = new URL(html.match(/<a href="([^"]+)"/)[1], page);
  const hooks = {};
  const doc = {
    hidden:true, addEventListener:(name, fn) => hooks[name] = fn, getAnimations:() => [], createElement:() => new Element(),
    querySelector:() => link,
    getElementById:() => ({addEventListener() {}}),
    body:{classList:{contains:name => tv && name === "tv", toggle() {}}, insertAdjacentHTML() {}, append:el => shown.push(el)}
  };
  const env = vm.createContext({document:doc, location:page, URLSearchParams, clearInterval, clearTimeout,
    history:{replaceState(_, title, url) { page.href = new URL(url, page); }},
    Television:() => ({pause() {}}), Block() {}, Lodge:{},
    window:{addEventListener:(name, fn) => hooks[name] = fn}, matchMedia:() => ({matches:calm, addEventListener() {}})});
  for (const name of ["aurora", "live"]) vm.runInContext(read("app/" + name + ".js"), env);
  doc.hidden = false;
  let broadcast = false;
  const approval = env.ApprovalLight({matches:calm}, () => broadcast);
  return {approval, doc, shown, animations, hooks, page, link, redact() { broadcast = true; approval.redact(); }};
}

test("without session storage broadcast follows both view links and the B key", () => {
  const overview = lights(false, "/?broadcast=1");
  assert.equal(overview.link.pathname + overview.link.search, "/tv?broadcast=1");
  const tv = lights(false, overview.link.href);
  assert.equal(tv.link.pathname + tv.link.search, "/?broadcast=1");
  tv.hooks.keydown({key:"b"});
  assert.equal(tv.link.search, "?broadcast=0");
  assert.equal(tv.page.search, "?broadcast=0");
  const plain = lights(false, "/tv?scene=2#office");
  plain.hooks.keydown({key:"b"});
  assert.equal(plain.link.search, "?broadcast=1");
  assert.equal(plain.page.search + plain.page.hash, "?scene=2&broadcast=1#office");
});

test("approval fires once per new wait, never on load, batches arrivals and ignores hidden changes", () => {
  const {approval, doc, shown, animations} = lights();
  const a = {id:"T001", title:"First"}, b = {id:"T002", title:"Second"};
  approval.observe([a]);
  approval.observe([a]);
  assert.equal(shown.length, 0);
  approval.observe([a,b]);
  approval.observe([b,a]);
  assert.equal(shown.length, 1);
  assert.match(shown[0].textContent, /T002 needs your approval Second/);
  assert.equal(animations.filter(a => a.options.duration === 2200 && a.target.className === "wave").length, 2);
  animations.find(a => a.options.duration === 8000).onfinish();
  assert.ok(shown[0].removed);
  approval.observe([]);
  doc.hidden = true;
  approval.observe([a,b]);
  assert.equal(shown.length, 1);
  doc.hidden = false;
  approval.observe([a,b]);
  approval.observe([a,b]);
  assert.equal(shown.length, 2);
  assert.match(shown[1].textContent, /2 tasks need your approval/);
});

test("broadcast redacts the active and future approval panels, reduced motion only fades", () => {
  const {approval, shown, animations, hooks, redact} = lights(true);
  const task = {id:"T000", title:"Private test"};
  hooks["approval-test"]({detail:task});
  assert.match(shown[0].textContent, /Private test/);
  approval.observe([]);
  approval.observe([task]);
  assert.match(shown[1].textContent, /Private test/);
  redact();
  assert.equal(shown[1].textContent, "Approval needed");
  approval.observe([]);
  approval.observe([task]);
  assert.equal(shown[2].textContent, "Approval needed");
  assert.equal(animations.length, 3);
  for (const {frames} of animations) assert.ok(frames.every(f => "opacity" in f && !("transform" in f)));
});

test("a measured list reserves room for the exact remaining task count", () => {
  const children = Array.from({length:50}, () => ({
    getBoundingClientRect:() => ({height:32}),
    remove() { children.splice(children.indexOf(this), 1); }
  }));
  const list = {
    children, firstElementChild:children[0],
    getBoundingClientRect:() => ({height:180}),
    append(node) { children.push(node); }
  };
  const env = vm.createContext({
    document:{
      querySelector:() => list,
      createElement:() => ({
        get previousElementSibling() { return children.at(-2); },
        getBoundingClientRect:() => ({height:20})
      })
    },
    getComputedStyle:() => ({rowGap:"8px"})
  });
  vm.runInContext(read("app/aurora.js"), env);
  env.fitRows("#board ol");
  assert.equal(children.length, 5);
  assert.equal(children.at(-1).textContent, "46 more");
});

// The office world against a graphics card that accepts everything, so odd boards run through the real scene code.
function office() {
  let drawnBlocks = 0;
  // Every box is 16 numbers: three rows of its matrix, then colour. The pile's blocks are the only .68 cubes.
  const bufferData = (_, data) => {
    if (data.length < 800 || data.length % 16) return;  // glass and ice are drawn from a short list of their own
    let blocks = 0;
    for (let i = 0; i < data.length; i += 16) if ([0, 5, 10].every(k => Math.abs(data[i + k] - .68) < 1e-5)) blocks++;
    drawnBlocks = blocks;
  };
  const gl = new Proxy({}, {get: (_, name) => name === "bufferData" ? bufferData : /^[A-Z]/.test(name) ? 1 : name === "getProgramParameter" ? () => 0 : () => ({})});
  const made = [];
  const element = () => {
    const el = {style:{}, hidden:false, className:"", offsetWidth:200, offsetHeight:80, clientWidth:1920, clientHeight:1080,
      classList:{toggle() {}}, addEventListener() {}, getContext:() => gl, append() {}, remove() { made.splice(made.indexOf(el), 1); },
      insertAdjacentHTML(_, html) {
        el.lastElementChild = Object.assign(element(), {innerHTML:html, className:html.match(/class="([^"]*)/)[1]});
        made.push(el.lastElementChild);
      },
      set innerHTML(html) { el.html = html; el.textContent = html.replace(/<[^>]*>/g, ""); el.firstChild = {set textContent(t) { el.textContent = t; }}; },
      get innerHTML() { return el.html; },
      querySelector:() => ({set textContent(t) { el.textContent = t; }})};
    return el;
  };
  let tick;
  const reduced = {matches:false, addEventListener(_, fn) { reduced.changed = fn; }};
  const env = vm.createContext({document:{createElement:element, hidden:false}, devicePixelRatio:1, addEventListener() {},
    requestAnimationFrame(fn) { tick = fn; return 1; }, cancelAnimationFrame() { tick = null; }});
  for (const name of ["shared", "block", "lodge"]) vm.runInContext(read("app/" + name + ".js"), env);
  const scene = vm.runInContext("(host, options) => Block(Lodge, host, options)", env)(element(), {reduced});
  let ms = 1000;
  return {scene, reduced, made, pile:() => drawnBlocks, text:() => made.map(el => el.textContent).join("|"),
    show(state, broadcast = false) { const T = Board.view(state, broadcast); scene.draw(T, Aurora(T, () => {})); },
    run(seconds) { for (let i = 0; i < seconds * 10 && tick; i++) { const fn = tick; tick = null; fn(ms += 100); } return !!tick; }};
}
const boardOf = (tasks, more = {}) => ({...sample, snapshot:"2030-01-08T12:00:00+00:00", runs:[], events:[],
  tasks:tasks.map(t => ({title:"Secret", finished:t.status === "done" ? "2030-01-08T11:00:00+00:00" : null, ...t})), ...more});

test("the office takes any board and keeps every task number visible", () => {
  const {scene, show, run, made} = office();
  scene.play();
  show(boardOf([{id:"T1", worker:"constructor", status:"running"}, {id:"T2", worker:"__proto__", status:"fix"},
    {id:"T3", worker:"owner", status:"running"}, {id:"T4", worker:"codex", status:"running"}, {id:"T5", status:"proposed"}]));
  run(1);
  const chip = id => made.find(el => el.className.startsWith("chip") && el.textContent.startsWith(id));
  assert.equal(chip("T1").textContent, "T1 +1");
  assert.equal(chip("T3").style.opacity, 1);
  assert.equal(chip("T4").style.opacity, 0);
  show(boardOf([], {quota:{}}));
  run(1);
});

test("a chat works at Claude's desk, and a finished one waits on the owner's desk", () => {
  const chat = (status, finished = null, more = {}) => ({name:"Tax <b>2030</b>", kind:"interactive", state:null, project:"home", status, started:"1893456000000", finished, ...more});
  const at = (...sessions) => boardOf([], {sessions});
  const o = office(), chip = () => o.made.find(el => el.className.startsWith("chip"));
  o.scene.play();
  o.show(at(chat("idle"), chat("busy", null, {kind:"background", started:"1"}))); o.run(1);
  assert.equal(chip(), undefined, "an idle chat and a background job are not on stage");
  assert.match(o.text(), /ClaudeIdle/);
  o.show(at(chat("busy"))); o.run(20);
  assert.match(o.text(), /Claude1 chat\|/);
  assert.equal(chip().style.opacity, 0, "the name board already says it");
  o.show(at(chat("idle", "2030-01-08T12:00:00+00:00"))); o.run(2);
  assert.equal(chip().style.opacity, 1);
  assert.match(chip().innerHTML, /<b>Tax &lt;b&gt;2030&lt;\/b&gt;<\/b>/);
  o.run(20);
  assert.match(chip().className, /ready/);
  assert.match(o.text(), /ClaudeIdle.*Owner1 chat finished/);
  o.show(at(chat("idle", "2030-01-08T12:00:00+00:00")), true);
  assert.equal(chip().textContent, "Chat", "broadcast mode takes the name off a cube that is already there, at once");
  o.show(at(chat("idle", "2030-01-08T12:00:00+00:00"))); o.run(.2);
  assert.match(chip().textContent, /Tax/);
  o.scene.leave();
  assert.equal(chip().textContent, "", "another scene, and the name is gone");
  o.scene.play(); o.run(.2);
  assert.doesNotMatch(chip().textContent, /Tax/, "it comes back only with the next draw");
  o.show(at(chat("idle"))); o.run(1);
  assert.equal(chip(), undefined);
  const hidden = office();
  hidden.scene.play();
  hidden.show(at(chat("waiting")), true); hidden.run(1);
  assert.equal(hidden.made.find(el => el.className.startsWith("chip")).textContent, "Chat");
  assert.doesNotMatch(hidden.made.map(el => el.innerHTML).join(), /Tax/);
  assert.match(render(at(chat("busy"), chat("busy", null, {started:"2"}))).html, /Working in 2 chats/);
});

test("finished tasks reach the pile one by one, others leave, and nothing survives midnight or a still picture", () => {
  const ids = Array.from({length:40}, (_, i) => "T" + (100 + i));
  const chips = o => o.made.filter(el => el.className.startsWith("chip")).length;
  const o = office();
  o.scene.play();
  o.show(boardOf(ids.map(id => ({id, worker:"codex", status:"review"}))));
  o.run(1);
  const done = boardOf(ids.map((id, i) => ({id, worker:"codex", status:i < 5 ? "failed" : "done"})));
  o.show(done);
  assert.equal(chips(o), 35);
  o.run(3);
  const places = o.made.filter(el => el.className.startsWith("chip")).map(el => el.style.transform);
  assert.ok(new Set(places).size > 4, "tasks travel apart");
  const visible = o.made.filter(el => el.className.startsWith("chip") && el.style.opacity === 1);
  assert.equal(new Set(visible.map(el => el.style.transform)).size, visible.length, "no tag hides another");
  assert.ok(visible.some(el => / \+\d+$/.test(el.textContent)), "those still waiting are counted");
  o.run(40);
  assert.equal(chips(o), 0);
  assert.match(o.text(), /35 done today/);
  assert.equal(o.pile(), 27);
  const more = ids.map(id => ({id, worker:"codex", status:"done"}));
  o.show(boardOf([...more, {id:"T800", worker:"codex", status:"review"}, {id:"T801", worker:"codex", status:"review"}]));
  o.show(boardOf([...more, {id:"T800", worker:"codex", status:"done"}, {id:"T801", worker:"codex", status:"done"}]));
  o.run(.2);
  assert.equal(o.pile(), 27, "a full pile stays full");
  o.run(20);
  o.show(boardOf([{id:"T900", worker:"codex", status:"review"}]));
  o.show(boardOf([{id:"T900", worker:"codex", status:"done"}]));
  assert.equal(chips(o), 1);
  o.show({...boardOf([{id:"T900", worker:"codex", status:"done"}]), snapshot:"2030-01-09T00:00:05+00:00"});
  assert.equal(chips(o), 0);
  assert.match(o.text(), /0 done today/);
  o.show(boardOf([{id:"T901", worker:"codex", status:"review"}]));
  o.show(boardOf([{id:"T901", worker:"codex", status:"done"}]));
  o.reduced.matches = true;
  o.reduced.changed();
  assert.equal(chips(o), 0);
  assert.equal(o.pile(), 1);
});

test("a second group of finished tasks waits for the first to set off", () => {
  const ids = Array.from({length:12}, (_, i) => "T" + (100 + i)), o = office();
  const at = done => boardOf(ids.map((id, i) => ({id, worker:"codex", status:i < done ? "done" : "review"})));
  o.scene.play();
  o.show(at(0)); o.run(1); o.show(at(10)); o.run(4.8); o.show(at(12));
  const close = {};  // a cube may brush past the stack it leaves, but no two tags travel on top of each other
  for (let i = 0; i < 130; i++) {
    o.run(.1);
    const tags = o.made.filter(el => el.className.startsWith("chip") && el.style.opacity === 1)
      .map(el => ({id:el.textContent.slice(0, 4), at:el.style.transform.match(/[\d.]+/g).map(Number)}));
    tags.forEach((a, n) => tags.slice(n + 1).forEach(b => {
      const pair = a.id + b.id;
      close[pair] = Math.hypot(a.at[0] - b.at[0], a.at[1] - b.at[1]) < 30 ? (close[pair] || 0) + 1 : 0;
      assert.ok(close[pair] <= 6, `${pair} overlap for over half a second`);
    }));
  }
});

test("cancelled departures do not hold up the next one", () => {
  const ids = Array.from({length:40}, (_, i) => "T" + (100 + i)), o = office();
  const at = (status, day = "08") => ({...boardOf(ids.map(id => ({id, worker:"codex", status}))), snapshot:`2030-01-${day}T12:00:00+00:00`});
  const chips = () => o.made.filter(el => el.className.startsWith("chip")).length;
  o.scene.play();
  o.show(at("review")); o.run(1); o.show(at("done")); o.run(1); o.show(at("done", "09")); o.run(1);
  assert.equal(chips(), 0);
  const last = status => ({...boardOf([{id:"T900", worker:"codex", status, finished:status === "done" ? "2030-01-09T11:00:00+00:00" : null}]), snapshot:"2030-01-09T12:00:00+00:00"});
  o.show(last("review"));
  for (let i = 0; i < 30; i++) { o.show(last(i % 2 ? "review" : "fix")); o.run(.2); }
  o.show(last("done")); o.run(9);
  assert.equal(chips(), 0, "it arrives within nine seconds");
  const many = i => boardOf(ids.slice(0, 12).map(id => ({id, worker:"codex", status:i % 2 ? "review" : "fix"})));
  for (let i = 0; i < 40; i++) { o.show(many(i)); o.run(4.8); }
  o.show(boardOf([])); o.show(boardOf([{id:"T950", worker:"codex", status:"review"}])); o.show(many(1)); o.run(34);
  o.show(boardOf(ids.slice(0, 12).map(id => ({id, worker:"codex", status:"done"})))); o.run(40);
  assert.equal(chips(), 0, "a restless board never builds up a queue");
});

test("the office draws only while it shows and leaves no private text behind", () => {
  const o = office();
  o.scene.play();
  o.show(boardOf([{id:"T1", worker:"codex", status:"running"}],
    {events:[{ts:"2030-01-08T11:59:00+00:00", actor:"PersonName", task:"T1", type:"run", msg:"start"}]}));
  assert.ok(o.run(1));
  assert.match(o.text(), /PersonName: T1 run started/);
  o.show(boardOf([], {events:[{ts:"2030-01-08T11:59:30+00:00", actor:"tl", task:"T1", type:"log", msg:"x"}]}), true);
  assert.doesNotMatch(o.text(), /PersonName/);
  o.show(boardOf([], {events:[{ts:"2030-01-08T11:59:00+00:00", actor:"PersonName", task:"T1", type:"run", msg:"start"}]}));
  o.scene.leave();
  assert.equal(o.run(1), false);
  assert.doesNotMatch(o.text(), /PersonName|Secret/);
});

test("the radar shows the morning's picks, an empty day and a missing file, never samples", () => {
  const radar = {date:sample.snapshot.slice(0,10), generated_at:sample.snapshot, errors:[],
    items:[{repo:'evil/<img src=x>', url:"https://github.com/evil/x", stars:23703, language:"Rust", what:'<script>alert(1)</script>', fit:"Owner", risk:"-"}],
    releases:[{tool:"Codex", version:"rust-v0.179.0"}]};
  const shown = render({...sample, radar});
  assert.match(shown.scenes[5], /This morning[^]*24k stars, Rust[^]*New versions: Codex v0\.179\.0/);
  assert.doesNotMatch(shown.html, /<img src=x|<script>|sample\/repo|Until Phase/i);
  assert.match(render({...sample, radar:{...radar, date:"2030-01-01"}}).html, /From Tuesday 1 January/);
  const five = render({...sample, radar:{...radar, items:Array(5).fill(radar.items[0])}});
  assert.match(five.scenes[5], /top 4 of 5/);
  assert.match(five.html, /top 3 of 5/);
  assert.match(render({...sample, radar:{...radar, items:[]}}).html, /No pick was worth your time/);
  assert.match(render(sample).html, /The radar has not run yet/);
  for (const odd of ["text", {date:"2026-13-01", items:[]}, {date:"2026-02-30", items:[]}, {date:radar.date, items:[null, 3], releases:{}},
    {date:radar.date}, {date:radar.date, items:[{repo:{toString:null}}, {repo:"a/b", what:{}, language:[]}], releases:[{tool:"X", version:{}}]}])
    assert.doesNotMatch(render({...sample, radar:odd}).html, /undefined|Invalid|NaN|object|2 March/);
  assert.doesNotMatch(render({...sample, radar:{...radar, items:[{...radar.items[0], what:"For private ClientName"}]}}, true).html, /ClientName/);
});
