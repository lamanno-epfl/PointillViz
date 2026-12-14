// Server-side picker. The server enforces the import root.

const SERVER_BROWSER = {
  KINDS: {
    h5ad: { title: "Choose .h5ad files", one: "an .h5ad file", many: ".h5ad files", icon: "description" },
    store: { title: "Choose a SpatialData .zarr store", one: "a store", many: "stores", icon: "deployed_code" },
    table: { title: "Choose a transcripts table", one: "a table", many: "tables", icon: "table_view" },
  },
  _s: null,
  _last: "",         // the folder of the last choice: the next browser opens there
  _wired: false,

  get isOpen() { return this._s !== null; },

  // A new request cancels the previous selection.
  choose(kind, multiple) {
    if (this._s) this._finish([]);
    this._wire();
    return new Promise((resolve) => {
      const k = this.KINDS[kind] ? kind : "h5ad";
      this._s = { kind: k, multiple: !!multiple, resolve, picked: new Map(), here: null,
                  parent: null, root: null, back: document.activeElement, seq: 0 };
      this._el("sb-title").textContent = this.KINDS[k].title;
      this._el("sb-list").innerHTML = "";
      this._el("sb-path").value = "";
      this._status("");
      this._paintFoot();
      showModal("server-browser-modal", true);
      this.go(this._last);
    });
  },

  cancel() { if (this._s) this._finish([]); },

  async go(path) {
    const s = this._s;
    if (!s) return;
    const seq = ++s.seq;
    const list = this._el("sb-list");
    list.classList.add("is-listing");
    let data;
    try {
      data = await apiGET(`/api/browse?kind=${s.kind}&path=${encodeURIComponent(path || "")}`);
    } catch (e) {
      data = { error: (e.payload && e.payload.error) || String(e.message || e) };
    }
    if (this._s !== s || seq !== s.seq) return;   // closed, or another folder asked for since
    list.classList.remove("is-listing");
    if (data.error) {
      // Fall back to the start folder if the last selection disappeared.
      if (!s.here && path) return this.go("");
      this._status(data.error);
      this._el("sb-path").value = s.here || "";
      return;
    }
    this._status("");
    Object.assign(s, { here: data.path, parent: data.parent, root: data.root });
    s.picked.clear();
    this._paint(data);
  },

  _paint(data) {
    const s = this._s, k = this.KINDS[s.kind];
    this._el("sb-path").value = data.path;
    const up = this._el("sb-up");
    up.disabled = !data.parent;
    up.title = data.parent ? "Up one folder"
      : data.root ? `${data.root} is the top folder PointillViz opens files from` : "The top of the disk";
    const dirs = data.dirs.map(d =>
      `<button type="button" class="bn-row bn1-dir${d.n ? " has-h5ad" : ""}" data-dir="${escapeAttr(d.path)}" title="${escapeAttr(d.name)}">
         <span class="bn-row-name"><span class="material-symbols-outlined" aria-hidden="true">folder</span><span class="bn1-dir-name">${escapeHtml(d.name)}</span></span>
         <span class="bn-row-n">${d.n || ""}</span>
       </button>`).join("");
    const files = data.files.map(f =>
      `<button type="button" class="bn-row bn1-dir bn1-file" data-file="${escapeAttr(f.path)}" data-name="${escapeAttr(f.name)}" aria-pressed="false" title="${escapeAttr(f.name)}">
         <span class="bn-row-name"><span class="material-symbols-outlined" aria-hidden="true">${k.icon}</span><span class="bn1-dir-name">${escapeHtml(f.name)}</span></span>
         <span class="bn-row-n"></span>
       </button>`).join("");
    const list = this._el("sb-list");
    list.innerHTML = dirs + files
      || `<div class="bn1-dirs-none sb-none"><span class="material-symbols-outlined" aria-hidden="true">folder_off</span><span>No folders or ${k.many} here</span></div>`;
    list.scrollTop = 0;
    this._paintFoot();
    (list.querySelector(".bn1-dir") || this._el("sb-path")).focus({ preventScroll: true });
  },

  _pick(row) {
    const s = this._s, p = row.dataset.file;
    if (!s.multiple) s.picked.clear();
    if (s.multiple && s.picked.has(p)) s.picked.delete(p);
    else s.picked.set(p, row.dataset.name);
    this._el("sb-list").querySelectorAll(".bn1-file").forEach(r => {
      const on = s.picked.has(r.dataset.file);
      r.classList.toggle("is-picked", on);
      r.setAttribute("aria-pressed", String(on));
    });
    this._paintFoot();
  },

  _paintFoot() {
    const s = this._s;
    if (!s) return;
    const k = this.KINDS[s.kind], n = s.picked.size;
    this._el("sb-open").disabled = !n;
    this._el("sb-count").textContent = !n
      ? (s.multiple ? `Choose one or more ${k.many}` : `Choose ${k.one}`)
      : n === 1 ? s.picked.values().next().value : `${n} ${k.many}`;
  },

  _status(msg) {
    const el = this._el("sb-status");
    el.textContent = msg || "";
    el.hidden = !msg;
  },

  _finish(paths) {
    const s = this._s;
    if (!s) return;
    this._s = null;
    if (paths.length && s.here) this._last = s.here;
    showModal("server-browser-modal", false);
    try { if (s.back && s.back.isConnected) s.back.focus({ preventScroll: true }); } catch {}
    s.resolve(paths);
  },

  _el(id) { return document.getElementById(id); },

  _wire() {
    if (this._wired) return;
    this._wired = true;
    const list = this._el("sb-list"), input = this._el("sb-path");
    list.addEventListener("click", (e) => {
      const row = e.target.closest("button.bn1-dir");
      if (!row || !this._s) return;
      if (row.dataset.dir) this.go(row.dataset.dir);
      else this._pick(row);
    });
    list.addEventListener("dblclick", (e) => {
      const row = e.target.closest("button.bn1-file");
      if (!row || !this._s) return;
      if (!this._s.picked.has(row.dataset.file)) this._pick(row);
      this._finish([...this._s.picked.keys()]);
    });
    list.addEventListener("keydown", (e) => {
      const s = this._s;
      if (!s) return;
      const rows = Array.from(list.querySelectorAll("button.bn1-dir"));
      const at = rows.indexOf(document.activeElement);
      if (e.key === "ArrowDown" && rows.length) { e.preventDefault(); rows[Math.min(rows.length - 1, at + 1)].focus(); }
      else if (e.key === "ArrowUp" && at > 0) { e.preventDefault(); rows[at - 1].focus(); }
      else if (e.key === "ArrowRight" && at >= 0 && rows[at].dataset.dir) { e.preventDefault(); this.go(rows[at].dataset.dir); }
      else if ((e.key === "ArrowLeft" || e.key === "Backspace") && s.parent) { e.preventDefault(); this.go(s.parent); }
    });
    this._el("sb-up").addEventListener("click", () => { if (this._s && this._s.parent) this.go(this._s.parent); });
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || !this._s) return;
      e.preventDefault();
      const typed = input.value.trim();
      if (typed) this.go(typed);
    });
    this._el("sb-open").addEventListener("click", () => {
      if (this._s && this._s.picked.size) this._finish([...this._s.picked.keys()]);
    });
    for (const id of ["sb-cancel", "sb-x"]) this._el(id).addEventListener("click", () => this.cancel());
    const modal = this._el("server-browser-modal");
    modal.querySelector(".modal-backdrop").addEventListener("click", () => this.cancel());
    // Escape discards a typed path before closing the picker.
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !this._s) return;
      e.preventDefault();
      e.stopPropagation();
      if (document.activeElement === input && input.value.trim() !== (this._s.here || "")) {
        input.value = this._s.here || "";
        return;
      }
      this.cancel();
    }, true);
  },
};
