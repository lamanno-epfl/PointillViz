// PointillViz — boundaries.js · tiled segmentation boundaries (PGB1/PGB2)
// =============================================================================
// window.PVBoundaries — the delegate viewer.js calls to draw per-cell and
// per-nucleus segmentation boundaries over the 2D spatial view. Independent of
// (and additive to) the boundaries.bin path in viewer.js
// (_loadBoundariesBin + the SolidPolygonLayer branch), which serves datasets
// whose rings live in uns.spatial[sid].boundaries. This module reads the tiled
// PGB1/PGB2 product built from uns/polygons and described by meta.polygons.
//
// ZERO-BUILD vanilla global, exactly like motion.js: no import/export, no npm,
// guarded feature detection on the vendored deck.gl globals. VIEWER is a bare
// top-level global (NOT on window) and is touched only at call time, so script
// order does not matter.
//
// WHY this is not a deck.gl TileLayer: getTileData caches by {x, y, z} and has
// nowhere to put the LOD dimension, so three parallel TileLayers (one per LOD)
// would keep updating state for invisible levels. Owning tile selection here
// also lets one object own the decode LRU and the paint-keyed colour cache.
//
// -----------------------------------------------------------------------------
// PGB1 wire format (little-endian) — 24-byte header, then FOUR length-prefixed
// streams, EACH PADDED UP TO A 4-BYTE BOUNDARY:
//
//   0  'PGB1'        4  kind u8      5  lod u8      6,7 reserved
//   8  nPoly u32    12  nVert u32   16  tileOriginX i32   20 tileOriginY i32
//   then 4x:  [u32 byteLength][bytes][0..3 zero pad]
//     counts u8 [nPoly]     ring length, rings PRE-CLOSED offline (first vertex
//                           repeated as last) because _pathType:'loop' is a
//                           no-op with binary attributes in 9.0.36.
//     first  i16[2*nPoly]   ring origin, TILE-RELATIVE. int16, never uint16: a
//                           polygon bucketed by its centroid reaches outside
//                           its tile, where a uint16 origin would wrap.
//     delta  i8 [2*nVert]   chained delta, first-of-ring = 0. Exactly lossless
//                           (the builder asserts the int8 bound) and far
//                           smaller gzipped than float32.
//     ids    u32[nPoly]     obs row (meta.polygons.id_space === 'obs_row').
//
// PGB2 is PGB1 plus TWO more streams, same [u32 byteLength][bytes][pad to 4]
// framing, appended in this order after `ids`:
//     triCounts u16[nPoly]   triangles for polygon i. 0 means "no fill
//                            available for this ring" — the builder could not
//                            triangulate it — so it is SKIPPED by the fill and
//                            STROKED instead, in both modes that fill (see
//                            RENDER MODES).
//     tris      u8[3*sum(triCounts)]   POLY-LOCAL vertex indices, 3 per
//                            triangle, polygons in the same order as every
//                            other stream.
// INDEX CONVENTION, stated because nothing else states it: a triangle index
// addresses the ring AS STORED, i.e. INCLUDING the duplicated closing vertex
// PGB1 already writes. The global vertex is therefore
// startIndices[poly] + local, with no correction anywhere. u8 indices are safe
// because a stored ring has at most 255 vertices — and the BUILDER asserts
// that rather than truncating silently. A 'PGB1' artifact simply carries no
// triangles: fillAvailable() is false and the UI disables Fill and Both.
//
// The stream padding is not cosmetic: an odd nPoly puts the i16 stream on an
// odd byte offset and `new Int16Array(buffer, off, n)` throws.
//
// Tiles are fetched with plain fetch() — the server sends .pgb.gz with
// Content-Encoding: gzip so the browser inflates natively. DecompressionStream
// is deliberately NOT used (its stream overhead is large).
//
// -----------------------------------------------------------------------------
// RENDER MODES — ctx.boundariesMode, one colour source (ctx.colors, whatever
// _buildColors last produced: cell type, gene, niche, continuous field):
//   'outline'  PathLayer only, the ring stroked in the cell's own colour. The
//              DEFAULT.
//   'fill'     SolidPolygonLayer only, the interior filled in that colour. A
//              ring the builder could not triangulate (triCounts 0) would have
//              nothing at all to show, so THOSE rings alone are also stroked:
//              one extra PathLayer for that tile, with every FILLED ring in it
//              at alpha 0 so 'fill' never quietly becomes 'both'.
//   'both'     both layers, the stroke LIGHTENED so the rim reads as contrast
//              against its own fill. Frozen rule, per channel:
//                  lighter = round(c + (255 - c) * 0.45)
//              ALPHA IS COPIED UNCHANGED — lightening it would hand a
//              focus-dimmed cell a bright rim, the opposite of what
//              categorical focus is saying.
// The fill layer's id prefix is pv-bndf-, never pv-bnd-, so layerIds() stays
// predictable and viewer.js's _cellIndexFromPick guard can tell them apart.
//
// WHY the triangles are shipped rather than computed here: SolidPolygonLayer
// tesselates on the CPU MAIN THREAD when it is not handed indices — far slower
// than taking a precomputed index buffer. At a coarse LOD the whole tile grid
// can be on screen, so browser-side ear clipping is not an option here at all.
// =============================================================================

(function () {
  "use strict";

  // 'PGB1' / 'PGB2' read as a little-endian uint32.
  const PGB_MAGIC_V1 = 0x31424750;
  const PGB_MAGIC_V2 = 0x32424750;
  const HEADER_BYTES = 24;
  const STREAM_NAMES = ["counts", "first", "delta", "ids"];
  // PGB2 only, in this order, after the four PGB1 streams.
  const TRI_STREAM_NAMES = ["triCounts", "tris"];

  // A count of decoded tiles. Soft, not hard: a tile the current frame is
  // drawing is never evicted (see _lruInsert).
  const TILE_LRU_MAX = 32;

  // Fallbacks only — the real values come from meta.polygons.
  const DEFAULT_TILE_SIZE = 2048;
  const DEFAULT_MARGIN_PX = 64;
  const DEFAULT_EXT = "pgb.gz";
  // s = 2^zoom = screen px per world px. Below the last rung (s < 0.08, i.e.
  // whole slide) a cell is a couple of screen px across, so an outline
  // carries no signal at all — draw nothing rather than a grey wash. Fit zoom
  // for a Xenium-sized section is about -3.9, so boundaries are off at fit BY
  // DESIGN.
  const DEFAULT_LODS = [
    { lod: 0, eps: 0.0, min_scale: 0.5 },
    { lod: 1, eps: 1.0, min_scale: 0.2 },
    { lod: 2, eps: 2.0, min_scale: 0.08 },
  ];

  // The dummy 'positions' attribute key below is a deck.gl 9.0.36 INTERNAL.
  // PathTesselator declares its own `positions` attribute (size 3, Float64 when
  // fp64) and Tesselator._allocate skips any attribute whose name is already a
  // key of data.attributes. With _pathType set, normalize is false, so the
  // tesselator never writes that array at all — supplying the key turns 48
  // dead bytes/vertex into nothing. In the vendored bundle, get('positions')
  // is a Float64Array without the key and undefined with it.
  // Version-gated because a future release could start WRITING that buffer,
  // which would corrupt the geometry. Falling back costs ~48 B/vertex and
  // renders identically, so an unknown deck.gl is degraded, never broken.
  // NEVER do the same for vertexValid — the tesselator does write it and
  // throws a TypeError in _updateVertexValid.
  const DUMMY_POSITIONS_VERSIONS = ["9.0.36"];

  // The three render modes, and the frozen "both" stroke rule:
  //   lighter = round(c + (255 - c) * 0.45), alpha untouched.
  // A 256-entry table because the expansion runs per VERTEX (millions for a
  // cell product), where a lookup beats a multiply-add-round every time.
  const MODES = ["outline", "fill", "both"];
  const STROKE_LIGHTEN = 0.45;
  const LIGHTEN_LUT = new Uint8Array(256);
  for (let c = 0; c < 256; c++) LIGHTEN_LUT[c] = Math.round(c + (255 - c) * STROKE_LIGHTEN);

  // A settled tile has to reach the screen, but nothing in viewer.js repaints on
  // its own when an async fetch lands. Coalesce a burst of arrivals into one
  // repaint: short enough to feel immediate, long enough that a 4-tile viewport
  // costs one repaint instead of four.
  const TILE_REPAINT_DEBOUNCE_MS = 50;

  // ---- typed-array views over a possibly-unaligned byte range ---------------
  // A browser fetch().arrayBuffer() starts at byteOffset 0, so every 4-byte
  // aligned stream views in place with zero copies. A node Buffer can sit at
  // an arbitrary byteOffset; copy in that case rather than throw.
  function alignedView(Ctor, u8, byteOff, count) {
    const abs = u8.byteOffset + byteOff;
    const bpe = Ctor.BYTES_PER_ELEMENT;
    if (abs % bpe === 0) return new Ctor(u8.buffer, abs, count);
    // Copy into a fresh buffer at offset 0. NOT u8.slice(): on a node Buffer
    // .slice is an alias for .subarray, so it returns another unaligned view
    // and the Int16Array constructor throws all over again.
    const copy = new Uint8Array(count * bpe);
    copy.set(u8.subarray(byteOff, byteOff + count * bpe));
    return new Ctor(copy.buffer, 0, count);
  }

  function base64ToBytes(b64) {
    if (typeof atob === "function") {
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    if (typeof Buffer !== "undefined") {
      const b = Buffer.from(b64, "base64");
      return new Uint8Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    }
    return null;
  }

  const PVB = {
    // ---- state read by the viewer -------------------------------------------
    dsName: "",
    cacheKey: "",           // content key appended to tile URLs (see _cacheKey)
    meta: null,            // meta.polygons verbatim
    kindNames: [],         // ['cell', 'nucleus'] in meta order
    lod: null,             // LOD rung currently drawn, or null (nothing drawn)
    tileSize: DEFAULT_TILE_SIZE,
    gridCols: 0,
    gridRows: 0,
    marginPx: DEFAULT_MARGIN_PX,
    worldOffset: [0, 0],
    worldScale: 1,
    ext: DEFAULT_EXT,
    lods: DEFAULT_LODS.slice(),
    // Optional hook: a caller may set this to own repaint scheduling. Unset, we
    // call VIEWER.repaint() so an arriving tile still reaches the screen.
    onTilesReady: null,

    // ---- internals ----------------------------------------------------------
    _ready: false,
    _kinds: new Map(),     // name -> {name, label, path, nPolys, masks:Map(lod->Uint8Array|null)}
    _tiles: new Map(),     // key -> decoded tile (insertion order = LRU order)
    _pending: new Map(),   // key -> Promise (in flight)
    _failed: new Set(),    // keys that 404'd/failed — never retried this session
    _keep: new Set(),      // keys the most recent buildLayers actually drew
    _lastLayerIds: [],
    _viewSig: null,
    _abort: null,
    _repaintTimer: null,
    _lodDirStyle: "prefixed",   // "prefixed" => lod0/, "numeric" => 0/
    _lodDirProbed: false,
    // Ground truth for fillAvailable(): a tile decoded this session actually
    // carried a triangle stream, whatever meta claims.
    _fillSeen: false,

    // =========================================================================
    // delegate interface
    // =========================================================================

    available(meta) {
      return !!(meta && meta.polygons);
    },

    // Parse meta.polygons, decode the per-(kind, lod) presence bitmasks, drop
    // every cache. Async to match the delegate contract (and PVImageTiles);
    // nothing here awaits — tiles are fetched lazily from buildLayers.
    async init(datasetName, meta) {
      this.reset();
      const p = meta && meta.polygons;
      if (!p) return;
      this.dsName = datasetName || (meta && meta.name) || "";
      this.meta = p;
      this.tileSize = Number(p.tile_size) > 0 ? Number(p.tile_size) : DEFAULT_TILE_SIZE;
      this.gridCols = Number(p.grid_cols) | 0;
      this.gridRows = Number(p.grid_rows) | 0;
      this.marginPx = Number.isFinite(Number(p.margin_px)) ? Number(p.margin_px) : DEFAULT_MARGIN_PX;
      this.ext = p.ext || DEFAULT_EXT;
      this.cacheKey = this._cacheKey(p);
      // world_offset is applied at DECODE time, one add per ring origin. It is
      // deliberately NOT folded into the stored coordinates: x_min is a float
      // and would destroy the integer exactness the int8 delta chain depends
      // on.
      this.worldOffset = Array.isArray(p.world_offset)
        ? [Number(p.world_offset[0]) || 0, Number(p.world_offset[1]) || 0]
        : [0, 0];
      // Absent for rings in world units. tile_size, margin_px and min_scale are in
      // world units whatever this is, so nothing else here has to know about it.
      this.worldScale = Number(p.world_scale) > 0 ? Number(p.world_scale) : 1;
      // Sorted finest-first so the first rung whose min_scale we clear wins.
      this.lods = ((p.lods && p.lods.length) ? p.lods : DEFAULT_LODS)
        .map((l) => ({ lod: l.lod | 0, eps: Number(l.eps) || 0, min_scale: Number(l.min_scale) }))
        .filter((l) => Number.isFinite(l.min_scale))
        .sort((a, b) => b.min_scale - a.min_scale);
      this._kinds = new Map();
      for (const k of (p.kinds || [])) {
        if (!k || !k.name) continue;
        const masks = new Map();
        for (const lv of (k.levels || [])) masks.set(lv.lod | 0, this._decodeMask(lv.tile_mask_b64));
        this._kinds.set(k.name, {
          name: k.name,
          label: k.label || k.name,
          path: k.path || ("polygons/" + k.name),
          nPolys: k.n_polys | 0,
          masks,
        });
      }
      this.kindNames = Array.from(this._kinds.keys());
      this._ready = this.kindNames.length > 0 && this.lods.length > 0;
    },

    // Called from open()'s cleanup block. Aborts in-flight fetches so a fast
    // dataset switch cannot resolve a tile into the new dataset's caches.
    reset() {
      if (this._abort) { try { this._abort.abort(); } catch (e) { /* already gone */ } }
      this._abort = (typeof AbortController !== "undefined") ? new AbortController() : null;
      if (this._repaintTimer) { clearTimeout(this._repaintTimer); this._repaintTimer = null; }
      this.dsName = "";
      this.meta = null;
      this.kindNames = [];
      this.lod = null;
      this.tileSize = DEFAULT_TILE_SIZE;
      this.gridCols = 0;
      this.gridRows = 0;
      this.marginPx = DEFAULT_MARGIN_PX;
      this.worldOffset = [0, 0];
      this.worldScale = 1;
      this.ext = DEFAULT_EXT;
      this.cacheKey = "";
      this.lods = DEFAULT_LODS.slice();
      this._ready = false;
      this._kinds = new Map();
      this._tiles = new Map();
      this._pending = new Map();
      this._failed = new Set();
      this._keep = new Set();
      this._lastLayerIds = [];
      this._viewSig = null;
      this._lodDirStyle = "prefixed";
      this._lodDirProbed = false;
      this._fillSeen = false;
    },

    // Ids from the most recent buildLayers(), for id-stability assertions.
    layerIds() {
      return this._lastLayerIds.slice();
    },

    // Can the LOADED artifact be filled? The viewer disables the Fill and Both
    // buttons on a false, so the two modes cannot be selected on a PGB1
    // artifact (which would otherwise render nothing).
    // Two sources, meta FIRST so there is an answer before any tile has landed
    // — the builder writes both has_triangles and format: 'PGB2' — and then any
    // tile decoded this session that really carried a triCounts stream. The
    // tile evidence WINS: it is what the renderer actually holds, so a stale
    // meta cannot grey out a fillable artifact.
    fillAvailable() {
      if (this._fillSeen) return true;
      const p = this.meta;
      if (!p) return false;
      if (p.has_triangles === true) return true;
      return String(p.format || "").toUpperCase() === "PGB2";
    },

    // Deck layers for the current camera: one or two per visible tile, per
    // ctx.boundariesMode — 'outline' the PathLayer alone, 'fill' the
    // SolidPolygonLayer alone, 'both' the fill with the lightened stroke over
    // it. Returns [] — not invisible layers —
    // when the product is absent from meta, in 3D, in embedding geometry mode,
    // when the boundaries toggle is off, or when s < 0.08. Omission is safe
    // HERE (unlike the image TileLayer, whose id must persist across all six
    // setProps branches or deck finalizes it and destroys its tile cache)
    // because the decode LRU and the colour cache live in this module, not in
    // the layer: re-showing a tile costs only tesselation, no network.
    buildLayers(ctx) {
      this._lastLayerIds = [];
      ctx = ctx || {};
      if (!this._ready) { this._keep.clear(); return []; }
      const d = ctx.d || ((typeof deck !== "undefined") ? deck : null);
      // An unguarded d.PathLayer throws where deck.gl lacks the class.
      if (!d || !d.PathLayer) { this._keep.clear(); return []; }
      if (ctx.view3D || ctx.geometryMode === "embedding") { this._keep.clear(); return []; }
      const kinds = this._activeKinds(ctx);
      if (!kinds.length) { this._keep.clear(); return []; }
      const vs = ctx.viewState || ((typeof VIEWER !== "undefined" && VIEWER) ? VIEWER.viewState : null);
      if (!vs) { this._keep.clear(); return []; }

      const size = this._canvasSize(ctx);
      const rung = this._lodFor(Math.pow(2, vs.zoom || 0));
      this.lod = rung ? rung.lod : null;
      // Mirror the rung onto the viewer for any status readout.
      if (typeof VIEWER !== "undefined" && VIEWER && ("boundariesLod" in VIEWER)) {
        VIEWER.boundariesLod = this.lod;
      }
      // Keep viewChanged()'s baseline in step with what we actually drew, so a
      // repaint triggered by anything else does not leave a stale signature
      // that then reports "changed" on the next pointer move.
      this._viewSig = this._signature(vs, size[0], size[1]);
      if (!rung) { this._keep.clear(); return []; }

      const box = this._tileRange(vs, size[0], size[1]);
      const mode = this._modeFor(ctx);
      // A deck.gl build without SolidPolygonLayer must DEGRADE to the outline,
      // never draw nothing — same reason d.PathLayer is guarded above.
      const wantFill = (mode !== "outline") && !!d.SolidPolygonLayer;
      const keep = new Set();
      const layers = [];
      for (const kind of kinds) {
        const entry = this._kinds.get(kind);
        const mask = entry.masks.get(rung.lod);
        for (let ty = box.ty0; ty <= box.ty1; ty++) {
          for (let tx = box.tx0; tx <= box.tx1; tx++) {
            // A missing tile must be a client-side skip BEFORE any fetch — a
            // 404 is a wasted round trip plus a console error per empty tile.
            if (!this._present(mask, tx, ty)) continue;
            const key = kind + "/" + rung.lod + "/" + tx + "_" + ty;
            keep.add(key);
            const tile = this._tile(key, kind, rung.lod, tx, ty);
            if (!tile) continue;   // in flight, or permanently failed
            // Decided per TILE, not per dataset: a PGB1 tile sitting in an
            // otherwise-PGB2 artifact has no triangles, and drawing nothing for
            // it would read as a data bug — it falls back to its outline.
            const triIdx = wantFill ? this._triIndices(tile) : null;
            const fill = !!(triIdx && triIdx.length);
            // Fill FIRST: deck draws in array order, so the lighter rim of
            // 'both' lands on top of its own polygon.
            if (fill) layers.push(this._fillLayer(d, ctx, kind, rung.lod, tx, ty, tile, triIdx));
            // Which stroke this tile gets, if any:
            //   ""       the cell's own colour — outline mode, and any tile the
            //            fill could not take at all (a PGB1 tile in a PGB2
            //            artifact still has to be drawn)
            //   "light"  both mode, the frozen 0.45 lighten
            //   "gap"    fill mode, ONLY the rings with no triangles
            //   null     no PathLayer at all — fill mode, everything filled
            let stroke = "";
            if (fill) stroke = (mode === "both") ? "light" : (tile._triGaps ? "gap" : null);
            if (stroke !== null) {
              layers.push(this._pathLayer(d, ctx, kind, rung.lod, tx, ty, tile, stroke));
            }
          }
        }
      }
      this._keep = keep;
      this._lastLayerIds = layers.map((l) => l.id);
      return layers;
    },

    // TRUE only when the visible tile rectangle or the LOD rung actually
    // changed. Returning true on every pan would repaint the whole scene on
    // every pointer move — this predicate is the only thing standing between a
    // drag and a per-frame full rebuild.
    viewChanged(viewState, w, h) {
      if (!this._ready) return false;
      const vs = viewState || ((typeof VIEWER !== "undefined" && VIEWER) ? VIEWER.viewState : null);
      if (!vs) return false;
      const size = this._canvasSize({ canvasW: w, canvasH: h });
      const sig = this._signature(vs, size[0], size[1]);
      if (sig === this._viewSig) return false;
      this._viewSig = sig;
      return true;
    },

    // Screenshot gate: resolve once nothing is in flight AND no arrival-driven
    // repaint is still pending (that repaint is what asks for the next ring of
    // tiles, so returning before it fires can capture a half-drawn frame).
    async waitIdle(timeoutMs) {
      const budget = Number.isFinite(timeoutMs) ? timeoutMs : 8000;
      const t0 = Date.now();
      while (this._pending.size || this._repaintTimer) {
        const remaining = budget - (Date.now() - t0);
        if (remaining <= 0) return;
        // ALWAYS wait on a real timer. Racing an already-resolved promise here
        // starves the macrotask queue that would clear _repaintTimer, so the
        // loop would spin on microtasks, exhausting memory before the budget
        // runs out.
        const tick = new Promise((res) => setTimeout(res, Math.min(remaining, TILE_REPAINT_DEBOUNCE_MS * 2)));
        const inflight = Array.from(this._pending.values());
        if (inflight.length) {
          await Promise.race([Promise.all(inflight.map((p) => p.catch(() => null))), tick]);
        } else {
          await tick;
        }
      }
    },

    // =========================================================================
    // URLs
    // =========================================================================

    // THE only place a polygon tile URL is produced. Keep it that way: swapping
    // to a packed blob + client-side Range coalescing must stay a one-function
    // change.
    // Content cache key. Tiles go out Cache-Control: immutable, which is what
    // removes the revalidation round trip — and which also means a rebuild that
    // writes DIFFERENT bytes to the SAME url is invisible to a browser holding
    // the old ones. Keyed on meta CONTENT, not on a build timestamp, so an
    // identical rebuild keeps every cached tile valid.
    _cacheKey(p) {
      const src = [p && p.format, p && p.tile_size, p && p.total_files,
                   p && p.total_bytes, p && p.total_triangles,
                   p && p.triangulation].join("|");
      let h = 2166136261;                       // FNV-1a, 32-bit
      for (let i = 0; i < src.length; i++) {
        h ^= src.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      return (h >>> 0).toString(36);
    },

    _tileUrl(kind, lod, tx, ty) {
      const entry = this._kinds.get(kind);
      const base = (entry && entry.path) || ("polygons/" + kind);
      return "/datasets/" + encodeURIComponent(this.dsName) + "/" + base +
             "/" + this._lodDir(lod) + "/" + tx + "_" + ty + "." + this.ext +
             (this.cacheKey ? "?v=" + this.cacheKey : "");
    },

    // The one under-specified segment of the polygon disk contract:
    // `polygons/<kind>/<lod>/<tx>_<ty>.pgb.gz` may spell <lod> as a bare digit,
    // but the builder writes `lod0`/`lod1`/`lod2`. Rather than guess, start
    // from the spelling the builder uses and let _fetchTile flip once, per
    // session, on the first miss. Worst case is a single wasted 404 for a
    // whole session.
    _lodDir(lod) {
      return (this._lodDirStyle === "numeric") ? String(lod) : ("lod" + lod);
    },

    // =========================================================================
    // decode
    // =========================================================================

    // bytes: ArrayBuffer | Uint8Array of ALREADY-INFLATED PGB1 or PGB2.
    // Returns {nPoly, nVert, positions, startIndices, ids, triCounts, tris, nTri}
    //   positions    Float32Array(2*nVert), ABSOLUTE world px
    //   startIndices Int32Array(nPoly+1)
    //   triCounts    Uint16Array(nPoly) | null   (null on PGB1: no fill)
    //   tris         Uint8Array(3*nTri)  | null   POLY-LOCAL indices, into the
    //                ring AS STORED (the duplicated closing vertex included)
    // positions MUST be a Float32Array: DataColumn.setData infers the GPU
    // format from the constructor, so a Uint16Array would bind an integer
    // format to `in vec3 vertexPositions`. Integers are exact in f32 out to
    // 2^24, far beyond a slide's pixel coordinates.
    decodePGB(bytes, worldOffset, worldScale) {
      const u8 = (bytes instanceof Uint8Array) ? bytes : new Uint8Array(bytes);
      if (u8.byteLength < HEADER_BYTES) throw new Error("PGB: truncated header");
      const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      const magic = dv.getUint32(0, true);
      if (magic !== PGB_MAGIC_V1 && magic !== PGB_MAGIC_V2) throw new Error("PGB: bad magic");
      // PGB1 is read the same way — it just has no triangles, so fill and both
      // are unavailable and only the outline is drawn.
      const hasTris = (magic === PGB_MAGIC_V2);
      const tag = hasTris ? "PGB2" : "PGB1";
      const nPoly = dv.getUint32(8, true);
      const nVert = dv.getUint32(12, true);
      const wox = worldOffset ? (Number(worldOffset[0]) || 0) : 0;
      const woy = worldOffset ? (Number(worldOffset[1]) || 0) : 0;
      const ox = dv.getInt32(16, true);
      const oy = dv.getInt32(20, true);
      // world = stored * q + world_offset. q is 1 for every dataset whose rings are
      // in world units; a label mask's rings stay its pixels (backend/labelmasks.py).
      const q = Number(worldScale) > 0 ? Number(worldScale) : 1;

      const at = {}, sz = {};
      let p = HEADER_BYTES;
      const names = hasTris ? STREAM_NAMES.concat(TRI_STREAM_NAMES) : STREAM_NAMES;
      for (const name of names) {
        if (p + 4 > u8.byteLength) throw new Error(tag + ": missing stream " + name);
        const len = dv.getUint32(p, true);
        p += 4;
        if (p + len > u8.byteLength) throw new Error(tag + ": stream " + name + " overruns buffer");
        at[name] = p;
        sz[name] = len;
        p += len + ((-len) & 3);   // every stream starts on a 4-byte boundary
      }
      // Cross-check the header counts against the streams before allocating
      // anything from them: a corrupt nVert would otherwise ask for a
      // Float32Array of 2 * 2^32 elements.
      if (sz.counts < nPoly || sz.first < nPoly * 4 || sz.ids < nPoly * 4 ||
          sz.delta < nVert * 2) {
        throw new Error(tag + ": header counts (" + nPoly + " polys, " + nVert +
                        " verts) exceed the stream lengths");
      }

      const counts = u8.subarray(at.counts, at.counts + nPoly);
      const first = alignedView(Int16Array, u8, at.first, nPoly * 2);
      const delta = alignedView(Int8Array, u8, at.delta, nVert * 2);
      const ids = alignedView(Uint32Array, u8, at.ids, nPoly);

      const positions = new Float32Array(nVert * 2);
      const startIndices = new Int32Array(nPoly + 1);
      let v = 0, o = 0;
      for (let i = 0; i < nPoly; i++) {
        const c = counts[i];
        startIndices[i] = v;
        if (c === 0) continue;
        // The ring origin is tile-relative; world_offset joins it here so the
        // quantised stream on disk stays integral.
        let x = first[2 * i] + ox;
        let y = first[2 * i + 1] + oy;
        for (let k = 0; k < c; k++) {
          x += delta[o]; y += delta[o + 1]; o += 2;
          positions[2 * v] = x * q + wox; positions[2 * v + 1] = y * q + woy; v++;
        }
      }
      startIndices[nPoly] = v;

      // PGB2's triangles. triCounts is u16 even though a ring of at most 255
      // stored vertices makes fewer than 255 triangles: 2 bytes per polygon is
      // the format's headroom, and this is the only stream that could ever need
      // it. The INDICES stay u8 — see INDEX CONVENTION in the header. Both
      // streams are 4-byte aligned like every other one.
      let triCounts = null, tris = null, nTri = 0;
      if (hasTris) {
        if (sz.triCounts < nPoly * 2) {
          throw new Error(tag + ": triCounts holds " + sz.triCounts + " bytes for " +
                          nPoly + " polygons — the header counts exceed the stream lengths");
        }
        triCounts = alignedView(Uint16Array, u8, at.triCounts, nPoly);
        for (let i = 0; i < nPoly; i++) nTri += triCounts[i];
        if (sz.tris < nTri * 3) {
          throw new Error(tag + ": tris holds " + sz.tris + " bytes for " + nTri +
                          " triangles — the header counts exceed the stream lengths");
        }
        // u8, so no alignment to respect: a plain view, no copy.
        tris = u8.subarray(at.tris, at.tris + nTri * 3);
      }
      return { nPoly, nVert: v, positions, startIndices, ids, triCounts, tris, nTri };
    },

    // =========================================================================
    // tile plumbing
    // =========================================================================

    // Decoded tile, or null while it is in flight / after a permanent failure.
    _tile(key, kind, lod, tx, ty) {
      const hit = this._tiles.get(key);
      if (hit) {
        this._tiles.delete(key);   // refresh LRU recency
        this._tiles.set(key, hit);
        return hit;
      }
      if (this._pending.has(key) || this._failed.has(key)) return null;
      this._fetchTile(key, kind, lod, tx, ty);
      return null;
    },

    // Plain fetch(): the server sends Content-Encoding: gzip on .pgb.gz and the
    // browser inflates natively.
    _fetchBytes(url, signal) {
      return fetch(url, { signal, credentials: "same-origin" }).then((r) => {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.arrayBuffer();
      });
    },

    _fetchTile(key, kind, lod, tx, ty) {
      const gen = this._abort;
      const signal = gen ? gen.signal : undefined;
      const job = this._fetchBytes(this._tileUrl(kind, lod, tx, ty), signal)
        .then((buf) => { this._lodDirProbed = true; return buf; })
        .catch((err) => {
          // See _lodDir: one session-wide probe of the other spelling. Anything
          // after that is a genuinely absent tile.
          if (this._lodDirProbed || (err && err.name === "AbortError")) throw err;
          this._lodDirProbed = true;
          const flipped = (this._lodDirStyle === "numeric") ? "prefixed" : "numeric";
          this._lodDirStyle = flipped;
          return this._fetchBytes(this._tileUrl(kind, lod, tx, ty), signal)
            .then((buf) => {
              // Tiles that 404'd against the wrong spelling deserve another go.
              this._failed.clear();
              return buf;
            })
            .catch((e2) => {
              this._lodDirStyle = (flipped === "numeric") ? "prefixed" : "numeric";
              throw e2;
            });
        })
        .then((buf) => {
          if (buf === null) return null;
          if (gen !== this._abort) return null;   // dataset switched mid-flight
          const tile = this.decodePGB(new Uint8Array(buf), this.worldOffset, this.worldScale);
          this._lruInsert(key, tile);
          return tile;
        })
        .catch((err) => {
          // An absent or malformed tile will not become present; retrying it on
          // every repaint would turn one pan into a request storm.
          if (!(err && err.name === "AbortError")) {
            this._failed.add(key);
            console.warn("PVBoundaries: tile " + key + " failed:", err);
          }
          return null;
        })
        .then((tile) => {
          this._pending.delete(key);
          this._scheduleRepaint();
          return tile;
        });
      this._pending.set(key, job);
    },

    _lruInsert(key, tile) {
      // The one funnel every decoded tile passes through, so the one place that
      // can say "this artifact really does ship triangles" (see fillAvailable).
      if (tile && tile.triCounts) this._fillSeen = true;
      this._tiles.delete(key);
      this._tiles.set(key, tile);
      if (this._tiles.size <= TILE_LRU_MAX) return;
      for (const k of Array.from(this._tiles.keys())) {
        if (this._tiles.size <= TILE_LRU_MAX) break;
        // Never evict a tile the current frame draws: its layer would vanish
        // and immediately re-request, which at coarse LODs (where the whole
        // grid can be on screen) would thrash forever. The cap is therefore a
        // SOFT one — coarse-LOD tiles hold far fewer vertices, so exceeding the
        // count does not exceed the byte budget the count stands for.
        if (this._keep.has(k)) continue;
        this._tiles.delete(k);
      }
    },

    _scheduleRepaint() {
      if (this._repaintTimer) return;
      this._repaintTimer = setTimeout(() => {
        this._repaintTimer = null;
        if (typeof this.onTilesReady === "function") { this.onTilesReady(); return; }
        if (typeof VIEWER !== "undefined" && VIEWER && typeof VIEWER.repaint === "function") {
          VIEWER.repaint();
        }
      }, TILE_REPAINT_DEBOUNCE_MS);
    },

    // =========================================================================
    // layer construction
    // =========================================================================

    // paintHash alone is not quite enough: _categoricalFocusUsesHardVisibility()
    // reads style.focusedCellsOpacity/otherCellsOpacity, and a change there must
    // invalidate the expanded alpha even if nothing bumped paintHash.
    // The stroke `variant` ("" | "light" | "gap") joins the key because all
    // three publish through the SAME descriptor slot the outline uses — sharing
    // a key would leave the wrong buffer on the GPU across a mode change.
    _colorKey(ctx, variant) {
      return String(ctx.paintHash) + (ctx.hardFocusVisibility ? "|h" : "") +
             (variant ? "|" + variant : "");
    },

    // 'outline' | 'fill' | 'both'. The viewer owns the segmented control and
    // passes the mode through ctx; VIEWER.boundariesMode is the fallback so this
    // module keeps working if ctx ever loses the field (same shape as
    // _activeKinds). Anything unrecognised is 'outline': that is the default,
    // and a typo must not blank the overlay.
    _modeFor(ctx) {
      let m = ctx ? ctx.boundariesMode : null;
      if (m == null && typeof VIEWER !== "undefined" && VIEWER) m = VIEWER.boundariesMode;
      m = String(m == null ? "" : m).toLowerCase();
      return (MODES.indexOf(m) >= 0) ? m : "outline";
    },

    _supportsDummyPositions(d) {
      return DUMMY_POSITIONS_VERSIONS.indexOf(String(d && d.VERSION)) >= 0;
    },

    // `variant` selects which stroke buffer this layer publishes: "" the cell's
    // own colour, "light" the 0.45 lighten that 'both' mode exists for, "gap"
    // the untriangulated rings alone. See _strokeColors.
    _pathLayer(d, ctx, kind, lod, tx, ty, tile, variant) {
      return new d.PathLayer({
        id: "pv-bnd-" + kind + "-" + lod + "-" + tx + "_" + ty,
        data: this._deckData(d, tile, ctx, variant),
        // Any non-null _pathType sets normalize:false, which is what puts the
        // tesselator on the binary fast path (vertexStarts === startIndices).
        // 'loop' is a NO-OP with binary attributes in 9.0.36 — segmentTypes
        // come out byte-identical and the closing edge is not drawn — which
        // is why the builder pre-closes every ring instead.
        _pathType: "open",
        positionFormat: "XY",
        coordinateSystem: ctx.cs,
        widthUnits: "pixels",
        getWidth: 1,
        // 1 px floor: in 'both' mode this rim IS the contrast, so it has to
        // survive every zoom, including the ones where the ring is sub-pixel.
        widthMinPixels: 1,
        // Hides the cap at the pre-closed seam.
        jointRounded: true,
        capRounded: true,
        modelMatrix: ctx.rotM || null,
        opacity: (ctx.layerOpacity === undefined || ctx.layerOpacity === null) ? 1 : ctx.layerOpacity,
        // MANDATORY: _cellIndexFromPick falls through to info.index, so a
        // pickable outline would leak a polygon index as a cell index into
        // hover and the Colocalization reference picker.
        pickable: false,
        visible: true,
        // Without this the colour buffer is re-read only when the layer's data
        // identity changes, which it deliberately does not. The trigger is the
        // SAME key the colour cache uses — if the two ever disagree, the GPU
        // keeps a stale buffer while the cache thinks it published a new one.
        updateTriggers: { instanceColors: this._colorKey(ctx, variant) },
      });
    },

    // The binary `data` object, cached ON THE TILE so its identity is stable
    // across repaints. PathLayer re-runs the whole tesselation whenever
    // changeFlags.dataChanged fires, and dataChanged is just
    // `props.data !== oldProps.data` — handing deck a fresh object literal on
    // every repaint would re-tesselate every visible tile on every pan, paint
    // change and hover. Eviction from the decode LRU drops this with the tile.
    _deckData(d, tile, ctx, variant) {
      if (!tile._data) {
        const attributes = {
          // size:2 AND positionFormat:'XY' — with neither, positionSize
          // silently becomes 3, the geometry is garbage, and instanceCount
          // still looks right so nothing complains.
          getPath: { value: tile.positions, size: 2 },
        };
        if (this._supportsDummyPositions(d)) {
          attributes.positions = { value: tile.positions, size: 2 };
        }
        // deck's own tesselator adds an alias key (vertexPositions) to this
        // object on first use — another reason it must not be recreated.
        tile._data = { length: tile.nPoly, startIndices: tile.startIndices, attributes };
      }
      const hash = this._colorKey(ctx, variant);
      if (tile._colorHash !== hash) {
        // A NEW descriptor object over the SAME allocation: Attribute
        // .setExternalBuffer short-circuits on descriptor identity, so reusing
        // the object would silently keep the old colours on the GPU, while
        // reusing the buffer keeps the expansion allocation-free.
        tile._data.attributes.instanceColors = {
          value: variant ? this._strokeColors(tile, ctx, variant) : this._expandColors(tile, ctx),
          size: 4,
        };
        tile._colorHash = hash;
      }
      return tile._data;
    },

    // =========================================================================
    // fill (PGB2)
    // =========================================================================

    // The GLOBAL triangle index buffer for one tile: the poly-local u8 stream
    // plus each ring's startIndex, in ONE Uint32Array. Built once and cached ON
    // the tile (so the decode LRU drops it with the tile) — rebuilding it per
    // frame would hand back the speed-up it exists to buy.
    // Uint32Array, not Uint16Array: SolidPolygonLayer constructs its tesselator
    // with IndexType: Uint32Array, and a cell lod0 tile can carry far more
    // vertices than a u16 index reaches.
    // null when the tile has no triangles at all (PGB1); an empty buffer when
    // PGB2 carries a tri stream in which every triCounts is 0.
    // Also counts, in the same pass, the rings that ended up with NO triangles
    // (tile._triGaps) — fill mode strokes exactly those so they do not vanish.
    // Linear in the triangles and once per tile, far cheaper than deck's own
    // ear clipping.
    _triIndices(tile) {
      if (tile._triIdx !== undefined) return tile._triIdx;
      const tc = tile.triCounts, tris = tile.tris;
      if (!tc || !tris) { tile._triIdx = null; return null; }
      const si = tile.startIndices;
      const out = new Uint32Array(tile.nTri * 3);
      let w = 0, o = 0, bad = 0, gaps = 0;
      for (let p = 0; p < tile.nPoly; p++) {
        const w0 = w;
        const base = si[p];
        // Ring length AS STORED — the duplicated closing vertex is a legal
        // target, because that is the convention the builder emits.
        const len = si[p + 1] - base;
        const n = tc[p];            // 0 = the builder could not triangulate it
        for (let t = 0; t < n; t++, o += 3) {
          const a = tris[o], b = tris[o + 1], c = tris[o + 2];
          // An index past the end of its own ring is a corrupt tile, and the
          // triangle it makes spans whatever ring happens to live at that
          // offset — a bright spike across the whole tile. Drop it instead.
          if (a >= len || b >= len || c >= len) { bad++; continue; }
          out[w++] = base + a; out[w++] = base + b; out[w++] = base + c;
        }
        // Counted from what was EMITTED, not from triCounts, so a ring whose
        // triangles were all dropped as corrupt is a gap too.
        if (w === w0) gaps++;
      }
      tile._triGaps = gaps;
      if (bad) console.warn("PVBoundaries: dropped " + bad + " triangle(s) with out-of-ring indices");
      tile._triIdx = (w === out.length) ? out : out.slice(0, w);
      return tile._triIdx;
    },

    _fillLayer(d, ctx, kind, lod, tx, ty, tile, triIdx) {
      return new d.SolidPolygonLayer({
        // pv-bndf-, never pv-bnd-: layerIds() stays predictable, and viewer.js's
        // _cellIndexFromPick guard keys off the prefix.
        id: "pv-bndf-" + kind + "-" + lod + "-" + tx + "_" + ty,
        data: this._fillData(d, tile, ctx, triIdx),
        // false is what puts the tesselator on the binary path — and what makes
        // data.startIndices mandatory (the tesselator asserts it).
        _normalize: false,
        positionFormat: "XY",
        coordinateSystem: ctx.cs,
        filled: true,
        // Its own line machinery is unused: 'both' strokes with the PathLayer,
        // the only thing here that guarantees a 1 px rim at every zoom.
        stroked: false,
        extruded: false,
        wireframe: false,
        modelMatrix: ctx.rotM || null,
        opacity: (ctx.layerOpacity === undefined || ctx.layerOpacity === null) ? 1 : ctx.layerOpacity,
        // MANDATORY, exactly as for the outline: _cellIndexFromPick falls
        // through to info.index, so a pickable fill would leak a polygon index
        // as a cell index into hover and the Colocalization reference picker.
        pickable: false,
        visible: true,
        // Same key the colour cache uses. The republish that actually reaches
        // the GPU is the fresh descriptor object below; this keeps deck's own
        // invalidation in step with it.
        updateTriggers: { fillColors: this._colorKey(ctx) },
      });
    },

    // The fill layer's binary `data`, cached ON THE TILE for the same reason as
    // _deckData: dataChanged is `props.data !== oldProps.data`, so a fresh
    // object literal per repaint would re-run updateGeometry on every pan.
    // A SEPARATE object from the PathLayer's, deliberately: the two layers key
    // their binary attributes differently (getPolygon/fillColors against
    // getPath/instanceColors) and each tesselator MUTATES the object it is
    // handed (the base Tesselator writes a vertexPositions alias into it). The
    // Float32Array ITSELF is shared — one allocation feeds both layers.
    _fillData(d, tile, ctx, triIdx) {
      if (!tile._fdata) {
        const attributes = {
          // 'getPolygon' is the ACCESSOR name: SolidPolygonLayer reads
          // data.attributes.getPolygon as its geometryBuffer. size:2 AND
          // positionFormat:'XY', for the same reason as getPath.
          getPolygon: { value: tile.positions, size: 2 },
          // THE speed-up. With indices supplied, updateGeometry takes
          // vertexCount straight off this buffer and
          // PolygonTesselator._updateIndices never runs; without it deck
          // ear-clips every ring on the MAIN THREAD. Uint32Array to match the
          // tesselator's IndexType.
          indices: { value: triIdx, size: 1 },
        };
        if (this._supportsDummyPositions(d)) {
          // The same deck.gl 9.0.36 internal the PathLayer branch exploits:
          // PolygonTesselator declares its own `positions` (size 3, Float64 for
          // CARTESIAN) and Tesselator._allocate skips any attribute already
          // keyed in data.attributes, after which _updatePositions early-returns
          // on the null — the array is never written and never needed. NEVER
          // do this for vertexValid: _updateVertexValid DOES write it and would
          // throw.
          attributes.positions = { value: tile.positions, size: 2 };
        }
        // startIndices is the SAME Int32Array the PathLayer hands over. Both
        // tesselators only read it, and the identity is what makes a binary
        // colour buffer per-VERTEX rather than per-polygon.
        tile._fdata = { length: tile.nPoly, startIndices: tile.startIndices, attributes };
      }
      const hash = this._colorKey(ctx);
      if (tile._fillColorHash !== hash) {
        // New descriptor over the same allocation — see _deckData. The fill is
        // never lightened, so it shares the plain expansion with the outline.
        tile._fdata.attributes.fillColors = { value: this._expandColors(tile, ctx), size: 4 };
        tile._fillColorHash = hash;
      }
      return tile._fdata;
    },

    // A DERIVED stroke buffer over the plain per-vertex expansion:
    //   "light"  every channel pushed toward white by the frozen 0.45, alpha
    //            copied verbatim — 'both' mode's contrast rim.
    //   "gap"    only the rings the fill had to skip (triCounts 0) keep their
    //            colour; every filled ring goes to alpha 0, which is exactly how
    //            _expandColors already hides a cell.
    // It cannot overwrite _colorBuf in place — the fill needs the plain colours
    // in the very same frame — so it is a second allocation, cached beside it.
    // ONE buffer for both variants: they belong to different modes and can never
    // be wanted in the same frame, and a mode flip re-derives it on a paint or
    // mode change only — never per frame.
    // The plain expansion below is deliberately re-run rather than assumed
    // current: it is idempotent for a given ctx and cheap, which beats a second
    // cache key that could disagree with _deckData's.
    _strokeColors(tile, ctx, variant) {
      const src = this._expandColors(tile, ctx);
      const hash = this._colorKey(ctx, variant);
      if (!tile._strokeBuf || tile._strokeBuf.length !== src.length) {
        tile._strokeBuf = new Uint8Array(src.length);
        tile._strokeHash = null;
      }
      if (tile._strokeHash === hash) return tile._strokeBuf;
      const dst = tile._strokeBuf;
      if (variant === "gap") {
        const tc = tile.triCounts;
        const si = tile.startIndices;
        for (let p = 0; p < tile.nPoly; p++) {
          // Filled rings are already showing their colour as a fill; stroking
          // them too would turn 'fill' into 'both' behind the user's back.
          const hide = !!(tc && tc[p] > 0);
          for (let v = si[p]; v < si[p + 1]; v++) {
            const o = v * 4;
            dst[o] = src[o]; dst[o + 1] = src[o + 1]; dst[o + 2] = src[o + 2];
            dst[o + 3] = hide ? 0 : src[o + 3];
          }
        }
      } else {
        for (let o = 0; o < src.length; o += 4) {
          dst[o] = LIGHTEN_LUT[src[o]];
          dst[o + 1] = LIGHTEN_LUT[src[o + 1]];
          dst[o + 2] = LIGHTEN_LUT[src[o + 2]];
          // Alpha is NEVER lightened: ctx.colors has categorical focus baked
          // into it, and a dimmed cell wearing a bright rim would say the
          // opposite of what the focus is saying.
          dst[o + 3] = src[o + 3];
        }
      }
      tile._strokeHash = hash;
      return dst;
    },

    // Per-vertex RGBA expanded from the viewer's per-cell colour buffer.
    // Colours are PER VERTEX, not per path: with normalize:false the
    // tesselator's vertexStarts IS our startIndices (identity), so
    // setBinaryValue treats any binary colour buffer as per-vertex, and
    // PathLayer's instanceCount equals the vertex count.
    // Alpha MUST come from ctx.colors: that buffer is the only thing that stays
    // in lockstep with _buildColors, the categorical-focus alpha baking and
    // _categoricalFocusUsesHardVisibility(). Deriving alpha here would drift
    // the moment any of the three changes.
    _expandColors(tile, ctx) {
      const nV = tile.startIndices[tile.nPoly];
      if (!tile._colorBuf || tile._colorBuf.length !== nV * 4) {
        tile._colorBuf = new Uint8Array(nV * 4);
      }
      const arr = tile._colorBuf;
      const colors = ctx.colors;
      const nCells = colors ? (colors.length >> 2) : 0;
      const si = tile.startIndices;
      const ids = tile.ids;
      for (let p = 0; p < tile.nPoly; p++) {
        // meta.polygons.id_space === 'obs_row', and cells.bin rows are obs rows
        // in ingest order, so the id indexes ctx.colors directly.
        const id = ids[p];
        let r = 0, g = 0, b = 0, a = 0;
        if (id < nCells) {
          const o = id * 4;
          r = colors[o]; g = colors[o + 1]; b = colors[o + 2]; a = colors[o + 3];
        } else if (!colors) {
          // Degenerate: asked to draw before any paint buffer exists. A neutral
          // visible outline is honest about "not painted yet"; drawing nothing
          // would read as a data bug. An id past the end of a real buffer stays
          // alpha 0 — there is no cell to speak for it.
          r = 200; g = 200; b = 200; a = 255;
        }
        const s0 = si[p], s1 = si[p + 1];
        for (let v = s0; v < s1; v++) {
          const o = v * 4;
          arr[o] = r; arr[o + 1] = g; arr[o + 2] = b; arr[o + 3] = a;
        }
      }
      return arr;
    },

    // =========================================================================
    // camera -> tiles
    // =========================================================================

    _canvasSize(ctx) {
      const w = ctx && Number(ctx.canvasW);
      const h = ctx && Number(ctx.canvasH);
      if (w > 0 && h > 0) return [w, h];
      if (typeof document !== "undefined" && document.getElementById) {
        const wrap = document.getElementById("viewer-canvas-wrap");
        if (wrap && wrap.clientWidth) return [wrap.clientWidth, wrap.clientHeight || 600];
      }
      return [800, 600];
    },

    // Finest-first scan: the first rung whose min_scale we clear is the one to
    // draw. null below the last rung — see DEFAULT_LODS.
    _lodFor(s) {
      for (const rung of this.lods) if (s >= rung.min_scale) return rung;
      return null;
    },

    // Visible tile rectangle, in tile-grid indices.
    _tileRange(vs, w, h) {
      const ppu = Math.pow(2, vs.zoom || 0);
      const target = vs.target || [0, 0];
      const cx = Number(target[0]) || 0, cy = Number(target[1]) || 0;
      const hw = (w / ppu) / 2, hh = (h / ppu) / 2;
      let x0 = cx - hw, y0 = cy - hh, x1 = cx + hw, y1 = cy + hh;
      // viewState.target lives in ROTATED world space (see
      // VIEWER.projectToScreen, which rotates the datum before subtracting
      // target) while the tile grid is indexed in raw data space. Un-rotate the
      // four corners and take their bbox. A no-op at rotation 0, which is every
      // dataset that has never touched the rotate control.
      if (typeof VIEWER !== "undefined" && VIEWER && VIEWER.rotation2D &&
          typeof VIEWER._unrot === "function") {
        const c = [VIEWER._unrot(x0, y0), VIEWER._unrot(x1, y0),
                   VIEWER._unrot(x0, y1), VIEWER._unrot(x1, y1)];
        x0 = Math.min(c[0][0], c[1][0], c[2][0], c[3][0]);
        x1 = Math.max(c[0][0], c[1][0], c[2][0], c[3][0]);
        y0 = Math.min(c[0][1], c[1][1], c[2][1], c[3][1]);
        y1 = Math.max(c[0][1], c[1][1], c[2][1], c[3][1]);
      }
      // Polygons are bucketed by CENTROID, so a tile's geometry reaches up to
      // margin_px past its nominal bounds.
      // Without inflating the test by it, cells pop in at the viewport edge.
      const m = this.marginPx;
      const T = this.tileSize;
      const ox = this.worldOffset[0], oy = this.worldOffset[1];
      let tx0 = Math.floor((x0 - m - ox) / T);
      let tx1 = Math.floor((x1 + m - ox) / T);
      let ty0 = Math.floor((y0 - m - oy) / T);
      let ty1 = Math.floor((y1 + m - oy) / T);
      if (tx0 < 0) tx0 = 0;
      if (ty0 < 0) ty0 = 0;
      if (this.gridCols > 0 && tx1 > this.gridCols - 1) tx1 = this.gridCols - 1;
      if (this.gridRows > 0 && ty1 > this.gridRows - 1) ty1 = this.gridRows - 1;
      return { tx0, ty0, tx1, ty1 };
    },

    // Everything buildLayers' tile selection depends on, in one comparable
    // string. "off" below the last LOD rung, so panning at whole-slide zoom —
    // where nothing is drawn — never schedules a repaint.
    _signature(vs, w, h) {
      const rung = this._lodFor(Math.pow(2, vs.zoom || 0));
      if (!rung) return "off";
      const b = this._tileRange(vs, w, h);
      return rung.lod + "|" + b.tx0 + "," + b.ty0 + "," + b.tx1 + "," + b.ty1;
    },

    // =========================================================================
    // presence bitmask
    // =========================================================================

    // Bit-per-tile, row-major, x fastest, 1 = present, LSB-first within each
    // byte — the order the builder writes (np.packbits(bitorder="little")),
    // the one thing meta.json does not state. An absent mask means "assume
    // present" and let a single 404 mark the tile failed.
    _decodeMask(b64) {
      if (!b64) return null;
      try {
        return base64ToBytes(b64);
      } catch (e) {
        return null;
      }
    },

    _present(mask, tx, ty) {
      if (!mask || this.gridCols <= 0) return true;
      if (tx < 0 || ty < 0 || tx >= this.gridCols) return false;
      const i = ty * this.gridCols + tx;
      const byte = mask[i >> 3];
      if (byte === undefined) return false;
      return ((byte >> (i & 7)) & 1) === 1;
    },

    // =========================================================================
    // toggle state
    // =========================================================================

    // The viewer owns the #btn-boundaries cycle (off -> cell -> nucleus -> both).
    // Read whatever shape it hands us and fall back to the viewer's own state,
    // so this module keeps working if ctx ever loses the field.
    _activeKinds(ctx) {
      if (ctx.active === false) return [];
      let want = ctx.kinds;
      if (want == null && Array.isArray(ctx.active)) want = ctx.active;
      if (want == null && typeof VIEWER !== "undefined" && VIEWER && Array.isArray(VIEWER.boundariesKinds)) {
        want = VIEWER.boundariesKinds;
      }
      if (want == null) want = (ctx.active === true) ? this.kindNames : [];
      return want.filter((n) => this._kinds.has(n));
    },
  };

  window.PVBoundaries = PVB;
})();
