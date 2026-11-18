/*! PointillViz: the home page's field of points. No dependencies.
 *
 * The resting field of the Tool Store's gallery (store.pointillviz.com, assets/field.js).
 * HOME_FIELD.start(el) lays a lattice of points in the homepage's case colours behind a
 * bar. They swell over soft domains, as on a map of cell types, and under the pointer,
 * as under the viewer's Lens.
 *
 * WebGL2 draws the points. Without it the field is painted once on a 2D canvas; without
 * that nothing is drawn and the page is unchanged. With prefers-reduced-motion it holds
 * still. The loop stops when the page or the bar is hidden.
 */
(() => {
  'use strict';

  const doc = document;
  const reduceMQ = window.matchMedia('(prefers-reduced-motion: reduce)');
  const TAU = Math.PI * 2;
  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
  const smooth = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };

  /* ---------------------------------------------------------------- colour */

  // The case colours in hue order, as on the websites, so that a mix never passes
  // through grey: they are blended in OKLab.
  const CASE_COLOURS = ['#E2B25A', '#FF8A3D', '#FF5FA2', '#A77BFF', '#43C7F0', '#6FE0BD'];
  const toLin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const toGam = (c) => { const v = clamp(c, 0, 1); return v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055; };
  function oklab(hex) {
    const n = parseInt(hex.trim().slice(1), 16);
    const r = toLin((n >> 16 & 255) / 255), g = toLin((n >> 8 & 255) / 255), b = toLin((n & 255) / 255);
    const l = Math.cbrt(0.4122 * r + 0.5363 * g + 0.0514 * b);
    const m = Math.cbrt(0.2119 * r + 0.6807 * g + 0.1074 * b);
    const s = Math.cbrt(0.0883 * r + 0.2817 * g + 0.6300 * b);
    return [0.2105 * l + 0.7936 * m - 0.0041 * s, 1.9780 * l - 2.4286 * m + 0.4506 * s, 0.0259 * l + 0.7828 * m - 0.8087 * s];
  }
  function fromLab(L, a, b) {
    const l = (L + 0.3963 * a + 0.2158 * b) ** 3, m = (L - 0.1056 * a - 0.0639 * b) ** 3, s = (L - 0.0895 * a - 1.2915 * b) ** 3;
    return [toGam(4.0767 * l - 3.3077 * m + 0.2310 * s), toGam(-1.2684 * l + 2.6098 * m - 0.3414 * s), toGam(-0.0042 * l - 0.7034 * m + 1.7076 * s)];
  }
  function caseRamp(size = 512) {
    const stops = CASE_COLOURS.map(oklab);
    const out = new Float32Array(size * 3);
    for (let i = 0; i < size; i++) {
      const p = (i / size) * stops.length;
      const a = stops[Math.floor(p) % stops.length], b = stops[(Math.floor(p) + 1) % stops.length];
      const f = smooth(0.12, 0.88, p - Math.floor(p));
      const rgb = fromLab(a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f);
      out[i * 3] = rgb[0]; out[i * 3 + 1] = rgb[1]; out[i * 3 + 2] = rgb[2];
    }
    return out;
  }

  /* ---------------------------------------------------------------- drawing */

  const STRIDE = 7; // x, y, radius, r, g, b, a

  const VS = `#version 300 es
layout(location=0) in vec2 aPos;
layout(location=1) in float aRad;
layout(location=2) in vec4 aCol;
uniform vec2 uRes;
uniform float uDpr;
out vec4 vCol;
out float vRad;
out float vSize;
void main() {
  vec2 c = aPos / uRes * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);
  vRad = aRad * uDpr;
  vSize = vRad * 2.0 + 2.0;
  gl_PointSize = aRad > 0.0 ? vSize : 0.0;
  vCol = aCol;
}`;
  const FS = `#version 300 es
precision mediump float;
in vec4 vCol;
in float vRad;
in float vSize;
out vec4 o;
void main() {
  float d = length(gl_PointCoord - 0.5) * vSize;
  float a = clamp(vRad - d + 0.5, 0.0, 1.0) * vCol.a;
  if (a < 0.004) discard;
  o = vec4(vCol.rgb * a, a);
}`;

  function glRenderer(canvas) {
    let gl = null;
    try {
      gl = canvas.getContext('webgl2', { alpha: true, antialias: false, depth: false, stencil: false, premultipliedAlpha: true, powerPreference: 'low-power' });
    } catch (e) { gl = null; }
    if (!gl) return null;
    let uRes = null, uDpr = null, capacity = 0, sized = null;
    const setup = () => {
      const shader = (type, src) => { const sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh); return sh; };
      const prog = gl.createProgram();
      gl.attachShader(prog, shader(gl.VERTEX_SHADER, VS));
      gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, FS));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return false;
      gl.useProgram(prog);
      uRes = gl.getUniformLocation(prog, 'uRes');
      uDpr = gl.getUniformLocation(prog, 'uDpr');
      gl.bindVertexArray(gl.createVertexArray());
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      const bytes = STRIDE * 4;
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, bytes, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, bytes, 8);
      gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, bytes, 12);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.clearColor(0, 0, 0, 0);
      capacity = 0;
      return true;
    };
    if (!setup()) return null;
    const api = {
      moving: true,
      onRestore: null,
      size(w, h, dpr) {
        sized = [w, h, dpr];
        canvas.width = Math.max(1, Math.round(w * dpr));
        canvas.height = Math.max(1, Math.round(h * dpr));
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.uniform2f(uRes, w, h);
        gl.uniform1f(uDpr, dpr);
      },
      draw(buf, n) {
        if (buf.byteLength > capacity) { gl.bufferData(gl.ARRAY_BUFFER, buf.byteLength, gl.DYNAMIC_DRAW); capacity = buf.byteLength; }
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, buf, 0, n * STRIDE);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.POINTS, 0, n);
      },
    };
    // A browser may take a context back (too many open, a GPU restart) and return it later.
    canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
    canvas.addEventListener('webglcontextrestored', () => {
      if (!setup()) return;
      if (sized) api.size(...sized);
      if (api.onRestore) api.onRestore();
    });
    return api;
  }

  // Without WebGL2: one still frame, drawn on a 2D canvas.
  function stillRenderer(canvas) {
    const ctx = canvas.getContext && canvas.getContext('2d');
    if (!ctx) return null;
    let dpr = 1;
    return {
      moving: false,
      size(w, h, d) {
        dpr = d;
        canvas.width = Math.max(1, Math.round(w * d));
        canvas.height = Math.max(1, Math.round(h * d));
      },
      draw(buf, n) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        for (let i = 0; i < n; i++) {
          const o = i * STRIDE;
          if (buf[o + 6] < 0.01 || buf[o + 2] <= 0) continue;
          ctx.fillStyle = `rgba(${buf[o + 3] * 255 | 0},${buf[o + 4] * 255 | 0},${buf[o + 5] * 255 | 0},${buf[o + 6]})`;
          ctx.beginPath();
          ctx.arc(buf[o], buf[o + 1], buf[o + 2], 0, TAU);
          ctx.fill();
        }
      },
    };
  }

  /* ---------------------------------------------------------------- the field */

  const LENS = 130;   // how far the swell under the pointer reaches, in px

  const T0 = performance.now(); // one clock: two fields of one size show the same points

  function start(host, opts = {}) {
    const canvas = doc.createElement('canvas');
    canvas.className = 'home-field';
    canvas.setAttribute('aria-hidden', 'true');
    host.prepend(canvas);
    const R = glRenderer(canvas) || stillRenderer(canvas);
    if (!R) { canvas.remove(); return; }

    const ramp = caseRamp();
    const LUT = ramp.length / 3;

    let W = 0, H = 0, D = 1, pitch = 8, N = 0, tickNo = 0;
    let restX, restY, rad, cr, cg, cb, ca, side, swell, hue, buf;
    const t0 = T0;
    let last = performance.now(), raf = 0, frame = 0, busyUntil = 0, built = false;
    let inView = true;
    const ptr = { x: -1e5, y: -1e5, on: false, k: 0 };

    function build() {
      const box = host.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      if (built && box.width === W && box.height === H && dpr === D) return;
      W = box.width; H = box.height; D = dpr;
      R.size(W, H, D);
      const narrow = W < 760;
      pitch = narrow ? 8 : 9;
      const rowH = pitch * 0.866;
      const lx = [], ly = [];
      for (let row = 0, py = rowH * 0.25; py < H + rowH; row++, py += rowH) {
        for (let px = (row % 2) * pitch * 0.5; px < W + pitch; px += pitch) { lx.push(px); ly.push(py); }
      }
      N = lx.length;
      restX = Float32Array.from(lx); restY = Float32Array.from(ly);
      rad = new Float32Array(N); cr = new Float32Array(N); cg = new Float32Array(N); cb = new Float32Array(N); ca = new Float32Array(N);
      side = new Float32Array(N); swell = new Float32Array(N); hue = new Float32Array(N);
      buf = new Float32Array(N * STRIDE);
      for (let i = 0; i < N; i++) {
        const u = restX[i] / W, v0 = 1 - restY[i] / H;
        // The wordmark stands in the middle: the field is full to either side of it
        // and quieter behind it, and evenly quiet on a narrow screen.
        const d = Math.abs(u - 0.5) * 2;   // 0 in the middle, 1 at either edge
        side[i] = narrow ? 0.2 + 0.3 * smooth(0, 0.9, v0) * (0.5 + 0.5 * d) : 0.3 + 0.7 * smooth(0.3, 0.95, d);
      }
      built = true;
    }

    function step(now, instant) {
      const dt = instant ? 1 : Math.min(0.034, (now - last) / 1000);
      last = now;
      const t = reduceMQ.matches ? 8 : (now - t0) / 1000;
      ptr.k = instant ? 0 : ptr.k + ((ptr.on ? 1 : 0) - ptr.k) * (1 - Math.exp(-dt * 8));
      const lens2 = LENS * LENS, lensK = ptr.k;
      const settled = instant || t > 2;
      const ease = instant ? 1 : 1 - Math.exp(-dt * 9);
      // The swell and the hue move slowly: once the field is up, half of it each frame.
      const half = ++tickNo & 1;
      let rowY = -1, rowFoot = 0, rowV = 0, rowHue = 0;
      for (let i = 0; i < N; i++) {
        const tx = restX[i], ty = restY[i];
        if (ty !== rowY) {
          rowY = ty;
          rowV = ty / H;
          // The points thin out towards the foot of the host, so that it has no edge.
          rowFoot = 1 - smooth(0.66, 1, rowV);
          rowHue = 0.03 * Math.sin(rowV * 6 + t * 0.07);
        }
        const u = tx / W, v = rowV;
        if (!settled || instant || (i & 1) === half) {
          // Two slow warps make soft domains, as on a map of cell types; the points
          // swell over them like a halftone.
          const w1 = Math.sin(v * 3.1 + 1.7 * u + t * 0.13);
          const w2 = Math.sin(u * 7.3 + 1.2 * v - t * 0.1);
          const n = 0.5 + 0.5 * Math.sin(u * 7 + 1.25 * w1 + t * 0.17) * Math.cos(v * 4.6 + 0.9 * w2 - t * 0.12);
          swell[i] = n * n * (3 - 2 * n);
          // The colours mirror about the middle: the same ones to the left as to the right.
          const d = Math.abs(u - 0.5) * 2;
          hue[i] = 0.45 + 0.45 * d + 0.055 * Math.sin(v * 3.1 + 1.7 * d + t * 0.13) + 0.045 * Math.sin(d * 7.3 + 1.2 * v - t * 0.1);
        }
        const sw = swell[i];
        const intro = settled ? 1 : smooth(0, 1, t * 1.5 - (1 - u) * 0.9);
        const mask = side[i] * rowFoot * intro;
        const tr = pitch * (0.04 + 0.44 * sw) * (0.32 + 0.68 * mask);
        const ta = mask * (0.2 + 0.8 * sw);
        const li = (clamp(hue[i] + rowHue, 0, 0.999) * LUT | 0) * 3;
        let rr = tr, aa = ta;
        if (lensK > 0.01 && ta > 0) {
          const ex = tx - ptr.x, ey = ty - ptr.y;
          const d2 = ex * ex + ey * ey;
          if (d2 < lens2) {
            const g = (1 - Math.sqrt(d2) / LENS) ** 2 * lensK;
            // Points swell until they touch, never over each other.
            rr = tr + (pitch * 0.47 - tr) * g * 0.92;
            aa = Math.min(1, ta + 0.8 * g);
          }
        }
        rad[i] += (rr - rad[i]) * ease;
        cr[i] += (ramp[li] - cr[i]) * ease;
        cg[i] += (ramp[li + 1] - cg[i]) * ease;
        cb[i] += (ramp[li + 2] - cb[i]) * ease;
        ca[i] += (aa - ca[i]) * ease;
        const o = i * STRIDE;
        buf[o] = tx; buf[o + 1] = ty; buf[o + 2] = rad[i];
        buf[o + 3] = cr[i]; buf[o + 4] = cg[i]; buf[o + 5] = cb[i]; buf[o + 6] = ca[i];
      }
      R.draw(buf, N);
    }

    function tick(now) {
      raf = requestAnimationFrame(tick);
      // The resting drift is slow: every second frame is enough for it.
      if (now > busyUntil && now - t0 > 2500 && frame++ & 1) return;
      step(now, false);
    }

    function sync() {
      const run = R.moving && inView && doc.visibilityState === 'visible' && !reduceMQ.matches;
      if (run && !raf) { last = performance.now(); raf = requestAnimationFrame(tick); }
      if (!run && raf) { cancelAnimationFrame(raf); raf = 0; }
      if (!run && built) step(performance.now(), true);
    }

    build();
    if (opts.settled && built) step(performance.now(), true); // up at once, no entrance
    sync();

    if ('ResizeObserver' in window) {
      let pending = 0;
      new ResizeObserver(() => {
        cancelAnimationFrame(pending);
        pending = requestAnimationFrame(() => { build(); sync(); });
      }).observe(host);
    }
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(([e]) => { inView = e.isIntersecting; sync(); }).observe(host);
    }
    doc.addEventListener('visibilitychange', sync);
    reduceMQ.addEventListener('change', sync);
    R.onRestore = () => { if (!raf && built) step(performance.now(), true); };

    // The Lens: points swell under the pointer, as under the viewer's Lens.
    window.addEventListener('pointermove', (e) => {
      if (e.pointerType !== 'mouse') return;
      const box = host.getBoundingClientRect();
      ptr.x = e.clientX - box.left;
      ptr.y = e.clientY - box.top;
      const on = e.clientY >= box.top && e.clientY <= box.bottom;
      if (on) busyUntil = performance.now() + 900;
      ptr.on = on;
    }, { passive: true });
  }

  window.HOME_FIELD = { start };
})();
