// ---------------------------------------------------------------------------
// volcanoScale.js — the axes both volcano plots draw on: Genes > Analysis >
// Differential Expression (diffexp.js) and the lasso Compare panel's Diff
// genes (compare.js).
//
// A volcano's two axes run over very unequal data. On a big comparison most
// −log10 FDR values lie in the tens to the thousands while the line that
// decides significance sits at 1.3, and a gene expressed in only one group has
// a fold change that is nothing but the pseudocount (±20–30). On linear axes
// the first squashes every gene that does not pass into a hairline on the x
// axis — the plot looks as if every gene were significant — and the second
// squeezes the cloud into the middle, unless both are pinned to the edges.
//
// So both axes are COMPRESSED, continuously and monotonically:
//
//   evidence  v ≥ 0  ->  log10(1 + v / C)       linear near 0, log above
//   effect    x      ->  sign(x)·log2(1 + |x|)  ±1 stays ±1, ±3 is ±2, ±15 is ±4
//
// Every gene is drawn where it is — nothing is pinned to an edge — and the
// threshold zone near the origin keeps real room. Ticks are labelled in the
// data's own units, so the reader never converts anything.
//
// A gene expressed in only one of the two groups has no fold change worth the
// name: it is drawn in a side RAIL beyond its end of the x axis ("only in A"
// on the right, "only in B" on the left), still at its true height.
//
// Pure functions, no DOM, no state: both plots and their tests share them.
// ---------------------------------------------------------------------------
const VOLCANO_SCALE = {
  // The knee of the evidence axis. FDR 0.05 (1.3) sits at log10(3.6) = 0.56,
  // FDR 1e-10 at 1.3 and 1e-300 at 2.8: the threshold zone keeps about a sixth
  // of the height when the strongest gene is at 1e-2000, a seventh at 1e-5000.
  C: 0.5,

  ev(v) {
    return Number.isFinite(v) && v > 0 ? Math.log10(1 + v / this.C) : 0;
  },
  evInv(t) {
    return t > 0 ? this.C * (Math.pow(10, t) - 1) : 0;
  },
  fc(x) {
    if (!Number.isFinite(x) || x === 0) return 0;
    const a = Math.log2(1 + Math.abs(x));
    return x < 0 ? -a : a;
  },
  fcInv(t) {
    if (!Number.isFinite(t) || t === 0) return 0;
    const a = Math.pow(2, Math.abs(t)) - 1;
    return t < 0 ? -a : a;
  },

  // "a" when only group A expresses the gene, "b" when only group B does,
  // null otherwise. Shares as fractions or percentages alike: only > 0 counts.
  onlyIn(pctA, pctB) {
    const a = Number(pctA) > 0, b = Number(pctB) > 0;
    if (a && !b) return "a";
    if (b && !a) return "b";
    return null;
  },

  // A small deterministic offset in [-0.5, 0.5) for spreading the genes of a
  // rail across its width: a pure function of the gene's index (golden-ratio
  // sequence), so a redraw puts every mark back where it was.
  jitter(i) {
    return ((i * 0.618033988749895) % 1) - 0.5;
  },

  // Tick values for an axis that shows [lo, hi] in DISPLAY units, as
  // [{ v, t }]: v in data units (the label), t in display units (the
  // position). Candidates come from a fixed ladder — evidence: 0, 1, 2, 5, 10,
  // 20, 50 …; effect: 0, ±0.5, ±1, ±2, ±4, ±8 … — and a zoomed view that holds
  // fewer than three of them gets a plain linear ladder in data units instead.
  // They are taken in order of rank (0 and the round values first) while each
  // stays at least `minGap` px from every tick already taken, so the labels
  // never collide whatever the zoom — and no more than `maxCount`, so a wide
  // plot is not crowded either (on the fold-change axis the ± pairs come in
  // together, so an odd cap keeps the home view symmetric).
  ticks(axis, lo, hi, toPx, minGap, maxCount = 7) {
    const ev = axis === "ev";
    const fwd = ev ? (v) => this.ev(v) : (v) => this.fc(v);
    const inv = ev ? (t) => this.evInv(t) : (t) => this.fcInv(t);
    const eps = (hi - lo) * 1e-9;
    const cands = [];
    const add = (v, rank) => {
      const t = fwd(v);
      if (t >= lo - eps && t <= hi + eps && !cands.some(c => c.v === v)) cands.push({ v, t, rank });
    };
    if (ev) {
      add(0, 0);
      for (let e = -1; e <= 6; e++) {
        const d = Math.pow(10, e);
        add(+(1 * d).toPrecision(6), e >= 0 ? 1 : 3);
        add(+(5 * d).toPrecision(6), e >= 0 ? 2 : 4);
        add(+(2 * d).toPrecision(6), e >= 0 ? 3 : 5);
      }
    } else {
      add(0, 0);
      for (const [m, rank] of [[1, 1], [4, 1], [16, 1], [2, 2], [8, 2], [32, 2],
                               [0.5, 3], [64, 3], [0.25, 4], [128, 4]]) {
        add(m, rank); add(-m, rank);
      }
    }
    if (cands.length < 3) {
      // Deep zoom: a linear ladder in data units over what the view shows.
      const dLo = inv(lo), dHi = inv(hi), span = dHi - dLo;
      if (span > 0) {
        const raw = span / 4, e = Math.floor(Math.log10(raw));
        const m = raw / Math.pow(10, e);
        const step = (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * Math.pow(10, e);
        for (let k = Math.ceil(dLo / step); k * step <= dHi + step * 1e-9; k++) {
          const v = +(k * step).toPrecision(12);
          add(v, Math.abs(k) % 2 ? 2 : 1);
        }
      }
    }
    cands.sort((a, b) => a.rank - b.rank || Math.abs(a.v) - Math.abs(b.v));
    const kept = [];
    for (const c of cands) {
      if (kept.length >= maxCount) break;
      const px = toPx(c.t);
      if (kept.every(k => Math.abs(k.px - px) >= minGap)) kept.push({ ...c, px });
    }
    return kept.sort((a, b) => a.t - b.t).map(({ v, t }) => ({ v, t }));
  },

  // A tick label: integers as they are (10k and up shortened), other values
  // with the decimals they need — enough for the close ticks of a deep zoom.
  label(v) {
    if (v === 0) return "0";
    const a = Math.abs(v);
    if (a >= 10000) return `${v < 0 ? "-" : ""}${+(a / 1000).toPrecision(3)}k`;
    if (Number.isInteger(v)) return String(v);
    return String(+v.toPrecision(6));
  },
};

if (typeof globalThis !== "undefined") globalThis.VOLCANO_SCALE = VOLCANO_SCALE;
