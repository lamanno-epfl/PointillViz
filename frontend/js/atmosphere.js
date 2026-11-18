// PointillViz — home-page ambient effects.
// Living cellular constellation: drifting particle field that gathers around
// the cursor, with thin hairlines between nearby points and a fraction
// "phosphor" pulsing.
//
// Cheap: ~120 particles, no shaders, 60 fps on a laptop.

const ATMOS = {
  particles: [],
  rafId: null,
  mouse: { x: -1e6, y: -1e6 },
  N: 140,
  width: 0, height: 0,

  init() {
    const canvas = document.getElementById("constellation-canvas");
    if (!canvas) return;
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this._resize();
    addEventListener("resize", () => this._resize());
    addEventListener("mousemove", e => {
      this.mouse.x = e.clientX;
      this.mouse.y = e.clientY;
    });
    addEventListener("mouseleave", () => {
      this.mouse.x = -1e6; this.mouse.y = -1e6;
    });
    this._seed();
    this._loop();
  },

  stop() {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = null;
  },

  resume() {
    if (!this.rafId) this._loop();
  },

  _resize() {
    if (!this.canvas) return;
    const dpr = Math.min(2, devicePixelRatio || 1);
    this.canvas.width = innerWidth * dpr;
    this.canvas.height = innerHeight * dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.width = innerWidth;
    this.height = innerHeight;
  },

  _seed() {
    const ps = [];
    for (let i = 0; i < this.N; i++) {
      ps.push({
        x: Math.random() * this.width,
        y: Math.random() * this.height,
        vx: (Math.random() - 0.5) * 0.25,
        vy: (Math.random() - 0.5) * 0.25,
        r: 1 + Math.random() * 1.4,
        phosphor: Math.random() < 0.12,    // glowing minority
        phase: Math.random() * Math.PI * 2,
      });
    }
    this.particles = ps;
  },

  _loop() {
    const isLight = document.body.classList.contains("theme-light");
    const ctx = this.ctx;
    const w = this.width, h = this.height;
    ctx.clearRect(0, 0, w, h);

    const inkColor    = isLight ? "rgba(40,30,18,0.5)"   : "rgba(239,230,210,0.5)";
    const hairColor   = isLight ? "rgba(40,30,18,0.10)"  : "rgba(239,230,210,0.10)";
    const phosphorCol = isLight ? "rgba(111,224,189,0.7)": "rgba(111,224,189,0.85)";
    const cursorPull  = 220;
    const pullStrength = 0.0009;

    // Update positions
    for (const p of this.particles) {
      // Gentle drift
      p.x += p.vx;
      p.y += p.vy;
      // Gather toward cursor
      const dx = this.mouse.x - p.x;
      const dy = this.mouse.y - p.y;
      const d2 = dx*dx + dy*dy;
      if (d2 < cursorPull * cursorPull && d2 > 1) {
        p.vx += dx * pullStrength;
        p.vy += dy * pullStrength;
      }
      // Friction
      p.vx *= 0.98; p.vy *= 0.98;
      // Wrap
      if (p.x < -8) p.x = w + 8;
      if (p.x > w + 8) p.x = -8;
      if (p.y < -8) p.y = h + 8;
      if (p.y > h + 8) p.y = -8;
      p.phase += 0.04;
    }

    // Hairlines between close particles
    ctx.strokeStyle = hairColor;
    ctx.lineWidth = 0.6;
    for (let i = 0; i < this.particles.length; i++) {
      const a = this.particles[i];
      for (let j = i + 1; j < this.particles.length; j++) {
        const b = this.particles[j];
        const dx = a.x - b.x, dy = a.y - b.y;
        const d2 = dx*dx + dy*dy;
        if (d2 < 100 * 100) {
          const alpha = 1 - Math.sqrt(d2) / 100;
          ctx.globalAlpha = alpha * 0.4;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
      }
    }
    ctx.globalAlpha = 1;

    // Particles
    for (const p of this.particles) {
      if (p.phosphor) {
        const pulse = 0.6 + 0.4 * Math.sin(p.phase);
        ctx.fillStyle = phosphorCol;
        ctx.shadowBlur = 8 * pulse;
        ctx.shadowColor = phosphorCol;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r * 1.4, 0, Math.PI * 2);
        ctx.fill();
        ctx.shadowBlur = 0;
      } else {
        ctx.fillStyle = inkColor;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    this.rafId = requestAnimationFrame(() => this._loop());
  },
};

// Plate spotlight: track cursor inside each plate and update CSS vars.
// Pointer-responsive specular reflection for the Liquid-Glass cards.
//
// ONE delegated pointermove listener on the grid container (not one per card),
// so re-renders from sort/filter never stack listeners and deleted cards need
// no teardown. The hovered card's rectangle is measured ONCE when the pointer
// first enters it (never on every raw event), updates are coalesced to at most
// one per animation frame, and scheduling stops the moment the pointer leaves a
// card — no rAF runs while the grid is idle. Writes only --glass-x / --glass-y
// on the active card, which position the .plate-spot reflection gradient (CSS).
function initPlateSpotlights(rootSel) {
  const root = document.querySelector(rootSel);
  if (!root || root._glassWired) return;   // idempotent: renderGrid() calls this every render
  root._glassWired = true;

  let raf = 0, activeCard = null, rect = null, px = 0, py = 0;

  const apply = () => {
    raf = 0;
    if (!activeCard || !rect) return;
    activeCard.style.setProperty("--glass-x", ((px - rect.left) / rect.width * 100).toFixed(1) + "%");
    activeCard.style.setProperty("--glass-y", ((py - rect.top) / rect.height * 100).toFixed(1) + "%");
  };
  const stop = () => { if (raf) { cancelAnimationFrame(raf); raf = 0; } activeCard = null; rect = null; };

  root.addEventListener("pointermove", (e) => {
    const card = e.target.closest(".plate");
    if (!card) { stop(); return; }
    if (card !== activeCard) { activeCard = card; rect = card.getBoundingClientRect(); }  // measure once per card
    px = e.clientX; py = e.clientY;
    if (!raf) raf = requestAnimationFrame(apply);
  });
  // Pointer left a card (to another card, to gaps, or out of the grid): stop
  // scheduling. The reflection itself fades out via the CSS :hover opacity rule.
  root.addEventListener("pointerout", (e) => {
    const to = e.relatedTarget && e.relatedTarget.closest ? e.relatedTarget.closest(".plate") : null;
    if (activeCard && to !== activeCard) { if (raf) { cancelAnimationFrame(raf); raf = 0; } if (!to) activeCard = null; }
  });
  root.addEventListener("pointerleave", stop);
}
