// Lodge, picked on 2026-12-22: a glass house on the mountain top at night, seen from a corner, lit from inside.
"use strict";
const Lodge = (() => {
  const hub = [7, 0, 7], left = Math.PI / 2;
  return {
    night: true,
    bounds: [[-14, -10, -14], [26, 14, 26]],
    sky: ["#070b1c", "#101a38", "#1b2a4c"], fog: [-10, -3],
    sun: {dir: [.35, .8, .75], hex: "#9db8ff", power: .85, at: [6, 0, 6], reach: 22},
    ambient: ["#6f86c8", "#3a3f66", .55], lampPower: 5, desk: "#c79a6b",
    camera: {target: [6.2, 1.5, 6.2], dist: 62, yaw: Math.PI / 4, pitch: .52, swing: .13, lens: 3.35, shift: [.175, .0]},
    bays: {
      claude: {pos: [2, 0, 7.1], yaw: left, way: [hub, [5.4, 0, 7]], rest: [5.6, 0, 13], restYaw: 1.2, prop: s => { s.box(2.3, 0, -.9, .8, 2.2, .7, "#a5744a", WOOD); [0, 1].forEach(i => s.box(2.3, .4 + i * .8, -.52, .6, .45, .12, ["#d98a5f", "#f0e2c8"][i])); }},
      codex: {pos: [2, 0, 11.9], yaw: left, way: [hub, [5.4, 0, 7], [5.4, 0, 11.8]], rest: [7.4, 0, 13.6], restYaw: 2.9, prop: s => { s.box(-1.2, 1.14, .7, .5, .5, .5, "#5b97f2"); }},
      "agy-gemini": {pos: [7.1, 0, 2], yaw: 0, way: [hub, [7, 0, 5.4]], rest: [8.9, 0, 12.2], restYaw: -1.3, prop: s => { s.box(-2.35, 0, -.8, .4, 1.9, .4, "#6f5a9c"); s.box(-2.35, 1.9, -.8, .7, .7, .7, "#c3a6ff", GLOW); }},
      "agy-claude": {pos: [11.9, 0, 2], yaw: 0, way: [hub, [7, 0, 5.4], [11.8, 0, 5.4]], rest: [7.2, 0, 10.9], restYaw: .1, prop: s => { s.box(2.1, 0, -.4, .7, .6, .7, "#b8643e"); s.box(2.1, .6, -.4, 1, 1, 1, "#3f8f6a", LEAF); }}
    },
    jarvis: {pos: [10.3, .3, 9.7], yaw: Math.PI / 4, hold: [9.7, 0, 11.3], way: [hub], plate: [0, 3.7, 0]},
    gate: {pos: [13, 0, 8.2], yaw: Math.PI / 4, way: [hub, [9, 0, 6]]},
    boss: {pos: [2, 1.2, 2], yaw: Math.PI / 4, way: [hub, [5, 0, 5]], plate: [0, 6.3, -1.5]},
    pile: {pos: [13.3, 0, 13.1], plate: [13.4, -.6, 15.6], side: -1, way: [hub, [11.5, 0, 11.6]]},
    lounge: {way: [[6.4, 0, 9.6]]},
    build(s) {
      const inside = (x, z) => x > -1 && x < 15 && z > -1 && z < 15;
      const height = (x, z) => {
        if (inside(x, z)) return -1;
        const out = Math.max(-1 - x, x - 15, -1 - z, z - 15, 0);
        return -1.2 - out * 1.05 - s.noise(x * .5, z * .5) * 2.6 + s.noise(x * 1.3, z * 1.3);
      };
      s.ground(-13, 26, -13, 26, height, (h, x, z) => { const r = s.noise(x * 1.5, z * 1.5); return [r > .74 ? "#6d7894" : "#dfe8f6", "#5b6684"]; }, -10);
      // floor, plinth, glass walls
      s.box(7, -1, 7, 15, .8, 15, "#39435c"); s.box(7, -.2, 7, 14.4, .2, 14.4, "#9b7350", WOOD);
      s.box(7, -.22, 14.35, 14.8, .1, .12, "#bfe6ff", GLOW); s.box(14.35, -.22, 7, .12, .1, 14.8, "#bfe6ff", GLOW);
      for (let i = 0; i <= 4; i++) { const k = i * 3.55; s.box(-.1, 0, k, .22, 5, .22, "#2b3550"); s.box(k, 0, -.1, .22, 5, .22, "#2b3550"); }
      s.box(-.1, 5, 7, .4, .3, 14.6, "#2b3550"); s.box(7, 5, -.1, 14.6, .3, .4, "#2b3550");
      s.box(-.1, 0, 7.1, .08, 5, 14.2, "#a9c8ff", GLASS); s.box(7.1, 0, -.1, 14.2, 5, .08, "#a9c8ff", GLASS);
      // the owner's corner, a floor higher
      s.box(2.1, 0, 2.1, 4.2, 1.2, 4.2, "#4a5674"); s.box(2.1, 1.14, 2.1, 4, .07, 4, "#b08560", WOOD);
      s.box(2.1, 1.0, 4.22, 4.2, .1, .06, "#ffd9a8", GLOW); s.box(4.22, 1.0, 2.1, .06, .1, 4.2, "#ffd9a8", GLOW);
      const step = s.from([3.9, 0, 3.9], Math.PI / 4);
      step.box(0, 0, .9, 1.8, .8, .6, "#5d6b8c"); step.box(0, 0, 1.5, 1.8, .4, .6, "#5d6b8c");
      // Jarvis' table of light
      const pad = s.from([10.3, 0, 9.7], Math.PI / 4);
      pad.box(0, 0, 0, 2.6, .3, 2.6, "#4a5674"); pad.box(0, .3, 0, 2.2, .03, 2.2, "#8fdfe8", GLOW); pad.box(0, .31, 0, 2, .05, 2, "#39435c");
      s.lamp([10.3, 2.4, 11.4], "#a8f4ff", 2.6); s.lamp([7.5, 4.6, 5.5], "#ffd2a0", 9); s.lamp([4.5, 4.6, 9.5], "#ffd2a0", 6); s.lamp([12.5, 4.4, 5], "#ffd2a0", 5);
      // the hearth
      s.box(7.2, 0, 12.4, 4.8, .06, 4, "#46568a"); s.box(7.2, 0, 12.3, 1.3, .3, 1.3, "#5a6076");
      [[5.6, 13], [7.4, 13.8], [8.9, 12.2], [7.2, 10.8]].forEach(([x, z]) => s.box(x, 0, z, 1, .42, 1, "#7d6bc4"));
      s.lamp([7.2, 1.5, 12.3], "#ff9a4c", 5);
      s.box(13.3, -.02, 13.1, 2.6, .1, 2.6, "#5a6884");
      [[-4, 16, 1], [2, 18, 1.2], [18, 1, 1.1], [18.5, 8, .9], [9, 19, .9], [-4.5, 5, 1.1], [6, -5, 1.1], [12, -5, .9]].forEach(([x, z, k]) => s.pine(x, Math.round(height(x + .01, z + .01)) - .3, z, k));
    },
    live(t, b) {
      for (let i = 0; i < 5; i++) { const u = (t * 1.1 + i * .37) % 1; b(7.2 + Math.sin(i * 2.4) * .25, .3 + u * 1.1, 12.3 + Math.cos(i * 2.4) * .25, .42 * (1 - u) + .08, .38, .42 * (1 - u) + .08, u < .35 ? "#ffd98a" : u < .7 ? "#ff9a4c" : "#e4572e", GLOW); }
      // snow in the air
      for (let i = 0; i < 70; i++) { const y = 12 - (t * .7 + i * 1.37) % 20; const x = -10 + (i * 7.3) % 34, z = -10 + (i * 11.9) % 34; if (y > 5 || x < -1 || z < -1 || x > 15 || z > 15) b(x + Math.sin(t * .5 + i) * .4, y, z, .1, .1, .1, "#dfe8ff", GLOW); }
    }
  };
})();
