// PointillViz — the export recipe: what the user chose, as plain data.
//
// A recipe is the ONLY thing that stands between the export UI and the
// registry. The panel edits a recipe; the registry validates one and builds
// from it. Nothing here touches the DOM, and nothing here writes into an
// analysis module — that separation is the point. A provider is asked what it
// has; it is never told what the user picked.
//
// SHAPE
//   {
//     dataset: "<name>",                         // the recipe is only valid here
//     providers: { [id]: { include, subIds } },  // subIds: null = "all of them"
//     columns:   { [fileId]: [ { key, name } ] } // order + renames, per file
//   }
//
// COLUMN KEYS
//   `providerId \u0000 originalName`. Stable across a rename (the name moves,
//   the key does not) and across a reorder, so reconciling a recipe against a
//   changed session is a set operation on keys rather than a guess.
//
// WHAT IS NOT IN THE RECIPE
//   cell_index. It is synthesised by the writer, always first, never renamed
//   and never removed, so it cannot be edited into an invalid state — the
//   guarantee is structural rather than a rule the UI has to remember.
const EXPORT_RECIPE = {
  SEP: "\u0000",
  CELLS_FILE: "cells.csv",

  key(providerId, columnName) { return providerId + this.SEP + columnName; },
  providerOfKey(key) { return String(key).split(this.SEP)[0]; },

  fileIdFor(provider) {
    if (provider.kind === "cells") return this.CELLS_FILE;
    if (provider.kind === "table") return `tables/${EXPORT_ARCHIVE.safeName(provider.id)}.csv`;
    // A finished document keeps its own extension: renaming a PDF to .json in
    // the sidebar would produce a file no reader could open.
    if (provider.kind === "file") {
      return `figures/${EXPORT_ARCHIVE.safeName(provider.id)}.${provider.ext || "pdf"}`;
    }
    return `regions/${EXPORT_ARCHIVE.safeName(provider.id)}.json`;
  },

  // ---- creation ------------------------------------------------------------
  // A fresh recipe includes everything currently available, with every
  // sub-item selected, as the STARTING POINT: "open the panel and press
  // Export" yields everything; every narrowing is something the user does.
  create(ctx, registry) {
    const recipe = { dataset: ctx ? ctx.meta.name : null, providers: {}, columns: {}, dropped: {} };
    return this.reconcile(recipe, ctx, registry);
  },

  // ---- reconciliation ------------------------------------------------------
  // Bring a recipe back in line with what the session actually holds, WITHOUT
  // discarding the user's decisions. Called whenever availability may have
  // moved: a finished analysis, a cleared cache, a reopened panel.
  //
  //   newly available provider  -> added, included (it is data the user just
  //                                produced; it also shows up in the summary,
  //                                so it is never a silent addition)
  //   provider gone             -> dropped, together with its columns
  //   new column inside a kept provider (a newly scored pathway)
  //                             -> appended at the end of that file's order
  //   column gone               -> removed, order of the rest preserved
  //   include / rename / order  -> preserved verbatim
  reconcile(recipe, ctx, registry) {
    if (!ctx) return { dataset: null, providers: {}, columns: {}, dropped: {} };
    // A recipe from another dataset is not repaired, it is replaced: cell
    // indices, pathway ids and category levels all belong to one dataset.
    if (recipe && recipe.dataset && recipe.dataset !== ctx.meta.name) {
      recipe = { dataset: ctx.meta.name, providers: {}, columns: {}, dropped: {} };
    }
    const out = {
      dataset: ctx.meta.name,
      providers: {},
      columns: {},
      // Columns the user removed one at a time. Kept BESIDE `columns` rather
      // than cut out of it, for the same reason `seenSubIds` exists: the list
      // has to be able to tell "deliberately removed" from "not seen yet", and
      // a removed column has to come back to ITS OWN PLACE, not to the end.
      dropped: {},
    };
    const prev = (recipe && recipe.providers) || {};
    const prevCols = (recipe && recipe.columns) || {};
    const prevDropped = (recipe && recipe.dropped) || {};

    for (const p of registry.providers()) {
      if (!registry.availability(p, ctx).ok) continue;      // gone or never there
      const before = prev[p.id];
      const subs = registry.subItems(p, ctx);               // [] when the provider has none
      let subIds = null, seenSubIds = null;
      if (subs.length) {
        const live = new Set(subs.map(s => s.id));
        if (before && Array.isArray(before.subIds)) {
          // Keep what is still there, in the user's order.
          subIds = before.subIds.filter(id => live.has(id));
          // Only GENUINELY NEW sub-items are added. `seenSubIds` is what makes
          // that distinction possible: without it, an id the user deliberately
          // unticked is indistinguishable from one that has just appeared, and
          // every reconcile would silently tick it again.
          const seen = new Set(Array.isArray(before.seenSubIds) ? before.seenSubIds : before.subIds);
          for (const s of subs) if (!seen.has(s.id)) subIds.push(s.id);
        } else {
          subIds = subs.map(s => s.id);
        }
        seenSubIds = subs.map(s => s.id);
      }
      out.providers[p.id] = {
        include: before ? before.include !== false : true,
        subIds,
        seenSubIds,
      };
    }

    // Columns, per file, from the providers that survived.
    for (const p of registry.providers()) {
      const state = out.providers[p.id];
      if (!state) continue;
      // Neither a JSON object nor a finished document has a column model.
      if (p.kind === "object" || p.kind === "file") continue;
      const fileId = this.fileIdFor(p);
      const live = registry.outlineColumns(p, ctx, state.subIds);
      if (!live.length) continue;
      const wanted = live.map(c => ({ key: this.key(p.id, c.name), name: c.name }));
      const existing = prevCols[fileId] || [];
      const byKey = new Map(existing.map(c => [c.key, c]));
      const list = out.columns[fileId] || (out.columns[fileId] = []);
      // Preserve the previous order for keys we already knew…
      for (const old of existing) {
        if (this.providerOfKey(old.key) !== p.id) continue;
        const still = wanted.find(w => w.key === old.key);
        if (still) list.push({ key: old.key, name: old.name });
      }
      // …then append genuinely new columns at the end.
      for (const w of wanted) {
        if (!byKey.has(w.key)) list.push(w);
      }
    }
    // Other providers' columns in a shared file (cells.csv) keep their relative
    // position: rebuild each file's list in the previous global order where
    // possible. The per-provider loop above appends by provider; this pass
    // restores the user's cross-provider ordering.
    for (const fileId of Object.keys(out.columns)) {
      const existing = prevCols[fileId] || [];
      if (!existing.length) continue;
      const rank = new Map(existing.map((c, i) => [c.key, i]));
      out.columns[fileId].sort((a, b) => {
        const ra = rank.has(a.key) ? rank.get(a.key) : Number.MAX_SAFE_INTEGER;
        const rb = rank.has(b.key) ? rank.get(b.key) : Number.MAX_SAFE_INTEGER;
        return ra - rb;
      });
    }

    // Removals survive a reconcile — otherwise every recalculated pathway or
    // reopened panel would quietly put back a column the user threw away.
    // Keys whose column no longer exists at all are forgotten: keeping them
    // would resurrect a removal against a future column of the same name.
    for (const fileId of Object.keys(prevDropped)) {
      const live = new Set((out.columns[fileId] || []).map(c => c.key));
      const keep = (prevDropped[fileId] || []).filter(k => live.has(k));
      if (keep.length) out.dropped[fileId] = keep;
    }
    return out;
  },

  // ---- queries -------------------------------------------------------------
  isIncluded(recipe, providerId) {
    const s = recipe && recipe.providers && recipe.providers[providerId];
    return !!(s && s.include);
  },
  subIds(recipe, providerId) {
    const s = recipe && recipe.providers && recipe.providers[providerId];
    return s ? s.subIds : null;
  },

  // Files this recipe will actually produce, in archive order.
  files(recipe, ctx, registry) {
    const out = [];
    let hasCells = false;
    for (const p of registry.providers()) {
      if (!this.isIncluded(recipe, p.id)) continue;
      if (!registry.availability(p, ctx).ok) continue;
      if (p.kind === "cells") { hasCells = true; continue; }
      const id = this.fileIdFor(p);
      // A table whose every column has been removed is not written, so it is
      // not listed either — the sidebar may not name a file the writer will
      // not produce.
      if (p.kind === "table" && this._emptied(recipe, id)) continue;
      out.push({ id, kind: p.kind, label: p.label, providerId: p.id });
    }
    if (hasCells && !this._emptied(recipe, this.CELLS_FILE)) {
      out.unshift({ id: this.CELLS_FILE, kind: "cells", label: "Cell table", providerId: null });
    }
    return out;
  },

  // Deliberately emptied: every column this file could carry was removed one
  // by one. Distinct from "no plan yet", which means the provider's own order
  // is used — telling the two apart is exactly what `dropped` is for.
  _emptied(recipe, fileId) {
    return !this.columnsFor(recipe, fileId).length && this.droppedFor(recipe, fileId).length > 0;
  },

  // The columns of one file, in export order, with the names the user chose.
  // Only columns whose provider is included AND which have not been removed
  // one by one are returned — unchecking a provider or removing a single
  // column hides it without losing its position or its name.
  //
  // THIS IS THE ONE ANSWER. The header strip, the row preview, the manifest
  // and the CSV writer all ask this function, so "the preview shows what the
  // file will contain" is structural rather than a promise kept by hand.
  columnsFor(recipe, fileId) {
    const list = (recipe && recipe.columns && recipe.columns[fileId]) || [];
    return list.filter(c => this.isIncluded(recipe, this.providerOfKey(c.key))
                         && !this.isDropped(recipe, fileId, c.key));
  },

  // ---- removing single columns --------------------------------------------
  // For a column that has no selection of its own anywhere else. A column that
  // DOES — a pathway score, which owns a checkbox in its provider's sub-item
  // list — is removed by unticking that box instead. One column, one
  // authority, never two that can disagree.
  droppedFor(recipe, fileId) {
    return (recipe && recipe.dropped && recipe.dropped[fileId]) || [];
  },
  isDropped(recipe, fileId, key) {
    return this.droppedFor(recipe, fileId).includes(key);
  },
  dropColumn(recipe, fileId, key) {
    if (!recipe) return recipe;
    if (!recipe.dropped) recipe.dropped = {};
    const list = recipe.dropped[fileId] || (recipe.dropped[fileId] = []);
    if (!list.includes(key)) list.push(key);
    return recipe;
  },
  restoreColumn(recipe, fileId, key) {
    if (!recipe || !recipe.dropped || !recipe.dropped[fileId]) return recipe;
    recipe.dropped[fileId] = recipe.dropped[fileId].filter(k => k !== key);
    if (!recipe.dropped[fileId].length) delete recipe.dropped[fileId];
    return recipe;
  },
  // The removed columns of a file, in the order they will return to.
  removedColumns(recipe, fileId) {
    const all = (recipe && recipe.columns && recipe.columns[fileId]) || [];
    return all.filter(c => this.isIncluded(recipe, this.providerOfKey(c.key))
                        && this.isDropped(recipe, fileId, c.key));
  },

  // ---- the download, as the user will receive it ---------------------------
  // Everything below answers one question: what lands in the download folder?
  // The archive model is what the sidebar renders, what build() writes, and
  // what validate() checks — one description, so the preview cannot promise a
  // layout the writer does not produce.
  //
  // manifest.json and README.txt are ALWAYS part of it. They are listed here
  // rather than appended silently by the writer, because a preview that omits
  // two files the user will actually receive is exactly the uncertainty this
  // model exists to remove.
  ALWAYS: [
    { id: "__manifest", base: "manifest", ext: "json", label: "What this export is and where it came from" },
    { id: "__readme",   base: "README",   ext: "txt",  label: "How to read these files" },
  ],

  defaultArchiveBase(ctx) {
    return EXPORT_ARCHIVE.safeName(`${ctx.meta.name}_pointillviz-export`);
  },
  archiveBase(recipe, ctx) {
    const custom = recipe && recipe.archiveName;
    return (custom && String(custom).trim()) || this.defaultArchiveBase(ctx);
  },

  // Split a produced path into the parts the sidebar shows and the user edits.
  // The FOLDER is presentation; the extension is never editable.
  _split(fileId) {
    const slash = fileId.lastIndexOf("/");
    const folder = slash < 0 ? null : fileId.slice(0, slash);
    const leaf = slash < 0 ? fileId : fileId.slice(slash + 1);
    const dot = leaf.lastIndexOf(".");
    return { folder, base: dot < 0 ? leaf : leaf.slice(0, dot), ext: dot < 0 ? "" : leaf.slice(dot + 1) };
  },

  // The default name a file carries when the user has not renamed it. Derived
  // from the provider's HUMAN LABEL, never from its id: the sidebar is a
  // picture of the user's download, and "categories.names_and_colors.json" is
  // an implementation detail leaking into it. The id stays the internal key.
  defaultBaseFor(fileId, registry) {
    if (fileId === this.CELLS_FILE) return "cells";
    const meta = this.ALWAYS.find(a => a.id === fileId);
    if (meta) return meta.base;
    const p = registry && registry.providers().find(x => this.fileIdFor(x) === fileId);
    if (p && p.label) {
      const nice = String(p.label).trim().toLowerCase()
        .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
      if (nice) return nice;
    }
    return this._split(fileId).base;
  },

  // A stored name is returned VERBATIM, empty included. Falling back to the
  // default when the field is blank would make an empty name silently revert
  // instead of being reported, and the user would never learn why their rename
  // did not take.
  fileBase(recipe, fileId, registry) {
    if (recipe && recipe.fileNames && Object.prototype.hasOwnProperty.call(recipe.fileNames, fileId)) {
      return String(recipe.fileNames[fileId]);
    }
    return this.defaultBaseFor(fileId, registry);
  },
  setFileName(recipe, fileId, base) {
    if (!recipe.fileNames) recipe.fileNames = {};
    recipe.fileNames[fileId] = String(base);
    return recipe;
  },
  setArchiveName(recipe, base) { recipe.archiveName = String(base); return recipe; },

  // The complete download description.
  //   kind    "archive" — several files, wrapped in one .zip
  //           "single"  — exactly one file, downloaded as itself
  //   name    what the download will literally be called
  //   entries what is inside, in write order, each with the path build() uses
  //
  // The "single" branch is not dead code waiting for a feature: it is what
  // keeps the sidebar honest if the always-included pair ever becomes
  // optional. Showing a folder around one file would be an invented container.
  archive(recipe, ctx, registry) {
    const entries = [];
    for (const f of this.files(recipe, ctx, registry)) {
      const parts = this._split(f.id);
      const base = this.fileBase(recipe, f.id, registry);
      entries.push({
        fileId: f.id, kind: f.kind, providerId: f.providerId,
        folder: parts.folder, base, ext: parts.ext,
        path: (parts.folder ? parts.folder + "/" : "") + base + (parts.ext ? "." + parts.ext : ""),
        label: f.label, editable: true,
      });
    }
    for (const a of this.ALWAYS) {
      const base = this.fileBase(recipe, a.id, registry);
      entries.push({
        fileId: a.id, kind: "meta", providerId: null,
        folder: null, base, ext: a.ext, path: base + "." + a.ext,
        label: a.label, editable: false,
      });
    }
    const single = entries.length === 1;
    return {
      kind: single ? "single" : "archive",
      name: single ? entries[0].path : this.archiveBase(recipe, ctx) + ".zip",
      base: single ? entries[0].base : this.archiveBase(recipe, ctx),
      ext: single ? entries[0].ext : "zip",
      entries,
    };
  },

  // Where a produced file ends up inside the archive. build() asks this, so a
  // rename in the sidebar is the same string the writer uses.
  pathFor(recipe, fileId, registry) {
    const parts = this._split(fileId);
    const base = this.fileBase(recipe, fileId, registry);
    return (parts.folder ? parts.folder + "/" : "") + base + (parts.ext ? "." + parts.ext : "");
  },

  // ---- editing -------------------------------------------------------------
  setInclude(recipe, providerId, on) {
    const s = recipe.providers[providerId];
    if (s) s.include = !!on;
    return recipe;
  },
  setSubInclude(recipe, providerId, subId, on) {
    const s = recipe.providers[providerId];
    if (!s || !Array.isArray(s.subIds)) return recipe;
    const has = s.subIds.includes(subId);
    if (on && !has) s.subIds.push(subId);
    if (!on && has) s.subIds = s.subIds.filter(x => x !== subId);
    return recipe;
  },
  rename(recipe, fileId, key, name) {
    const list = recipe.columns && recipe.columns[fileId];
    if (!list) return recipe;
    const c = list.find(x => x.key === key);
    if (c) c.name = String(name);
    return recipe;
  },
  // Reordering is expressed in the order the USER SEES — the header strip's
  // arrows and its drop targets both count visible chips. The stored list also
  // holds removed columns and columns of an unticked provider; stepping one
  // position in THAT list would jump over a hidden neighbour and look like a
  // click that did nothing. So the visible neighbour is found first, and the
  // stored list is spliced at that neighbour's real position.
  move(recipe, fileId, key, delta) {
    const list = recipe.columns && recipe.columns[fileId];
    if (!list) return recipe;
    const visible = this.columnsFor(recipe, fileId);
    const v = visible.findIndex(x => x.key === key);
    if (v < 0) return recipe;
    const target = visible[v + (delta < 0 ? -1 : 1)];
    if (!target) return recipe;                       // already at an end
    this._spliceBefore(list, key, target.key, delta > 0);
    return recipe;
  },

  // `index` is a position among the VISIBLE columns, as the strip renders them.
  moveTo(recipe, fileId, key, index) {
    const list = recipe.columns && recipe.columns[fileId];
    if (!list) return recipe;
    const visible = this.columnsFor(recipe, fileId);
    if (!visible.length) return recipe;
    const from = visible.findIndex(x => x.key === key);
    if (from < 0) return recipe;
    const j = Math.max(0, Math.min(visible.length - 1, index));
    if (j === from) return recipe;
    this._spliceBefore(list, key, visible[j].key, j > from);
    return recipe;
  },

  // Move `key` to sit immediately before (or after) `anchorKey` in the stored
  // list, leaving every other entry — visible or not — exactly where it was.
  _spliceBefore(list, key, anchorKey, after) {
    const i = list.findIndex(x => x.key === key);
    if (i < 0) return null;
    const [item] = list.splice(i, 1);
    const a = list.findIndex(x => x.key === anchorKey);
    if (a < 0) { list.splice(i, 0, item); return null; }
    list.splice(after ? a + 1 : a, 0, item);
    return null;
  },

  // ---- validation ----------------------------------------------------------
  // Returns [] when the recipe can be built. Every message is written to be
  // shown to the user unchanged. Called by the builder on every edit (so a
  // problem is visible while it is being made) AND by the registry before a
  // single byte is written (so a stale UI can never smuggle one through).
  NAME_RE: /^[A-Za-z][A-Za-z0-9_.\- ]*$/,
  RESERVED: ["cell_index"],
  // File and archive names are stricter than column names: they become entries
  // in a zip and then files on a disk. No slashes (a name is not a path), no
  // leading dot (hidden files), no trailing dot or space (Windows drops them
  // silently, which would make a rename quietly not stick).
  FILE_NAME_RE: /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/,

  validateFileBase(base) {
    const s = String(base == null ? "" : base);
    if (!s.trim()) return "A file name cannot be empty.";
    if (s !== s.trim()) return "A file name cannot start or end with a space.";
    if (/[\/\\]/.test(s)) return "A file name cannot contain “/” or “\\”.";
    // Explicit list plus the control range, written with escapes: a class
    // like [ -:] reads as a list but is a RANGE from space to colon, which
    // would reject digits, dot and dash.
    if (/[:*?"<>|]/.test(s) || /[\u0000-\u001f\u007f]/.test(s)) {
      return "A file name cannot contain : * ? \" < > | or control characters.";
    }
    if (s.endsWith(".")) return "A file name cannot end with a dot.";
    if (!this.FILE_NAME_RE.test(s)) {
      return "A file name must start with a letter or digit and may contain only letters, digits, spaces, dot, dash and underscore.";
    }
    return null;
  },

  validate(recipe, ctx, registry) {
    const errors = [];
    if (!recipe || !ctx) return [{ message: "No dataset is open." }];
    if (recipe.dataset && recipe.dataset !== ctx.meta.name) {
      return [{ message: "This selection belongs to a different dataset." }];
    }
    const files = this.files(recipe, ctx, registry);
    if (!files.length) {
      // Two different situations, two different sentences: nothing ticked, or
      // everything ticked but every column removed by hand. Sending the user
      // to the checkboxes when the problem is the header strip wastes their
      // time.
      const emptied = Object.keys(recipe.dropped || {}).length > 0
        && Object.keys(recipe.providers || {}).some(id => recipe.providers[id].include);
      errors.push({ message: emptied
        ? "Every column has been removed. Put one back with the + buttons, or tick more content."
        : "Nothing is selected — choose at least one item." });
    }

    // ---- the download's own names ------------------------------------------
    const dl = this.archive(recipe, ctx, registry);
    if (dl.kind === "archive") {
      const bad = this.validateFileBase(dl.base);
      if (bad) errors.push({ target: "archive", message: `Archive name: ${bad}` });
    }
    // Collisions are checked on the FULL path, so two files that differ only
    // by folder are fine and two that would land on top of each other are not.
    // Compared case-insensitively because macOS and Windows would treat them as
    // the same file even where the zip entry names differ.
    const byPath = new Map();
    for (const e of dl.entries) {
      const bad = e.editable ? this.validateFileBase(e.base) : null;
      if (bad) { errors.push({ target: "file", fileId: e.fileId, message: `“${e.path}”: ${bad}` }); continue; }
      const key = e.path.toLowerCase();
      if (byPath.has(key)) {
        errors.push({ target: "file", fileId: e.fileId,
          message: `Two files would both be called “${e.path}”. Rename one — nothing is overwritten, the export is refused.` });
        continue;
      }
      byPath.set(key, e.fileId);
    }

    for (const f of files) {
      if (f.kind === "object" || f.kind === "file") continue;
      const cols = this.columnsFor(recipe, f.id);
      if (!cols.length) {
        errors.push({ file: f.id, message: `“${f.id}” would have no columns.` });
        continue;
      }
      const seen = new Map();
      for (const c of cols) {
        const raw = c.name == null ? "" : String(c.name);
        const name = raw.trim();
        if (!name) {
          errors.push({ file: f.id, key: c.key, message: "A column name cannot be empty." });
          continue;
        }
        if (f.id === this.CELLS_FILE && this.RESERVED.includes(name.toLowerCase())) {
          errors.push({ file: f.id, key: c.key,
                        message: `“${name}” is reserved — cell_index is always written first.` });
          continue;
        }
        if (!this.NAME_RE.test(name)) {
          errors.push({ file: f.id, key: c.key,
                        message: `“${name}” must start with a letter and may contain only letters, digits, spaces, dot, dash and underscore.` });
          continue;
        }
        const lower = name.toLowerCase();
        if (seen.has(lower)) {
          errors.push({ file: f.id, key: c.key,
                        message: `“${name}” is used twice in ${f.id}. Column names must be unique.` });
          continue;
        }
        seen.set(lower, c.key);
      }
    }
    return errors;
  },

  // A short human summary for the small panel: "cells.csv · 2 result tables · …"
  summary(recipe, ctx, registry) {
    const files = this.files(recipe, ctx, registry);
    const out = [];
    const cells = files.find(f => f.kind === "cells");
    if (cells) {
      const n = this.columnsFor(recipe, this.CELLS_FILE).length;
      out.push(`cells.csv (${n + 1} column${n === 0 ? "" : "s"})`);
    }
    const tables = files.filter(f => f.kind === "table").length;
    if (tables) out.push(`${tables} result table${tables === 1 ? "" : "s"}`);
    const objects = files.filter(f => f.kind === "object").length;
    if (objects) out.push(`${objects} region file${objects === 1 ? "" : "s"}`);
    out.push("manifest.json");
    out.push("README.txt");
    return out;
  },
};

if (typeof module !== "undefined" && module.exports) module.exports = EXPORT_RECIPE;
