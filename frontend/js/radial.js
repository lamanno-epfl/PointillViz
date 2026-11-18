// Shared declarative radial outputs. No plugin markup or executable UI is accepted.
const RADIAL = (() => {
  const NS = 'http://www.w3.org/2000/svg';
  const palette = ['#65c6c4', '#eea46c', '#a496e0', '#dc789a', '#98c77e', '#79b1ea', '#dfca70'];
  const finite = v => typeof v === 'number' && Number.isFinite(v);
  const fmt = v => finite(v) ? Number(v.toPrecision(4)).toString() : 'unmeasured';
  function el(tag, cls, text) {
    const e = document.createElement(tag); if (cls) e.className = cls;
    if (text != null) e.textContent = text; return e;
  }
  function svg(tag, attrs = {}, text) {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    if (text != null) e.textContent = text; return e;
  }
  const color = (c, i) => /^#[a-f0-9]{6}$/i.test(c || '') ? c : palette[i % palette.length];
  const theme = (name, fallback) => typeof getComputedStyle === 'function' ? getComputedStyle(document.body).getPropertyValue(name).trim() || fallback : fallback;
  const nodeLabel = n => n.group ? `${n.group}: ${n.label}` : n.label;
  const point = (a, r, cx = 210, cy = 210) => [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
  function title(e, text) { e.append(svg('title', {}, text)); e.setAttribute('aria-label', text); }
  function download(text, type, name) {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = el('a'); a.href = url; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function exports(host, data, kind) {
    const row = el('div', 'pv-radial-export');
    const save = el('button', 'btn-mini', 'Save SVG'); save.type = 'button';
    save.onclick = () => {
      const charts = Array.from(host.querySelectorAll('svg.pv-radial-svg'));
      const width = 460 * Math.min(3, charts.length), chartHeight = 460 * Math.ceil(charts.length / 3);
      const root = svg('svg', { xmlns: NS, width, height: chartHeight + 140 });
      root.setAttribute('color', theme('--text-primary', '#cbd5e1'));
      root.append(svg('rect', { width, height: chartHeight + 140, fill: theme('--bg-card', '#111827') }));
      root.append(svg('desc', {}, JSON.stringify(data)));
      text(root, width / 2, 24, data.title || (kind === 'radar' ? 'Radial profiles' : 'Chord diagram'), { 'font-size': 16 });
      text(root, width / 2, 45, `${data.units || ''}${data.domain ? ' · shared scale ' + data.domain.join(' to ') : ''}`);
      if (kind === 'radar' && data.layout === 'overlay') {
        data.profiles.forEach((p, i) => text(root, 12 + i % 3 * width / 3, 64 + Math.floor(i / 3) * 14, p.label.slice(0, 24),
          { 'text-anchor': 'start', 'font-size': 10, fill: color(p.color, i) }));
      }
      const top = kind === 'radar' && data.layout === 'overlay' ? Math.max(95, 75 + Math.ceil(data.profiles.length / 3) * 14) : 65;
      root.setAttribute('height', chartHeight + top + 75);
      root.firstChild.setAttribute('height', chartHeight + top + 75);
      charts.forEach((chart, i) => { const copy = chart.cloneNode(true); copy.setAttribute('x', i % 3 * 460); copy.setAttribute('y', top + Math.floor(i / 3) * 460); copy.setAttribute('width', 460); copy.setAttribute('height', 460); root.append(copy); });
      // Full interpretation and values travel in <desc>; visible caption wraps below the panels.
      const words = (data.note || '').split(/\s+/); const lines = []; let line = '';
      words.forEach(w => { if ((line + w).length > width / 6) { lines.push(line); line = ''; } line += w + ' '; });
      if (line) lines.push(line);
      lines.slice(0, 4).forEach((line, i) => text(root, 12, top + chartHeight + 15 + i * 14, line, { 'text-anchor': 'start', 'font-size': 10 }));
      download(new XMLSerializer().serializeToString(root), 'image/svg+xml', `${kind}.svg`);
    };
    const csv = el('button', 'btn-mini', 'Save values'); csv.type = 'button';
    csv.onclick = () => {
      const rows = kind === 'radar'
        ? [['Profile', 'Axis', data.units || 'Value'], ...data.profiles.flatMap(p => data.axes.map((a, i) => [p.label, a, p.values[i] ?? '']))]
        : [['Source', 'Target', data.units || 'Count', 'Score'], ...data.links.map(l => [nodeLabel(data.nodes[l.source]), nodeLabel(data.nodes[l.target]), l.value, l.score ?? ''])];
      const quote = v => '"' + String(v).replace(/"/g, '""') + '"';
      download(rows.map(r => r.map(quote).join(',')).join('\n'), 'text/csv', `${kind}.csv`);
    };
    row.append(save, csv); host.append(row);
  }
  function base(label) {
    const s = svg('svg', { viewBox: '0 0 420 420', class: 'pv-radial-svg', role: 'img', 'aria-label': label });
    s.setAttribute('color', theme('--text-primary', '#cbd5e1'));
    // Explicit colors keep exported SVGs independent of the app stylesheet.
    s.append(svg('rect', { width: 420, height: 420, rx: 8, fill: theme('--bg-card', '#111827') }));
    return s;
  }
  function text(s, x, y, label, attrs = {}) {
    const e = svg('text', { x, y, fill: 'currentColor', 'font-family': 'sans-serif', 'font-size': 11, 'text-anchor': 'middle', ...attrs }, label);
    s.append(e); return e;
  }
  function radar(host, data, options = {}) {
    host.replaceChildren();
    if (data.title) host.append(el('h5', 'pvt-out-title', data.title));
    if (data.axes.length < 3 || !data.profiles.length) { host.append(el('p', 'muted', 'Choose at least three spokes and one profile.')); return; }
    const lo = data.domain[0], hi = data.domain[1];
    const domainText = `${data.units || 'Value'} · shared scale ${fmt(lo)} to ${fmt(hi)}${lo < 0 ? ' · dashed ring = zero' : ''}`;
    // What the values mean (denominators, what sums to 100%) is read through a
    // "?" at the end of the scale line, never as a paragraph (paramHelp.js).
    const scale = el('p', 'pv-radial-note', domainText);
    const help = data.note && globalThis.PARAM_HELP ? globalThis.PARAM_HELP.button(data.title || 'Radar profiles', data.note) : null;
    if (help) scale.append(' ', help);
    host.append(scale);
    const grid = el('div', `pv-radial-grid ${data.layout === 'overlay' ? 'pv-radial-overlay' : ''}`);
    const groups = data.layout === 'overlay' ? [data.profiles] : data.profiles.map(p => [p]);
    groups.forEach(profiles => {
      const label = profiles.length === 1 ? profiles[0].label : 'Compared profiles';
      const s = base(label); text(s, 210, 25, label, { 'font-size': 14, fill: 'currentColor' });
      const R = 132, cy = 215, n = data.axes.length;
      const angle = i => -Math.PI / 2 + i * Math.PI * 2 / n;
      const radius = v => (v - lo) / (hi - lo) * R;
      for (let k = 1; k <= 4; k++) {
        s.append(svg('circle', { cx: 210, cy, r: R * k / 4, fill: 'none', stroke: '#405064', 'stroke-width': 0.7 }));
        text(s, 215, cy - R * k / 4 - 3, fmt(lo + (hi - lo) * k / 4), { 'text-anchor': 'start', 'font-size': 9 });
      }
      if (lo < 0 && hi > 0) s.append(svg('circle', { cx: 210, cy, r: radius(0), fill: 'none', stroke: '#e2e8f0', 'stroke-dasharray': '4 3' }));
      data.axes.forEach((a, i) => {
        const p = point(angle(i), R, 210, cy), q = point(angle(i), R + 22, 210, cy);
        s.append(svg('line', { x1: 210, y1: cy, x2: p[0], y2: p[1], stroke: '#405064', 'stroke-width': 0.7 }));
        const t = text(s, q[0], q[1], a.length > 18 ? a.slice(0, 16) + '…' : a, { 'font-size': n > 15 ? 8 : 10 }); title(t, a);
      });
      text(s, 215, cy + 12, fmt(lo), { 'font-size': 9, 'text-anchor': 'start' });
      profiles.forEach(p => {
        const c = color(p.color, data.profiles.indexOf(p));
        const values = p.values;
        const pts = values.map((v, i) => finite(v) ? point(angle(i), radius(v), 210, cy) : null);
        if (pts.every(Boolean)) s.append(svg('polygon', { points: pts.map(x => x.join(',')).join(' '), fill: c, 'fill-opacity': 0.14, stroke: c, 'stroke-width': 2 }));
        else pts.forEach((a, i) => { const b = pts[(i + 1) % n]; if (a && b) s.append(svg('line', { x1: a[0], y1: a[1], x2: b[0], y2: b[1], stroke: c, 'stroke-width': 2 })); });
        pts.forEach((pt, i) => {
          if (!pt) return;
          const dot = svg('circle', { cx: pt[0], cy: pt[1], r: 3.5, fill: c, tabindex: 0 });
          title(dot, `${p.label} · ${data.axes[i]}: ${fmt(values[i])} ${data.units || ''}`);
          if (options.onProfile) { dot.style.cursor = 'pointer'; dot.onclick = () => options.onProfile(p); dot.onkeydown = e => { if (e.key === 'Enter') options.onProfile(p); }; }
          s.append(dot);
        });
      });
      grid.append(s);
    });
    host.append(grid);
    const legend = el('div', 'pv-radial-legend');
    data.profiles.forEach((p, i) => { const item = el('span', '', p.label); item.style.color = color(p.color, i); legend.append(item); });
    host.append(legend);
    exports(host, data, 'radar');
  }
  function chord(host, data) {
    host.replaceChildren(); if (data.title) host.append(el('h5', 'pvt-out-title', data.title));
    const s = base(data.title || 'Chord diagram'), links = data.links.filter(l => l.value > 0);
    if (!links.length) { host.append(el('p', 'muted', 'No positive relationships to display.')); return; }
    const totals = data.nodes.map(() => 0);
    links.forEach(l => { totals[l.source] += l.value; totals[l.target] += l.value; });
    const active = totals.filter(v => v > 0).length, gap = Math.min(0.045, 0.6 / active);
    const total = totals.reduce((a, b) => a + b, 0), unit = (2 * Math.PI - gap * active) / total;
    let cursor = -Math.PI / 2;
    const arcs = totals.map(v => { const a = [cursor, cursor + v * unit]; if (v) cursor = a[1] + gap; return a; });
    const positions = arcs.map(a => a[0]), paths = [];
    const arc = (a, b, r) => `A ${r} ${r} 0 ${b - a > Math.PI ? 1 : 0} 1 ${point(b, r).join(' ')}`;
    const scoreMax = Math.max(0.001, ...links.filter(l => finite(l.score)).map(l => Math.abs(l.score)));
    const highlight = i => paths.forEach(({ path, link }) => path.setAttribute('fill-opacity', i == null || link.source === i || link.target === i ? 0.65 : 0.06));
    links.forEach(l => {
      const a = positions[l.source], b = a + l.value * unit; positions[l.source] = b;
      const c = positions[l.target], d = c + l.value * unit; positions[l.target] = d;
      const scoreColor = () => {
        const t = Math.min(1, Math.abs(l.score) / scoreMax), end = l.score >= 0 ? [238,164,108] : [121,177,234];
        return '#' + end.map((v, i) => Math.round([139,149,166][i] * (1-t) + v*t).toString(16).padStart(2,'0')).join('');
      };
      const col = l.color || (finite(l.score) ? scoreColor() : color(data.nodes[l.source].color, l.source));
      const target = data.directed ? `Q 210 210 ${point(c, 132).join(' ')} L ${point((c + d) / 2, 148).join(' ')} L ${point(d, 132).join(' ')}` : `Q 210 210 ${point(c, 145).join(' ')} ${arc(c, d, 145)}`;
      const path = svg('path', { d: `M ${point(a, 145).join(' ')} ${arc(a, b, 145)} ${target} Q 210 210 ${point(a, 145).join(' ')} Z`, fill: col, 'fill-opacity': 0.65, stroke: col, 'stroke-width': 0.4, tabindex: 0 });
      title(path, `${nodeLabel(data.nodes[l.source])} ${data.directed ? '→' : '↔'} ${nodeLabel(data.nodes[l.target])}: ${fmt(l.value)} ${data.units || ''}${finite(l.score) ? ' · score ' + fmt(l.score) : ''}`);
      path.onmouseenter = path.onfocus = () => { paths.forEach(p => p.path.setAttribute('fill-opacity', p.path === path ? 0.95 : 0.08)); };
      path.onmouseleave = path.onblur = () => highlight(null);
      paths.push({ path, link: l }); s.append(path);
    });
    arcs.forEach(([a, b], i) => {
      if (!totals[i]) return;
      const path = svg('path', { d: `M ${point(a, 153).join(' ')} ${arc(a, b, 153)}`, fill: 'none', stroke: color(data.nodes[i].color, i), 'stroke-width': 11, tabindex: 0 });
      title(path, `${nodeLabel(data.nodes[i])}: ${fmt(totals[i])} ribbon endpoints`);
      path.onmouseenter = path.onfocus = () => highlight(i); path.onmouseleave = path.onblur = () => highlight(null); s.append(path);
      const [x, y] = point((a + b) / 2, 177);
      const label = data.nodes[i].label;
      const t = text(s, x, y, label.length > 17 ? label.slice(0, 15) + '…' : label, { 'font-size': active > 25 ? 7 : 9 }); title(t, label);
    });
    host.append(s);
    const categories = el('details', 'pv-radial-picker'); categories.append(el('summary', '', `Categories (${active})`));
    const legend = el('div', 'pv-radial-legend');
    data.nodes.forEach((n, i) => {
      if (!totals[i]) return;
      const button = el('button', 'btn-mini', nodeLabel(n)); button.type = 'button'; button.style.color = color(n.color, i);
      button.onmouseenter = button.onfocus = () => highlight(i); button.onmouseleave = button.onblur = () => highlight(null);
      legend.append(button);
    });
    categories.append(legend); host.append(categories);
    if (links.some(l => finite(l.score))) host.append(el('p', 'pv-radial-note', `Ribbon color: blue = negative; gray = zero; orange = positive. Saturation scales to ±${fmt(scoreMax)}; hover for exact values.`));
    if (data.note) host.append(el('p', 'pv-radial-note', data.note));
    exports(host, data, 'chord');
  }
  // Shared profile controls for built-ins. Selections use indices, never label HTML.
  function profiles(host, config, state = {}) {
    host.replaceChildren();
    const bar = el('div', 'pv-radial-controls'); host.append(bar);
    const choose = (label, choices, value, change) => {
      const wrap = el('label', '', label + ' '), select = el('select', 'input');
      choices.forEach(([v, t]) => { const o = el('option', '', t); o.value = v; select.append(o); });
      select.value = value; select.onchange = () => change(select.value); wrap.append(select); bar.append(wrap); return select;
    };
    state.metric = config.metrics.some(m => m[0] === state.metric) ? state.metric : config.metrics[0][0];
    state.layout = state.layout || 'overlay';
    state.selected = state.selected || config.rows.slice(0, 6).map(r => r.id);
    state.axes = state.axes || config.axes.slice(0, 8).map(a => a.id);
    const plot = el('div', 'pv-radial-plot');
    const draw = () => {
      const rows = config.rows.filter(r => state.selected.includes(r.id));
      const axes = config.axes.filter(a => state.axes.includes(a.id));
      const result = config.build(rows, axes, state.metric);
      result.layout = state.layout;
      radar(plot, result, { onProfile: config.onProfile });
    };
    choose('Measure', config.metrics, state.metric, v => { state.metric = v; draw(); });
    choose('Layout', [['overlay', 'Overlay'], ['multiples', 'Individual']], state.layout, v => { state.layout = v; draw(); });
    const checks = (label, items, key) => {
      const details = el('details', 'pv-radial-picker'); details.append(el('summary', '', label));
      const list = el('div', 'pv-radial-options');
      items.forEach(item => { const lab = el('label'), input = el('input'); input.type = 'checkbox'; input.checked = state[key].includes(item.id);
        input.onchange = () => { state[key] = input.checked ? [...state[key], item.id] : state[key].filter(x => x !== item.id); draw(); };
        lab.append(input, document.createTextNode(item.label)); list.append(lab); });
      details.append(list); bar.append(details);
    };
    checks('Profiles', config.rows, 'selected'); checks('Spokes', config.axes, 'axes');
    host.append(plot); draw(); return state;
  }
  return { radar, chord, profiles, palette, color };
})();
