// The office scene: a small block world in WebGL 2 (no libraries), real 3D, one shadow map. A world (lodge.js) only says
// what stands where; everything that changes comes from the board and the open Claude chats.
"use strict";
const Mat = {  // 3 x 4 matrices, row by row
  id: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0],
  mul(a, b) {
    const o = new Array(12);
    for (let r = 0; r < 12; r += 4) for (let c = 0; c < 4; c++) o[r + c] = a[r] * b[c] + a[r + 1] * b[4 + c] + a[r + 2] * b[8 + c] + (c === 3 ? a[r + 3] : 0);
    return o;
  },
  move: (x, y, z) => [1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, z],
  size: (x, y, z) => [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0],
  rx: a => { const c = Math.cos(a), s = Math.sin(a); return [1, 0, 0, 0, 0, c, -s, 0, 0, s, c, 0]; },
  ry: a => { const c = Math.cos(a), s = Math.sin(a); return [c, 0, s, 0, 0, 1, 0, 0, -s, 0, c, 0]; },
  rz: a => { const c = Math.cos(a), s = Math.sin(a); return [c, -s, 0, 0, s, c, 0, 0, 0, 0, 1, 0]; },
  all: (...m) => m.reduce(Mat.mul),
  point: (m, [x, y, z]) => [0, 4, 8].map(r => m[r] * x + m[r + 1] * y + m[r + 2] * z + m[r + 3])
};
const rgb = hex => [1, 3, 5].map(i => (parseInt(hex.slice(i, i + 2), 16) / 255) ** 2.2);
// Materials: how the fragment shader paints a box.
const PLAIN = 0, GLOW = 1, CODE = 2, GLASS = 3, GROUND = 4, LEAF = 5, MARK = 6, STOP = 7, ICE = 8, BEAM = 9, OFF = 10, WOOD = 11;

// Returns null where WebGL 2 is missing.
function Block(world, office, {still = false, reduced}) {
  const quiet = () => still || reduced.matches;
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2", {antialias: true, alpha: false, powerPreference: "low-power"});
  if (!gl) return null;
  office.append(canvas);
  // The TV runs for days: a graphics reset takes everything on the card with it.
  canvas.addEventListener("webglcontextlost", () => setTimeout(() => location.reload(), 2000));

  // ---------- shaders ----------
  // hash() is based on "Hash without Sine", Copyright (c) 2014 David Hoskins, MIT licence.
  const sky = `
    uniform vec3 uTop, uMid, uLow; uniform vec2 uRes; uniform float uTime, uNight;
    float hash(vec3 p) { p = fract(p * vec3(.1031, .1030, .0973)); p += dot(p, p.yxz + 33.33); return fract((p.x + p.y) * p.z); }
    vec3 skyAt(vec2 f) {
      vec2 u = floor(f / uRes.x * 160.) / 160.; u.y *= uRes.x / uRes.y;
      vec3 c = u.y < .5 ? mix(uLow, uMid, u.y * 2.) : mix(uMid, uTop, u.y * 2. - 1.);
      if (uNight > .5) {
        float a = sin(u.x * 9. + uTime * .07) + .6 * sin(u.x * 21. - uTime * .11) + .35 * sin(u.x * 47. + uTime * .05);
        float edge = .60 + .05 * sin(u.x * 5. + uTime * .04) + .03 * sin(u.x * 31. + uTime * .09) + .02 * hash(vec3(floor(u.x * 160.), 8., 8.)), k = u.y - edge;
        float band = smoothstep(-.02, .09, k) * exp(-k * 5.) * smoothstep(-.7, 1.7, a);
        c += band * mix(vec3(.10, .62, .42), vec3(.30, .16, .72), smoothstep(.03, .3, k)) * .8;
        float s = hash(vec3(floor(f / uRes.x * 480.), 3.));
        c += step(.9985, s) * step(.45, u.y) * .35;
      }
      return c;
    }`;
  const vertex = `#version 300 es
    layout(location=0) in vec3 p; layout(location=1) in vec3 n;
    layout(location=2) in vec4 r0; layout(location=3) in vec4 r1; layout(location=4) in vec4 r2; layout(location=5) in vec4 c;
    uniform mat4 uView; uniform float uStatic;
    out vec3 wp, wn, vt, ln, sz, lp; flat out vec4 col;
    void main() {
      vec4 q = vec4(p, 1.);
      wp = vec3(dot(r0, q), dot(r1, q), dot(r2, q));
      wn = normalize(vec3(dot(r0.xyz, n), dot(r1.xyz, n), dot(r2.xyz, n)));
      sz = vec3(length(vec3(r0.x, r1.x, r2.x)), length(vec3(r0.y, r1.y, r2.y)), length(vec3(r0.z, r1.z, r2.z)));
      lp = p; ln = n; col = c;
      vt = p * sz + uStatic * vec3(r0.w, r1.w, r2.w);
      gl_Position = uView * vec4(wp, 1.);
    }`;
  const fragment = `#version 300 es
    precision highp float; precision highp sampler3D; precision highp sampler2DShadow;
    in vec3 wp, wn, vt, ln, sz, lp; flat in vec4 col; out vec4 o;
    uniform sampler2DShadow uShade; uniform sampler3D uAir; uniform mat4 uSunView;
    uniform vec3 uSun, uSunCol, uAmbUp, uAmbDown, uAir0, uAir1; uniform vec2 uFog;
    uniform vec3 uLampPos[14]; uniform vec3 uLampCol[14];
    ${sky}
    float line(vec2 p, vec2 a, vec2 b) { vec2 d = b - a; return length(p - a - d * clamp(dot(p - a, d) / dot(d, d), 0., 1.)); }
    vec3 screen(int m, vec2 u) {
      vec2 g = vec2(44., 24.), c = floor(u * g), q = (c + .5) / g * vec2(1.78, 1.);
      vec3 back = vec3(.004, .016, .03);
      if (m == ${CODE}) {
        float row = floor(c.y / 2.) - floor(uTime * 1.6);
        if (mod(c.y, 2.) > .5) return back;
        float ind = floor(hash(vec3(row, 1., 7.)) * 4.) * 2. + 2., x = c.x - ind;
        float word = floor(x / 7.), len = 2. + floor(hash(vec3(row, word, 2.)) * 5.);
        if (x < 0. || mod(x, 7.) >= len || word > 1. + hash(vec3(row, 5., 5.)) * 4.) return back;
        float k = hash(vec3(row, word, 9.));
        return (k < .3 ? vec3(.25, .85, .6) : k < .55 ? vec3(.2, .45, 1.) : k < .8 ? vec3(.55, .35, 1.) : vec3(.7, .8, .8)) * 1.15;
      }
      if (m == ${MARK}) {
        float d = min(min(line(q, vec2(.45, .28), vec2(.76, .74)), line(q, vec2(.76, .74), vec2(.93, .48))), min(line(q, vec2(.93, .48), vec2(1.04, .63)), line(q, vec2(1.04, .63), vec2(1.33, .28))));
        return d < .035 ? vec3(.16, .32, .36) : back;
      }
      float r = length(q - vec2(.89, .5));
      if (m == ${STOP}) return abs(r - .3) < .045 || (r < .3 && abs(dot(q - vec2(.89, .5), vec2(.7071, .7071))) < .045) ? vec3(1., .16, .16) : back * .5;
      return back + .05 * hash(vec3(c, 4.));
    }
    void main() {
      int m = int(col.a + .5);
      vec3 base = col.rgb;
      if (m == ${GLOW}) { o = vec4(pow(min(base, 1.), vec3(.4545)), 1.); return; }
      vec3 a = abs(ln);
      vec2 f = a.x > .5 ? vec2(lp.z, lp.y) : a.y > .5 ? vec2(lp.x, lp.z) : vec2(lp.x, lp.y);
      vec2 fs = a.x > .5 ? sz.zy : a.y > .5 ? sz.xz : sz.xy;
      if ((m == ${CODE} || m == ${MARK} || m == ${STOP} || m == ${OFF}) && ln.z > .5) { o = vec4(pow(screen(m, f + .5), vec3(.4545)), 1.); return; }
      vec3 N = normalize(wn);
      vec2 rim = (.5 - abs(f)) * fs;
      float edge = min(rim.x, rim.y);
      if (m == ${BEAM}) { o = vec4(pow(base, vec3(.4545)), .55 * pow(.5 - lp.y, 1.6)); return; }

      vec3 cell = floor((vt - ln * .01) * 8.);
      float grain = hash(cell + 71.);
      if (m == ${GROUND}) {
        vec3 b = floor(vt - ln * .01);
        base *= .90 + .20 * floor(grain * 4.) / 3.;
        base *= .94 + .12 * hash(b);
      } else if (m == ${LEAF}) base *= .68 + .64 * floor(grain * 4.) / 3.;
      else if (m == ${WOOD}) base *= .80 + .34 * hash(floor((sz.y > max(sz.x, sz.z) ? (vt - ln * .01).xzz : sz.x > sz.z ? (vt - ln * .01).yzz : (vt - ln * .01).yxx) * 8.) + 5.);
      else base *= .955 + .09 * floor(grain * 3.) / 2.;

      vec4 s = uSunView * vec4(wp + N * .06, 1.);
      vec3 q = s.xyz / s.w * .5 + .5;
      float lit = 0., sun = max(dot(N, uSun), 0.);
      if (sun > 0.) for (int i = 0; i < 4; i++) lit += texture(uShade, vec3(q.xy + (vec2(i % 2, i / 2) - .5) / 2048. * 1.6, q.z - .0009)) * .25;
      float air = texture(uAir, (wp + N * .75 - uAir0) / (uAir1 - uAir0)).r;
      float open = clamp(1.18 - 1.25 * air, .3, 1.);
      vec3 light = uSunCol * sun * lit + mix(uAmbDown, uAmbUp, N.y * .5 + .5) * open * open;
      for (int i = 0; i < 14; i++) {
        vec3 d = uLampPos[i] - wp; float r2 = dot(d, d);
        light += uLampCol[i] * (max(dot(N, d) / sqrt(r2 + .01), 0.) * .85 + .15) / (1. + r2 * .55) * (.4 + .6 * open);
      }
      vec3 c = base * light;
      float alpha = 1.;
      if (m == ${GLASS}) { c = mix(c, uMid * 1.4, .5) + step(edge, .05) * .16; alpha = edge < .05 ? .55 : .13; }
      if (m == ${ICE}) { c += .10 + step(edge, .09) * .35; alpha = edge < .09 ? .9 : .62 + .1 * grain; }
      c = c / (1. + max(max(c.r, c.g), c.b) * .22);
      float fog = 1. - smoothstep(uFog.x, uFog.y, wp.y);
      c = mix(c, skyAt(gl_FragCoord.xy), fog);
      o = vec4(pow(c, vec3(.4545)), alpha);
    }`;
  const program = (v, f) => {
    const p = gl.createProgram();
    for (const [type, text] of [[gl.VERTEX_SHADER, v], [gl.FRAGMENT_SHADER, f]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, text);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    const at = {};
    for (let i = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i--;) { const {name} = gl.getActiveUniform(p, i); at[name.replace("[0]", "")] = gl.getUniformLocation(p, name); }
    return {p, at};
  };
  const paint = program(vertex, fragment);
  const depth = program(vertex, "#version 300 es\nprecision mediump float; void main() {}");
  const backdrop = program(`#version 300 es
    void main() { gl_Position = vec4(gl_VertexID == 1 ? 3. : -1., gl_VertexID == 2 ? 3. : -1., 1., 1.); }`,
    `#version 300 es
    precision highp float; out vec4 o; ${sky} void main() { o = vec4(pow(skyAt(gl_FragCoord.xy), vec3(.4545)), 1.); }`);

  // ---------- boxes ----------
  const cube = [];
  for (let axis = 0; axis < 3; axis++) for (const s of [-1, 1]) for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]]) {
    const v = [0, 0, 0], n = [0, 0, 0];
    v[axis] = s / 2; v[(axis + 1) % 3] = a / 2 * s; v[(axis + 2) % 3] = b / 2; n[axis] = s;
    cube.push(...v, ...n);
  }
  const shape = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, shape);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(cube), gl.STATIC_DRAW);
  function batch() {
    const vao = gl.createVertexArray(), buffer = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, shape);
    [0, 1].forEach(i => { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 24, i * 12); });
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    [0, 1, 2, 3].forEach(i => { gl.enableVertexAttribArray(i + 2); gl.vertexAttribPointer(i + 2, 4, gl.FLOAT, false, 64, i * 16); gl.vertexAttribDivisor(i + 2, 1); });
    const it = {list: [], count: 0};
    it.fill = () => {
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(it.list), gl.DYNAMIC_DRAW);
      it.count = it.list.length / 16;
      it.list = [];
    };
    it.draw = () => { gl.bindVertexArray(vao); gl.drawArraysInstanced(gl.TRIANGLES, 0, 36, it.count); };
    return it;
  }
  const solid = batch(), moving = batch(), clear = batch(), panes = batch();
  const colours = new Map();
  const colour = hex => colours.get(hex) || (colours.set(hex, rgb(hex)), colours.get(hex));
  // x, z = middle; y = underside.
  const box = (to, m, x, y, z, w, h, d, hex, kind = PLAIN) =>
    to.list.push(...Mat.mul(m, [w, 0, 0, x, 0, h, 0, y + h / 2, 0, 0, d, z]), ...colour(hex), kind);

  // ---------- the set ----------
  const [lo, hi] = world.bounds, CELL = .5, dim = lo.map((v, i) => Math.round((hi[i] - v) / CELL));
  let air = new Float32Array(dim[0] * dim[1] * dim[2]);
  const lamps = [];
  const set = {
    lamp: (pos, hex, power) => { lamps.push({pos, hex, power, now: power}); return lamps.at(-1); },
    box(x, y, z, w, h, d, hex, kind = PLAIN, m = Mat.id) {
      box(kind === GLASS ? panes : solid, m, x, y, z, w, h, d, hex, kind);
      if (kind === GLASS || kind === GLOW) return;
      const ends = [[-1, 0, -1], [1, 1, 1], [-1, 0, 1], [1, 1, -1]].map(([a, b, c]) => Mat.point(m, [x + a * w / 2, y + b * h, z + c * d / 2]));
      const r = [0, 1, 2].map(i => ends.map(e => (e[i] - lo[i]) / CELL)).map((v, i) => [Math.max(0, Math.round(Math.min(...v))), Math.min(dim[i], Math.round(Math.max(...v)))]);
      for (let k = r[2][0]; k < r[2][1]; k++) for (let j = r[1][0]; j < r[1][1]; j++) air.fill(1, (k * dim[1] + j) * dim[0] + r[0][0], (k * dim[1] + j) * dim[0] + Math.max(r[0][0], r[0][1]));
    },
    // Boxes given from a spot and a turn, so a desk is written once.
    from(pos, yaw = 0) {
      const m = Mat.mul(Mat.move(...pos), Mat.ry(yaw));
      return {m, box: (x, y, z, w, h, d, hex, kind) => set.box(x, y, z, w, h, d, hex, kind, m), point: p => Mat.point(m, p)};
    },
    pine(x, y, z, s = 1, snow = true) {
      set.box(x, y, z, .5 * s, 1 * s, .5 * s, "#5b4030", WOOD);
      [[2.6, .9], [2, 1.9], [1.3, 2.9]].forEach(([w, h], i) => {
        set.box(x, y + h * s, z, w * s, 1 * s, w * s, i % 2 ? "#2f6b57" : "#28604f", LEAF);
        if (snow) set.box(x, y + (h + 1) * s, z, (w - .5) * s, .14 * s, (w - .5) * s, "#e8f1f6");
      });
      set.box(x, y + 3.9 * s, z, .6 * s, .7 * s, .6 * s, snow ? "#eef5f9" : "#357561", LEAF);
    },
    // Whole blocks of ground; paintAt(h, x, z) gives [top colour, colour below].
    ground(x0, x1, z0, z1, height, paintAt, floor) {
      for (let x = x0; x < x1; x++) for (let z = z0; z < z1; z++) {
        const h = Math.round(height(x + .5, z + .5));
        if (h <= floor) continue;
        const [top, below] = paintAt(h, x + .5, z + .5);
        set.box(x + .5, floor, z + .5, 1, h - 1 - floor, 1, below, GROUND);
        set.box(x + .5, h - 1, z + .5, 1, 1, 1, top, GROUND);
      }
    }
  };
  // Smooth value noise for mountains.
  set.noise = (x, z) => {
    const r = (a, b) => { const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453; return s - Math.floor(s); };
    const i = Math.floor(x), j = Math.floor(z), u = (x - i) ** 2 * (3 - 2 * (x - i)), v = (z - j) ** 2 * (3 - 2 * (z - j));
    return (r(i, j) * (1 - u) + r(i + 1, j) * u) * (1 - v) + (r(i, j + 1) * (1 - u) + r(i + 1, j + 1) * u) * v;
  };

  // ---------- the crew: told apart by outline first, colour second ----------
  const LOOK = {
    claude: {top: "#d98a5f", legs: "#4a4f5e", skin: "#e8c3a0", lamp: "#ffc48a", extra(b) {  // explorer: wide hat
      b(0, .5, 0, 1.12, .1, 1.12, "#f0e2c8"); b(0, .6, 0, .66, .3, .66, "#f0e2c8"); b(0, .6, 0, .69, .1, .69, "#b8643e"); }},
    codex: {top: "#3f78d8", legs: "#2b3350", skin: "#c99a78", lamp: "#8fc0ff", extra(b) {  // builder: big square helmet
      b(0, .2, -.03, .86, .58, .86, "#5b97f2"); b(0, .3, .42, .7, .2, .06, "#10213f"); b(0, .78, 0, .22, .16, .9, "#dfeaff"); }},
    "agy-gemini": {top: "#9a78e6", legs: "#3d3560", skin: "#f0cdb4", lamp: "#c9a8ff", twin: true, extra(b, k) {  // twins, one antenna each
      b(0, .5, -.02, .64, .16, .64, k ? "#4b3b86" : "#d9c6ff"); b(0, .66, 0, .1, .3, .1, "#d9c6ff"); b(0, .94, 0, .22, .22, .22, k ? "#8fe3ff" : "#ffd98f", GLOW); }},
    "agy-claude": {top: "#3aa88c", legs: "#234a48", skin: "#b98463", lamp: "#8ff0cf", extra(b, k, t) {  // a square ring around the head
      const y = .34 + Math.sin(t * 1.4) * .04;
      for (const s of [-1, 1]) { b(0, y, s * .66, 1.46, .12, .14, "#a8ffe0", GLOW); b(s * .66, y, 0, .14, .12, 1.2, "#a8ffe0", GLOW); }
      b(0, .48, 0, .62, .12, .62, "#1f6f60"); }},
    jarvis: {top: "#e9f1f5", legs: null, skin: "#dfe9ef", lamp: "#a8f4ff", robot: true, extra(b) {
      b(0, .12, .32, .5, .2, .04, "#0c2230"); b(-.12, .17, .345, .1, .1, .03, "#8ff6ff", GLOW); b(.12, .17, .345, .1, .1, .03, "#8ff6ff", GLOW);
      b(0, .56, 0, .1, .22, .1, "#9fb6c2"); }},
    boss: {top: "#27406e", legs: "#39414f", skin: "#e3b592", lamp: "#ffd9a8", extra(b) {
      b(0, .44, -.03, .66, .2, .68, "#1c1512"); b(0, .1, -.3, .66, .4, .1, "#1c1512"); b(-.32, .24, -.06, .06, .3, .5, "#1c1512"); b(.32, .24, -.06, .06, .3, .5, "#1c1512");
      b(-.1, .42, .3, .4, .12, .1, "#1c1512"); }}
  };
  function person(id, m, pose, t, k = 0) {
    const look = LOOK[id], M = Mat, on = (at, ...r) => (...b) => box(moving, at, ...b);
    const wave = Math.sin(t * 9 + k * 2), type = i => Math.max(0, Math.sin(t * (13 + i * 2.3) + i * 2 + k)) * .16;
    let legs = [0, 0], arms = [0, 0], out = .06, head = 0, lean = 0, y = 0, tilt = 0;
    if (pose === "walk") { legs = [wave * .65, -wave * .65]; arms = [-wave * .6, wave * .6]; y = Math.abs(Math.cos(t * 9 + k * 2)) * .07; }
    else if (pose === "type") { arms = [-1.12 - type(0), -1.12 - type(1)]; head = .16 + Math.sin(t * 1.3 + k) * .05; tilt = Math.sin(t * .7 + k) * .05; }
    else if (pose === "sit") { y = -.42; legs = [-1.45, -1.45]; arms = [-.75, -.5 - Math.max(0, Math.sin(t * .5 + k * 3)) * .9]; head = Math.sin(t * .6 + k) * .06; tilt = Math.sin(t * .4 + k) * .12; }
    else if (pose === "sleep") { lean = .5; arms = [-1.75, -1.75]; head = .55 + Math.sin(t * 1.1 + k) * .04; tilt = .25; }
    else if (pose === "wave") { arms = [-.1, -2.75 + Math.sin(t * 5) * .28]; out = .22; tilt = Math.sin(t * 2.5) * .06; }
    else if (pose === "point") { arms = [-.15, -1.45 + Math.sin(t * 2) * .12]; }
    if (look.robot) {
      const hover = .34 + Math.sin(t * 1.6) * .07;
      const body = M.all(m, M.move(0, hover, 0), M.rz(Math.sin(t * .9) * .03)), b = on(body);
      b(0, .3, 0, .5, .18, .4, "#9fb6c2"); b(0, .48, 0, .74, .72, .48, look.top); b(0, .72, .25, .22, .22, .03, "#8ff6ff", GLOW); b(0, .1, 0, .26, .16, .22, "#8ff6ff", GLOW);
      [-1, 1].forEach((s, i) => on(M.all(body, M.move(s * .5, 1.12, 0), M.rx(arms[i]), M.rz(s * .1)))(0, -.62, 0, .18, .66, .2, "#b9cad4"));
      const h = M.all(body, M.move(0, 1.28, 0), M.ry(Math.sin(t * .5) * .35));
      on(h)(0, 0, 0, .7, .54, .62, look.skin);
      look.extra(on(h), k, t);
      // His halo: twelve small blocks turning above him.
      for (let i = 0; i < 12; i++) { const a = i / 12 * Math.PI * 2 + t * .5; on(M.all(m, M.move(Math.cos(a) * .85, hover + 2.12, Math.sin(a) * .85), M.ry(-a)))(0, 0, 0, .15, .15, .3, i % 3 ? "#8ff6ff" : "#ffffff", GLOW); }
      return;
    }
    const hip = M.mul(m, M.move(0, .74 + y, 0));
    [-1, 1].forEach((s, i) => { const b = on(M.all(hip, M.move(s * .16, 0, 0), M.rx(legs[i]))); b(0, -.74, 0, .27, .74, .3, look.legs); b(0, -.76, .04, .29, .16, .4, "#e6e9ee"); });
    const chest = M.all(hip, M.rx(lean));
    on(chest)(0, 0, 0, .64, .72, .38, look.top);
    [-1, 1].forEach((s, i) => { const b = on(M.all(chest, M.move(s * .43, .66, 0), M.rx(arms[i]), M.rz(s * out))); b(0, -.42, 0, .22, .46, .26, look.top); b(0, -.66, 0, .2, .25, .24, look.skin); });
    const h = M.all(chest, M.move(0, .74, 0), M.rx(head), M.rz(tilt)), b = on(h);
    b(0, 0, 0, .6, .56, .58, look.skin);
    const shut = pose === "sleep" || Math.sin(t * .8 + k * 2 + id.length) > .992;
    for (const s of [-1, 1]) b(s * .14, shut ? .22 : .18, .295, .1, shut ? .03 : .14, .02, "#1b1d26");
    look.extra(b, k, t);
  }
  function figure(id, pos, yaw, pose, t) {
    const S = 1.2, base = Mat.all(Mat.move(...pos), Mat.ry(yaw), Mat.size(S, S, S));
    if (!LOOK[id].twin) return person(id, base, pose, t);
    [-1, 1].forEach((s, k) => person(id, Mat.all(base, Mat.move(s * .47, 0, k ? -.12 : .1), Mat.size(.86, .86, .86)), pose, t + k * .4, k));
  }

  // ---------- a desk: screen on the wall behind, worker behind the desk, facing the room ----------
  const crew = {};
  for (const [id, bay] of Object.entries(world.bays)) {
    const s = set.from(bay.pos, bay.yaw), look = LOOK[id];
    s.box(0, 2.62, -1.32, 3.5, 2.06, .16, "#1a2230");
    s.box(-1.2, 0, -1.4, .16, 2.7, .16, "#2a3444"); s.box(1.2, 0, -1.4, .16, 2.7, .16, "#2a3444");
    s.box(0, .98, .95, 3.3, .16, 1.15, world.desk || "#d9b483", WOOD);
    for (const x of [-1.5, 1.5]) s.box(x, 0, .95, .16, .98, 1, "#8a6a4c", WOOD);
    s.box(0, 1.14, 1.1, .78, .06, .5, "#aeb9c6"); s.box(0, 1.2, 1.36, .78, .5, .06, "#c7d1dc");
    s.box(1.28, 1.14, .8, .3, .1, .3, "#30394a"); s.box(1.28, 1.24, .8, .08, .62, .08, "#30394a"); s.box(1.28, 1.8, .8, .46, .26, .46, look.top);
    bay.prop?.(s);
    crew[id] = {id, bay, s, home: s.point([0, 0, .05]), dock: s.point([-1.15, 1.14, 1]), lamp: set.lamp(s.point([.75, 2.15, 1.5]), look.lamp, 0), power: 0, place: "home", state: "idle", move: null};
  }
  world.build(set, LOOK);
  const boss = set.from(world.boss.pos, world.boss.yaw), chief = world.jarvis;
  boss.box(0, .98, 1, 3.6, .18, 1.3, "#8a5a3c", WOOD); boss.box(0, 0, 1.45, 3.3, .98, .16, "#6f4630", WOOD);
  boss.box(-1.6, 0, 1, .18, .98, 1.1, "#6f4630", WOOD); boss.box(1.6, 0, 1, .18, .98, 1.1, "#6f4630", WOOD);
  boss.box(-.75, 1.16, 1.05, .8, .06, .5, "#aeb9c6"); boss.box(-.75, 1.22, 1.32, .8, .5, .06, "#c7d1dc");
  const bossLamp = set.lamp(boss.point([0, 3, 1.6]), "#ffd9a8", 1), call = set.lamp(boss.point([1, 2.2, 1.9]), "#a98bff", 0);
  // The review gate: two posts and a bar of light.
  const gate = set.from(world.gate.pos, world.gate.yaw);
  for (const x of [-1.25, 1.25]) gate.box(x, 0, 0, .4, 3, .4, "#46536a");
  gate.box(0, 3, 0, 3.1, .4, .5, "#5a6a86"); gate.box(0, 0, 0, 2.9, .12, 1.5, "#39455a");
  const gateLamp = set.lamp(gate.point([0, 1.6, .9]), "#8ff0cf", 0);
  solid.fill();
  panes.fill();

  // Air: how much solid stands around a point, blurred; this darkens corners.
  for (let pass = 0; pass < 2; pass++) for (let axis = 0; axis < 3; axis++) {
    const step = [1, dim[0], dim[0] * dim[1]][axis], next = new Float32Array(air.length);
    for (let i = 0; i < air.length; i++) next[i] = (air[i] * 2 + (air[i - step] ?? 0) + (air[i + step] ?? 0) + (air[i - step * 2] ?? 0) + (air[i + step * 2] ?? 0)) / 6;
    air = next;
  }
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_3D, gl.createTexture());
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage3D(gl.TEXTURE_3D, 0, gl.R8, ...dim, 0, gl.RED, gl.UNSIGNED_BYTE, Uint8Array.from(air, v => v * 255));
  for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_3D, k, v);
  air = null;

  const shadowMap = gl.createFramebuffer();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, 2048, 2048);
  for (const [k, v] of [[gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE], [gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
  gl.bindFramebuffer(gl.FRAMEBUFFER, shadowMap);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, gl.getParameter(gl.TEXTURE_BINDING_2D), 0);
  gl.drawBuffers([gl.NONE]);

  // ---------- cameras ----------
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const unit = a => { const l = Math.hypot(...a); return a.map(v => v / l); };
  const mix = (a, b, k) => a.map((v, i) => v + (b[i] - v) * k);
  function view(eye, target) {
    const f = unit(mix(target, eye, 1).map((v, i) => target[i] - eye[i])), r = unit(cross(f, [0, 1, 0])), u = cross(r, f);
    return {eye, f, r, u};
  }
  // Rows of clip = projection x view, handed over column by column.
  const columns = rows => { const o = []; for (let c = 0; c < 4; c++) for (const r of rows) o.push(r[c]); return o; };
  const rowOf = (v, eye, k) => [...v.map(x => x * k), -dot(v, eye) * k];
  const add = (a, b, k) => a.map((v, i) => v + b[i] * k);
  const sunDir = unit(world.sun.dir), middle = world.sun.at, R = world.sun.reach;
  const sv = view(add(middle, sunDir, 60), middle);
  const sunView = columns([rowOf(sv.r, sv.eye, 1 / R), rowOf(sv.u, sv.eye, 1 / R), add([0, 0, 0, -1.2], rowOf(sv.f, sv.eye, 1), 1 / 50), [0, 0, 0, 1]]);
  let clip, focus = {pos: null, until: 0}, look = {target: world.camera.target, near: 0};
  function aim(t, dt) {
    const c = world.camera, on = focus.pos && t < focus.until && !quiet() ? 1 : 0, ease = quiet() ? 1 : 1 - Math.exp(-dt * .9);
    look.near += (on - look.near) * ease;
    look.target = mix(look.target, on ? mix(c.target, focus.pos, .13) : c.target, ease);
    const drift = quiet() ? 0 : t, yaw = c.yaw + Math.sin(drift * .06) * c.swing, pitch = c.pitch + Math.sin(drift * .043) * .02, dist = c.dist * (1 - .07 * look.near);
    const eye = add(look.target, [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)], dist);
    const v = view(eye, look.target), k = c.lens, aspect = canvas.width / canvas.height, near = 4, far = 160;
    const w = rowOf(v.f, eye, 1);
    clip = [add(rowOf(v.r, eye, k), w, c.shift[0]), add(rowOf(v.u, eye, k * aspect), w, c.shift[1]), add([0, 0, 0, -2 * far * near / (far - near)], w, (far + near) / (far - near)), w];
  }
  const project = p => { const q = clip.map(r => r[0] * p[0] + r[1] * p[1] + r[2] * p[2] + r[3]); return [(q[0] / q[3] + 1) / 2, (1 - q[1] / q[3]) / 2]; };

  // ---------- names and task tags ----------
  const tag = (kind, html) => { office.insertAdjacentHTML("beforeend", `<div class="${kind}">${html}</div>`); return office.lastElementChild; };
  for (const c of Object.values(crew)) c.plate = tag("plate", "<strong></strong><p></p>");
  const chiefPlate = tag("plate", "<strong>Jarvis</strong><p>CEO</p>"), bossPlate = tag("plate", "<strong></strong><p></p>");
  const pilePlate = tag("plate", "<p></p>"), latest = tag("latest", "");
  let wide = 1, tall = 1;
  // side: -1 puts it left of the point, 1 right of it.
  function pin(el, p, lift = 0, side = 0) {
    const [x, y] = project(p), size = el.textContent + wide + "x" + tall;
    if (el.sized !== size) { el.sized = size; el.wide = el.offsetWidth; el.tall = el.offsetHeight; }
    // Wherever the camera looks, a name stays on the screen.
    const left = Math.max(8, Math.min(wide - el.wide - 8, x * wide - el.wide * (1 - side) / 2));
    const top = Math.max(8, Math.min(tall - el.tall - 12, y * tall - lift - el.tall));
    el.style.transform = `translate(${left.toFixed(1)}px, ${top.toFixed(1)}px)`;
  }

  // ---------- movement ----------
  function route(points, speed, t) {
    const at = [0];
    points.slice(1).forEach((p, i) => at.push(at[i] + Math.hypot(...p.map((v, k) => v - points[i][k]))));
    const total = at.at(-1) || .001;
    return {start: t, end: t + total / speed, spot(now) {
      const u = Math.min(1, Math.max(0, (now - t) / (total / speed))), d = (u < .5 ? 2 * u * u : 1 - 2 * (1 - u) ** 2) * total;
      let i = 1;
      while (i < at.length - 1 && at[i] < d) i++;
      const a = points[i - 1], b = points[i];
      return {pos: mix(a, b, (d - at[i - 1]) / (at[i] - at[i - 1] || 1)), yaw: Math.atan2(b[0] - a[0], b[2] - a[2]), flat: Math.hypot(b[0] - a[0], b[2] - a[2]) > .05, gone: d};
    }};
  }
  const between = (a, b) => [a.rest, ...a.way.slice().reverse(), ...b.way, b.rest];
  const stations = {
    __proto__: null,  // workers' names come from the board; none may hit an inherited property
    jarvis: {rest: chief.hold, way: chief.way}, boss: {rest: boss.point([1.35, 1.16, 1]), way: world.boss.way},
    gate: {rest: gate.point([0, .12, 0]), way: world.gate.way}
  };
  for (const c of Object.values(crew)) stations[c.id] = {rest: c.dock, way: c.bay.way};

  // ---------- drawing the board state ----------
  function stationOf(t) {
    if (t.status === "running" || t.status === "fix") return stations[t.worker] ? t.worker : "jarvis";
    if (t.decision || ["proposed", "escalated", "delivered"].includes(t.status)) return "boss";
    if (t.status === "review") return "gate";
    return t.status === "approved" ? "jarvis" : null;
  }
  const jobs = new Map(), leaving = [];
  const PILE = 27;
  let now = 0, waiting = 0, reviewing = 0, failed = false, piled = 0, handing = false, drawn = false;
  // Called with every reading while the scene shows. What changed since the last call is played as movement.
  function draw(T, A, fresh = !drawn) {
    drawn = true;
    const last = T.events.find(e => e.ts && ["run", "review", "created"].includes(e.type));
    latest.hidden = !last;
    latest.innerHTML = !last ? "" : `<time>${T.activityTime(last.ts)}</time>${T.actorName(last.actor)}: ${last.task} ${Board.describe(last).toLowerCase()}`;
    const finished = t => t?.status === "done" && t.finished.slice(0, 10) === T.snapshot.slice(0, 10);
    // Tasks set off one after another, also when a second reading arrives while the first group is leaving.
    const depart = (job, from, to) => {
      job.move = null;
      const starts = [...jobs.values(), ...leaving].filter(j => j.move).map(j => j.move.start + .6);
      return route(between(from, to), 5, Math.min(now + 24, Math.max(now, ...starts)));  // never a long wait, whatever the board does
    };
    for (const job of leaving.filter(j => !finished(T.byId[j.id]))) { leaving.splice(leaving.indexOf(job), 1); job.el.remove(); }  // a new day
    const live = new Map([...T.tasks, ...T.chats].map(t => [t.id, {t, station: stationOf(t)}]).filter(([, v]) => v.station));
    if (fresh) { jobs.forEach(j => j.el.remove()); jobs.clear(); leaving.splice(0).forEach(j => j.el.remove()); }
    for (const [id, job] of jobs) if (!live.has(id)) {
      jobs.delete(id);
      // Finished work becomes one more block on today's pile; anything else just leaves.
      if (quiet() || !finished(T.byId[id])) { job.el.remove(); continue; }
      job.from = job.where;
      job.move = depart(job, stations[job.where], {rest: pileSpot(Math.min(PILE - 1, piled + leaving.length)), way: world.pile.way});
      leaving.push(job);
      focus = {pos: world.pile.pos, until: now + 5};
    }
    for (const [id, {t, station}] of live) {
      let job = jobs.get(id);
      if (!job) {
        job = {id, where: fresh ? station : station === "boss" ? "boss" : "jarvis", el: tag("chip", `<b>${Board.esc(t.label || id)}</b>`), move: null, born: now};
        jobs.set(id, job);
      }
      if (job.where !== station) {
        job.from = job.where;
        job.move = quiet() ? null : depart(job, stations[job.where], stations[station]);
        job.where = station;
        focus = {pos: stations[station].rest, until: now + (job.move ? job.move.end - now : 0) + 3.5};
      } else if (!fresh && job.born === now) focus = {pos: stations[station].rest, until: now + 4};
      job.label = t.label || id;  // a chat gets its name later
      if (T.broadcast) job.el.firstChild.textContent = job.label;  // now, not with the next picture
      job.kind = t.status === "fix" ? "fail" : t.status === "delivered" ? "ready" : station === "boss" ? "needed" : "";
      job.el.className = `chip ${job.kind}`;
      job.inside = t.status === "running" && !!crew[station];  // its number is on the name board
    }
    const at = station => [...live.values()].filter(v => v.station === station);
    waiting = T.waiting.length; reviewing = at("gate").length; handing = at("jarvis").length > 0;
    failed = [...live.values()].some(v => v.t.status === "fix");
    const today = T.tasks.filter(finished).length;
    piled = Math.max(0, Math.min(PILE, today - leaving.length));
    pilePlate.querySelector("p").textContent = `${today} done today`;
    for (const w of T.workers) {
      const c = crew[w.id], loading = !!T.pending.quota, read = A.stateOf(w), state = read === "stale" && loading ? "idle" : read;
      const mine = at(w.id)[0]?.t, more = w.running.length - 1, hours = Math.round((Date.parse(T.snapshot) - Date.parse(w.dataTime)) / 3600000);
      const words = {running: w.running.length ? w.running[0] + (more > 0 ? ` +${more}` : "") : `${w.chats} chat${w.chats === 1 ? "" : "s"}`, idle: mine ? `${mine.id} came back` : loading ? "Loading quota" : "Idle",
        limited: "At its limit", stale: hours > 0 ? `Quota ${hours < 48 ? hours + "h" : Math.round(hours / 24) + "d"} old` : "No data"};
      c.plate.className = `plate is-${state}`;
      c.plate.innerHTML = `<strong>${T.actorName(w.id)}</strong><p>${A.glyph(state)}${words[state]}</p>`;
      c.state = state;
      const place = state === "idle" && !mine ? "rest" : "home";
      if (place !== c.place) {
        const way = [c.home, c.s.point([-2.2, 0, .1]), c.s.point([-2.2, 0, 2.1]), ...c.bay.way.slice().reverse(), ...world.lounge.way, c.bay.rest];
        c.move = quiet() ? null : route(place === "rest" ? way : way.reverse(), 3, now);
        c.place = place;
      }
    }
    bossPlate.classList.toggle("needed", waiting > 0);
    const ready = T.chats.filter(c => c.status === "delivered").length;
    bossPlate.innerHTML = `<strong>${T.boss}</strong><p>${!waiting ? ready ? `${ready} chat${ready === 1 ? "" : "s"} finished` : "Nothing waiting" : waiting === 1 ? `${T.waiting[0].id} needs you` : `${waiting} need you`}</p>`;
    if (quiet()) frame(0, true);
  }
  const pileSpot = i => add(world.pile.pos, [(i % 3 - 1) * .74, Math.floor(i / 9) * .72, (Math.floor(i / 3) % 3 - 1) * .74], 1);

  // ---------- one frame ----------
  const TINT = {"": "#7fe2e8", ready: "#8ff0cf", needed: "#a98bff", fail: "#ff6a6a"};
  function jobCube(pos, size, turn, hex) {
    const m = Mat.all(Mat.move(...pos), Mat.ry(turn));
    box(moving, m, 0, 0, 0, size, size, size, hex, GLOW);
    for (const s of [-1, 1]) { box(moving, m, 0, size / 2 - size * .09, s * size / 2, size * 1.04, size * .18, .03, "#ffffff", GLOW); }
  }
  function frame(dt, all) {
    const t = quiet() ? 7.3 : now, ease = all ? 1 : 1 - Math.exp(-dt * 3);
    const w = office.clientWidth, h = office.clientHeight, scale = Math.min(devicePixelRatio, 2560 / w);
    if (canvas.width !== Math.round(w * scale) || canvas.height !== Math.round(h * scale)) { canvas.width = Math.round(w * scale); canvas.height = Math.round(h * scale); }
    wide = w; tall = h;
    aim(now, dt);
    world.live?.(t, (...b) => box(moving, Mat.id, ...b));

    for (const c of Object.values(crew)) {
      if (quiet() || (c.move && now >= c.move.end)) c.move = null;
      const {s, bay, state} = c, seated = !c.move && c.place === "home";
      box(moving, s.m, 0, 2.74, -1.2, 3.26, 1.82, .1, "#0a1420", {running: CODE, idle: MARK, limited: STOP, stale: OFF}[state]);
      if (c.move) { const p = c.move.spot(now); figure(c.id, p.pos, p.yaw, p.flat ? "walk" : "stand", t); }
      else if (c.place === "rest") figure(c.id, bay.rest, bay.restYaw, "sit", t);
      else figure(c.id, c.home, bay.yaw, {running: "type", limited: "sleep"}[state] || "stand", state === "stale" ? 0 : t);
      if (state === "limited" && !quiet()) for (let i = 0; i < 3; i++) { const u = (t * .28 + i / 3) % 1; box(moving, Mat.mul(s.m, Mat.move(.5 + Math.sin(u * 6) * .15, 2.1 + u * 1.5, .5)), 0, 0, 0, .1 + u * .14, .1 + u * .14, .1, "#ffb0b0", GLOW); }
      if (state === "stale") box(clear, s.m, 0, 0, .1, 4, 4.75, 3.2, "#bfe0ee", ICE);
      c.power += ((state === "running" && seated ? 1 : 0) - c.power) * ease;
      c.lamp.now = c.power * world.lampPower;
      box(moving, s.m, 1.28, 1.72, .8, .34, .1, .34, c.power > .4 ? "#fff1d0" : "#2a2f3a", c.power > .4 ? GLOW : PLAIN);
      pin(c.plate, bay.plate || s.point([0, 4.95, -1.2]), 0, bay.side);
    }
    figure("jarvis", chief.pos, chief.yaw, handing ? "point" : "stand", t);
    figure("boss", boss.point([-.7, 0, 0]), world.boss.yaw, waiting ? "wave" : "type", t);
    pin(chiefPlate, add(chief.pos, chief.plate, 1), 0, chief.side);
    pin(bossPlate, boss.point(world.boss.plate), 0, world.boss.side);
    call.now += ((waiting ? 1.6 * world.lampPower : 0) - call.now) * ease;
    bossLamp.now = world.lampPower * .8;
    gateLamp.now += (((reviewing || failed) ? world.lampPower : .12) - gateLamp.now) * ease;
    gateLamp.tint = failed && !reviewing ? "#ff6a6a" : "#8ff0cf";
    box(moving, gate.m, 0, 2.9, 0, 2.1, .1, .3, gateLamp.now > .5 * world.lampPower ? gateLamp.tint : "#3c6a68", GLOW);
    if (waiting) { const p = stations.boss.rest; box(clear, Mat.move(...p), 0, .3, 0, .5, 9, .5, "#a98bff", BEAM); }

    pin(pilePlate, world.pile.plate, 0, world.pile.side);
    // Tasks resting at one place stand on each other; the lowest one carries the tag for all.
    if (quiet()) for (const job of [...jobs.values(), ...leaving]) job.move = null;
    const resting = {}, tagged = {}, stacked = {};
    for (const job of [...jobs.values(), ...leaving]) {
      if (job.move && now >= job.move.end) job.move = null;
      job.rides = !!job.move && now >= job.move.start;
      job.place = job.move && !job.rides ? job.from : job.where;  // still waiting its turn to set off
      job.covered = job.inside && !job.move;
      if (job.rides || (!job.move && leaving.includes(job))) continue;
      resting[job.place] = (resting[job.place] || 0) + 1;
      if (!job.covered) tagged[job.place] = (tagged[job.place] || 0) + 1;
    }
    for (const job of [...jobs.values(), ...leaving]) {
      let p = stations[job.place].rest, hop = 0, turn = t * .5;
      if (job.rides) { const s = job.move.spot(now); p = s.pos; hop = Math.abs(Math.sin(s.gone * 1.6)) * .55 + .15; turn = s.gone; }
      else if (job.kind === "needed" && !quiet()) hop = Math.abs(Math.sin(t * 2.2)) * .22;
      if (!job.move && leaving.includes(job)) { leaving.splice(leaving.indexOf(job), 1); job.el.remove(); piled = Math.min(PILE, piled + 1); continue; }
      const {rides, place} = job, size = .56, level = rides ? 0 : (stacked[place] ??= {all: 0, tags: 0}).all++;
      const arriving = rides && leaving.includes(job) && job.move.end - now < 1.5;  // tags go out before the cubes meet at the pile
      const carries = (rides && !arriving) || (!rides && !job.covered && stacked[place].tags++ === 0), others = rides ? 0 : tagged[place] - 1;
      if (level < 4) jobCube(add(p, [0, hop + level * size, 0], 1), size, turn + level * .3, TINT[job.kind]);
      job.el.style.opacity = carries ? 1 : 0;
      const text = carries && others > 0 ? `${job.label} +${others}` : job.label;
      if (job.el.textContent !== text) job.el.firstChild.textContent = text;
      pin(job.el, add(p, [0, hop + (rides ? 1 : Math.min(4, resting[place])) * size, 0], 1), 10);
    }
    for (let i = 0; i < piled; i++) box(moving, Mat.move(...pileSpot(i)), 0, 0, 0, .68, .68, .68, ["#7fd8c4", "#7fa8e8", "#a58fe6"][i % 3]);
    moving.fill();
    clear.fill();

    // sun
    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    gl.bindFramebuffer(gl.FRAMEBUFFER, shadowMap);
    gl.viewport(0, 0, 2048, 2048);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.useProgram(depth.p);
    gl.uniformMatrix4fv(depth.at.uView, false, sunView);
    solid.draw();
    moving.draw();
    // picture
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    for (const {p, at} of [backdrop, paint]) {
      gl.useProgram(p);
      gl.uniform3fv(at.uTop, colour(world.sky[0])); gl.uniform3fv(at.uMid, colour(world.sky[1])); gl.uniform3fv(at.uLow, colour(world.sky[2]));
      gl.uniform2f(at.uRes, canvas.width, canvas.height); gl.uniform1f(at.uTime, t); gl.uniform1f(at.uNight, world.night ? 1 : 0);
      if (p === backdrop.p) { gl.disable(gl.DEPTH_TEST); gl.bindVertexArray(null); gl.drawArrays(gl.TRIANGLES, 0, 3); gl.enable(gl.DEPTH_TEST); }
    }
    const u = paint.at;
    gl.uniformMatrix4fv(u.uView, false, columns(clip));
    gl.uniformMatrix4fv(u.uSunView, false, sunView);
    gl.uniform1i(u.uShade, 0); gl.uniform1i(u.uAir, 1);
    gl.uniform3fv(u.uSun, sunDir); gl.uniform3fv(u.uSunCol, colour(world.sun.hex).map(v => v * world.sun.power));
    gl.uniform3fv(u.uAmbUp, colour(world.ambient[0]).map(v => v * world.ambient[2])); gl.uniform3fv(u.uAmbDown, colour(world.ambient[1]).map(v => v * world.ambient[2]));
    gl.uniform3fv(u.uAir0, lo); gl.uniform3fv(u.uAir1, hi); gl.uniform2fv(u.uFog, world.fog);
    const lit = lamps.slice(0, 14);
    gl.uniform3fv(u.uLampPos, lit.flatMap(l => l.pos)); gl.uniform3fv(u.uLampCol, lit.flatMap(l => colour(l.tint || l.hex).map(v => v * l.now)));
    gl.uniform1f(u.uStatic, 1);
    solid.draw();
    gl.uniform1f(u.uStatic, 0);
    moving.draw();
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    panes.draw();
    clear.draw();
  }

  // 30 pictures a second are enough for this, and none at all while another scene shows or the page is hidden.
  let before = 0, next = 0, playing = false;
  function loop(ms) {
    if (!playing || document.hidden || quiet()) { before = 0; return; }
    next = requestAnimationFrame(loop);
    if (before && ms - before < 30) return;
    const dt = before ? Math.min(.1, (ms - before) / 1000) : 0;
    before = ms;
    now += dt;
    frame(dt);
  }
  function play() {
    playing = true;
    cancelAnimationFrame(next);
    if (drawn && quiet()) frame(0, true);
    else next = requestAnimationFrame(loop);
  }
  function pause() {
    playing = false;
    before = 0;
    cancelAnimationFrame(next);
  }
  // Another scene takes over. No event text or name may stay behind: broadcast mode can start before the next draw.
  function leave() {
    pause();
    latest.textContent = "";
    bossPlate.innerHTML = "";
    for (const job of [...jobs.values(), ...leaving]) job.label = job.el.firstChild.textContent = "";  // the next draw writes it again
  }
  const again = () => { if (playing) play(); };
  addEventListener("resize", again);
  reduced.addEventListener("change", again);
  return {draw, play, pause, leave};
}
