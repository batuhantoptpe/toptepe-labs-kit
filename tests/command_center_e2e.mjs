// Run with Node 22+ on the Mac. CHROME_BIN may point to another Chrome binary.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {fileURLToPath} from "node:url";

const tests = fileURLToPath(new URL(".", import.meta.url));
const root = join(tests, "..");
const home = mkdtempSync(join(tests, ".cc-e2e-"));
const out = join(home, "screenshots");
const profile = join(home, "chrome");
const children = [];
const session = "PrivateSession042";
const actor = "PrivateActor042";
const marker = "PrivateFeed042";
const scenes = ["Today", "Office", "Crew", "Lanes", "Quotas", "Feed", "Radar"];
let origin, debug, socket, call, state;

async function check(label, run) {
  try {
    const detail = await run();
    console.log("PASS", label, detail ?? "");
  } catch (error) {
    process.exitCode = 1;
    console.error("FAIL", label, error.message.replace(/\s+/g, " "));
  }
}

async function until(label, probe, timeout = 10000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    const result = await probe();
    if (result && performance.now() <= end) return result;
    await sleep(100);
  }
  throw Error("Timed out waiting for " + label);
}

async function start(command, args, env) {
  const child = spawn(command, args, {cwd:home, env, stdio:["ignore","pipe","pipe"]});
  children.push(child);
  child.stderr.on("data", chunk => child.diagnostic = String(chunk).slice(-500));
  await once(child, "spawn");
  return child;
}

function alive(child) {
  if (child.exitCode !== null || child.signalCode) {
    throw Error(child.spawnfile + " exited " + (child.diagnostic || child.signalCode || child.exitCode));
  }
}

async function json(url, method = "GET") {
  const response = await fetch(url, {method, signal:AbortSignal.timeout(5000)});
  assert.ok(response.ok, url + " returned " + response.status);
  return response.json();
}

async function server() {
  writeFileSync(join(home, ".gitignore"), "*\n");
  mkdirSync(out);
  // Only copy board inputs. Materialize links so appends stay in this run's copy.
  mkdirSync(join(home, "board"));
  for (const file of ["tasks", "events.jsonl"]) {
    cpSync(join(root, "board", file), join(home, "board", file), {recursive:true, dereference:true});
  }
  cpSync(join(root, "tl"), join(home, "tl"), {dereference:true});
  // Supply an identifiable private session even on a Mac with no agents running.
  writeFileSync(join(home, "claude"), `#!/bin/sh
printf '%s\\n' '[{"name":"${session}","kind":"interactive","cwd":"/PrivateProject042","status":"busy","startedAt":1797935117150}]'
`, {mode:0o700});
  const child = await start("python3", ["-B", join(root, "command-center/server.py")], {
    ...process.env, TL_HOME:home, CC_PORT:"0", PATH:home + ":" + process.env.PATH,
    CODEX_HOME:join(tests, "fixtures/codex-home"),
    TL_CLAUDE_USAGE_FILE:join(tests, "fixtures/claude-usage.jsonl"),
    TL_AGY_USAGE_FILE:join(tests, "fixtures/agy-usage.json")
  });
  let stdout = "";
  child.stdout.on("data", chunk => stdout += chunk);
  origin = await until("server port", () => {
    alive(child);
    return stdout.match(/^http:\/\/127\.0\.0\.1:\d+(?=\/)/)?.[0];
  });
  state = await until("board and providers", async () => {
    const snapshot = await json(origin + "/api/state");
    return !snapshot.pending && snapshot;
  });
  assert.ok(state.tasks.length && state.events.length && !state.error, JSON.stringify(state.error));
  assert.equal(state.sessions[0]?.name, session);
}

async function connect(url) {
  socket = new WebSocket(url);
  const pending = new Map();
  let serial = 0;
  socket.onmessage = ({data}) => {
    const {id, result, error} = JSON.parse(data);
    pending.get(id)?.(error?.message, result);
  };
  socket.onclose = () => {
    for (const finish of pending.values()) finish("Chrome disconnected");
  };
  await once(socket, "open", {signal:AbortSignal.timeout(5000)});
  return (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial;
    const timer = setTimeout(() => finish("timeout"), 20000);
    function finish(error, result) {
      clearTimeout(timer);
      pending.delete(id);
      if (error) reject(Error(method + " " + error));
      else resolve(result);
    }
    pending.set(id, finish);
    socket.send(JSON.stringify({id, method, params}));
  });
}

async function chrome() {
  const binary = process.env.CHROME_BIN || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const child = await start(binary, [
    "--headless=new", "--remote-debugging-port=0", "--user-data-dir=" + profile,
    "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "about:blank"
  ], process.env);
  child.stdout.resume();
  const port = await until("Chrome debugging port", () => {
    alive(child);
    try {
      return Number(readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }, 20000);
  debug = "http://127.0.0.1:" + port;
  const page = await until("Chrome tab", async () =>
    (await json(debug + "/json/list")).find(t => t.type === "page"));
  call = await connect(page.webSocketDebuggerUrl);
}

async function evaluate(expression) {
  const {result, exceptionDetails} = await call("Runtime.evaluate", {expression, returnByValue:true});
  if (exceptionDetails) throw Error(result.description || exceptionDetails.text);
  return result.value;
}

async function open(path, width = 1920, height = 1080) {
  await call("Page.bringToFront");
  await call("Emulation.setDeviceMetricsOverride", {width, height, deviceScaleFactor:1, mobile:false});
  const url = new URL(path, origin);
  const scene = Number(url.searchParams.get("scene") || 1);
  const selector = url.pathname === "/tv" ? `#stage[aria-label="${scenes[scene-1]}"] section` : "#feed ol li";
  const {errorText} = await call("Page.navigate", {url:url.href});
  assert.ok(!errorText, errorText);
  await until(path, () => evaluate(`location.href === ${JSON.stringify(url.href)} &&
    document.readyState === "complete" && !document.hidden &&
    document.fonts.status === "loaded" && !!document.querySelector('${selector}')`));
}

async function screenshots() {
  for (const [width,height] of [[1440,900], [1920,1080], [3840,2160]]) {
    for (let i = 0; i <= scenes.length; i++) {
      const path = i ? "/tv?scene=" + i : "/";
      await check(`${path} ${width}x${height}`, async () => {
        await open(path, width, height);
        const {data} = await call("Page.captureScreenshot", {format:"png"});
        const png = Buffer.from(data, "base64");
        assert.equal(png.readUInt32BE(16), width);
        assert.equal(png.readUInt32BE(20), height);
        writeFileSync(join(out, (i ? "tv-" + i : "overview") + "-" + width + ".png"), png);
      });
    }
  }
}

async function cpu(hidden) {
  await open(hidden ? "/tv" : "/");
  await call("Performance.enable");
  // A foreground tab triggers real visibilitychange without freezing the renderer.
  if (hidden) await json(debug + "/json/new?about:blank", "PUT");
  await until("visibility", () => evaluate("document.hidden === " + hidden));
  await sleep(2000);
  async function sample() {
    assert.equal(await evaluate("document.hidden"), hidden);
    const {metrics} = await call("Performance.getMetrics");
    return Object.fromEntries(metrics.map(m => [m.name, m.value]));
  }
  const before = await sample();
  await sleep(60100);
  const after = await sample();
  await call("Performance.disable");
  const seconds = after.Timestamp - before.Timestamp;
  const percent = 100 * (after.TaskDuration - before.TaskDuration) / seconds;
  const detail = `${percent.toFixed(3)}% over ${seconds.toFixed(2)}s`;
  assert.ok(seconds >= 60 && percent >= 0 && percent <= 3, detail + " (limit 3%)");
  return detail;
}

async function live() {
  await open("/");
  const ts = new Date(Math.max(Date.now(), Date.parse(state.events.at(-1).ts) + 1)).toISOString();
  const row = {ts, actor, task:state.tasks.at(-1).id, type:"log", msg:marker};
  const start = performance.now();
  appendFileSync(join(home, "board/events.jsonl"), JSON.stringify(row) + "\n");
  await until("new feed row", () => evaluate(
    `document.querySelector("#feed ol").innerText.includes("${marker}")`), 10000 - (performance.now() - start));
  return Math.round(performance.now() - start) + "ms";
}

async function navigation() {
  const shown = () => evaluate(`document.getElementById("stage").getAttribute("aria-label")`);
  const click = async selector => {
    const [x, y] = await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)})
      .getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await call("Input.dispatchMouseEvent", {type, x, y, button:"left", clickCount:1});
    }
  };
  const press = async key => {
    for (const type of ["keyDown", "keyUp"]) await call("Input.dispatchKeyEvent", {type, key, code:key});
  };
  const full = async () => {
    for (const [on, label] of [[true, "Exit full screen"], [false, "Full screen"]]) {
      await click("#full");
      await until(label, () => evaluate(`!!document.fullscreenElement === ${on} && document.getElementById("full").textContent === "${label}"`));
    }
  };
  await open("/");
  await full();
  await click('a[href="/tv"]');
  await until("TV from the overview", () => evaluate(`location.pathname === "/tv" && !!document.querySelector("#stage[aria-label]")`));
  await full();
  // Backwards as well, and through the office, which covers the page while it is up.
  for (const name of ["Lanes", "Office", "Crew", "Radar", "Today"]) {
    await click(`#sequence li:nth-child(${scenes.indexOf(name) + 1}) button`);
    await until(name + " by click", async () => await shown() === name);
  }
  await press("ArrowLeft");
  await until("Radar by key", async () => await shown() === "Radar");
  await press("ArrowRight");
  await press("ArrowRight");
  await until("Office by two quick keys", async () => await shown() === "Office");
  await click(`#sequence li:nth-child(${scenes.indexOf("Quotas") + 1}) button`);
  await until("Quotas by click", async () => await shown() === "Quotas");
  await sleep(14000);
  assert.equal(await shown(), "Quotas", "A picked scene must outlast the 12-second rotation");
  await click('.context a');
  await until("overview from the TV", () => evaluate(`location.pathname === "/" && !!document.querySelector("#feed ol li")`));
}

async function broadcast(path) {
  await open(path);
  // Include hidden nodes and attributes such as title and aria-label.
  const text = await evaluate(`[document.documentElement.textContent,
    ...Array.from(document.querySelectorAll("*")).flatMap(el =>
      Array.from(el.attributes, a => a.value))].join("\\n")`);
  // Fixed roles and labels of the screens; "owner" and "local" stand for the owner and the place here.
  const allowed = new Set(["owner","local","ceo","jarvis","tl","claude","codex","gemini","agy claude",
    "antigravity claude","antigravity gemini", ...state.workers]);
  const names = [state.boss, state.owner, state.zone,
    ...state.sessions.flatMap(s => [s.name, s.project]), actor, marker,
    ...state.events.map(e => e.actor), ...state.tasks.map(t => t.worker)];
  const privateValues = [...state.tasks.map(t => t.title),
    ...names.filter(name => name && !allowed.has(name.toLowerCase()))];
  const normalize = s => s.replace(/\s+/g, " ").trim().toLowerCase();
  const dom = normalize(text);
  const leak = privateValues.findIndex(value => dom.includes(normalize(value)));
  assert.equal(leak, -1, "Private value #" + leak + " found in DOM");
  // Only the overview, Today and Crew show task titles.
  if (!/scene=[24567]$/.test(path)) assert.ok(dom.includes("private task"), "Missing redacted tasks");
}

try {
  await check("server and isolated board", server);
  if (!process.exitCode) await check("headless Chrome", chrome);
  if (!process.exitCode) {
    await screenshots();
    await check("idle overview CPU", () => cpu(false));
    await check("hidden TV CPU", () => cpu(true));
    await check("live feed within 10s", live);
    await check("scenes by click and key", navigation);
    for (const path of ["/?broadcast=1", ...scenes.map((_, i) => "/tv?broadcast=1&scene=" + (i + 1))]) {
      await check("broadcast " + path, () => broadcast(path));
    }
  }
} finally {
  socket?.close();
  for (const child of children.reverse()) child.kill();
  console.log("Screenshots:", out);
}
