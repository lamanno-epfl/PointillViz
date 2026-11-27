// PointillViz — the Assistant: Claude Code, driven from this page.
//
// ONE panel, and it is a NOTEBOOK.
//
// The figure answering your question should not sit in the same scroll as a
// log line about a font cache, yet a result must never be closable apart
// from the question that produced it — a scientific record must not allow
// that. So the two are separated by TYPOGRAPHY AND DISCLOSURE within one
// window rather than by geometry:
//
//   an ENTRY is one turn — the question, the method, everything published,
//   and what it cost. Entries are numbered and separated by a hairline.
//
//   the METHOD is a <details> that holds every tool call, thinking block and
//   permission record for that entry. Open while the turn runs so you can
//   watch it work; one line the moment it finishes. Twenty tool calls occupy
//   one line, which is the whole reason prose stays readable.
//
//   the STREAM is what the model chose to publish, through publish_panel,
//   interleaved with its prose in arrival order. The publish/don't-publish
//   distinction is legible at a glance: a published panel is a rule-topped
//   section with a mono-caps title, an unpublished tool call is a dimmed line
//   inside a closed drawer.
//
// Sizing and placement are CSS and PANEL_INTERACTIONS respectively. This file
// does not compute a width, a height, a left or a top: a width written from
// window.innerWidth would differ on every screen and stop applying after the
// user's first resize, because .pv-panel-explicit-size wins with !important
// and nothing ever removes it from a float-only panel.
//
// Transport is a cursor poll against /api/agent/events, matching the atlas /
// QC / communities job endpoints this app already polls. Events are
// append-only and carry a monotonic index, so a dropped request costs one
// round trip and never a message.

const ASSISTANT = {
  sessionId: null,
  cursor: 0,
  running: false,
  allowCommands: true,
  // Off/Ask/Allow for the viewer-control tool family (camera, tabs, paint,
  // sections, selection) — a SEPARATE setting from allowCommands, because the
  // two gate unrelated things: a shell command the assistant's own process
  // runs, versus the ONE browser tab showing this notebook. Off by default
  // and never carried from one notebook to the next (see backend.agent.
  // Session.__init__ — the server's default is the source of truth; this
  // is only what the panel shows until the first status/poll answer arrives).
  viewerControl: "off",
  // Screenshots are the one piece of view_context NOT sent by default — see
  // frontend/js/viewContext.js. Armed by the "Attach view" composer button,
  // consumed (and reset) by the very next send(), never persisted across
  // messages: attaching one is a per-message, explicit action every time.
  _attachScreenshot: false,
  status: null,           // last /api/agent/status payload
  entries: [],            // {n, el, stream, stepBlocks, sessionId, prompt, …}

  // WHICH RUNTIME, in two variables, because they answer two questions and are
  // different for as long as it takes to press New after changing the picker.
  providerId: null,       // what the USER chose for the NEXT session. `null`
                          // means "whatever the server calls its default", and
                          // then the session POST names no runtime at all.
  sessionProvider: null,  // what the session on screen is actually running on,
                          // as the server reported it. Read from the session
                          // response, from every poll, and from an archived
                          // record — never assumed from the picker.

  channel: "trace",       // "trace" | "readouts"
  readouts: 0,            // R01, R02… across the whole notebook
  results: [],            // {rid, domId, panel, sessionId, title, kind}

  _probing: false,       // a status probe is in flight; see _renderGate
  _panel: null,
  _ctl: null,
  _timer: null,
  _polling: false,        // an in-flight poll; see _poll
  _pollFails: 0,          // consecutive failed polls; see _poll
  _idleSweeps: 0,
  _open: false,
  _resumeTried: false,    // resume-last runs at most once per page load
  _replaySid: null,       // the session a replayed notebook's figures belong to
  _replayArchived: false, // true WHILE replaying a dead session's record
  _sessionEpoch: 0,       // bumped whenever a session is created or cleared,
                          // so an in-flight resume can tell its world moved
  _viewerControlPending: null,   // the value a setViewerControl() call is
                                 // still trying to confirm (server round
                                 // trip in flight, or no session exists yet
                                 // to confirm against) — null once the
                                 // select's value and `viewerControl` agree.
                                 // See setViewerControl's own note.
  _viewerControlReqSeq: 0,       // bumped on every setViewerControl() call;
                                 // a response is applied only if it is still
                                 // the MOST RECENT call when it resolves —
                                 // an earlier call's late answer is discarded
                                 // outright rather than overwriting a newer
                                 // one's result, in either direction.
  _LAST_KEY: "pv_asst_last_session",
  _SIGNED_IN_KEY: "pv_asst_signed_in_",
  _SIGN_IN_POLL_MS: 2000,
  _signIns: {},           // runtime id -> {state, url, note}: what the card shows
  _signInTimer: null,
  _PROVIDER_KEY: "pv_asst_provider",
  _modelPrefs: {},
  _modelCatalogs: {},
  _modelLoads: {},
  _creatingSession: null,
  sessionSettings: null,
  _customModel: false,
  _MODEL_PREFS_KEY: "pv_asst_model_settings",
  _providerSig: null,     // what the picker's options were last built from
  _pending: null,         // the permission currently blocking the turn
  _pendingRest: [],       // approvals queued behind it; see _raisePermission
  _countdown: null,
  _pendingEntry: null,    // the question on screen since Enter, until the
                          // server records it (`user`); see send()
  _runtimeLive: undefined, // the server's word on whether the session's agent
                           // process is up; false or no session means the next
                           // message starts it ("Agent starting…")

  // ---- lifecycle ---------------------------------------------------------

  async init() {
    // Before the first status, so the very first render of the picker and the
    // gate is about the runtime this user chose last time rather than about
    // the server's default followed by a visible correction.
    this.providerId = this._savedProvider();
    try {
      const saved = typeof STORE !== "undefined" ? STORE.get(this._MODEL_PREFS_KEY, {}) : {};
      this._modelPrefs = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
    } catch (_) { this._modelPrefs = {}; }
    // The launcher is there whenever this server answers for the Assistant,
    // whether or not anybody is signed in: the panel is where they sign in. It
    // does not answer a page reached some other way than this computer (the
    // guard refuses), and no session could be run from one of those anyway.
    try {
      this.status = await (await fetch("/api/agent/status")).json();
    } catch (e) {
      this.status = null;
    }
    const launcher = $("#assistant-launcher");
    if (!launcher) return;
    launcher.hidden = !this._providers().length;
    launcher.onclick = () => this.toggle();

    // One shortcut to reach it from anywhere, as embedded agent panels in
    // other tools have.
    document.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey &&
          (e.key === "j" || e.key === "J")) {
        if (!this._providers().length) return;
        e.preventDefault();
        // A panel opened BEFORE the export mode was entered is still
        // display:"" and counts as on-screen, so this branch would focus an
        // invisible textarea without ever reaching open(). Hence the guard
        // here as well as there.
        if (this._refuseInExportMode()) return;
        if (this._onScreen()) $("#assistant-input") && $("#assistant-input").focus();
        else this.open();
      }
    });
  },

  // INTEGRATION GUARD — the Design workspace owns the whole screen.
  //
  // body.pv-report-mode hides every floating panel with visibility:hidden
  // (design.css), and this panel is one of them. Without this, Cmd/Ctrl+J and
  // the launcher would both "work": a session would start, a panel would be
  // built, an input focused — all of it invisible, so the key would look dead
  // and a turn could be typed into nothing.
  //
  // The workspace is NOT closed for the user: the designer may hold a page
  // mid-edit, and throwing that away to answer a keystroke would be far worse
  // than declining it. So this refuses, says why through the app's own toast,
  // and leaves both surfaces exactly as they were.
  //
  // The BODY CLASS is the signal rather than REPORT_WORKSPACE.isOpen(): it is
  // the same switch that hides the panel, and it keeps this file free of a
  // dependency on the export modules (an install without them simply never
  // carries the class).
  _refuseInExportMode() {
    if (!document.body.classList.contains("pv-report-mode")) return false;
    if (typeof toast === "function") {
      toast("The assistant is hidden while Design is open — "
          + "close Design first.", "warn");
    }
    return true;
  },

  // Is the panel actually in front of the user? NOT the same question as
  // `this._open`, and the difference is a dead shortcut and a dead launcher.
  // PANEL_RAIL.minimize() writes `display: none` on the element itself and
  // hands back a rail tab; it has no idea this module exists and never tells
  // it. So after a minimize `_open` is still true, and an entry point reading
  // it would misfire: Cmd/Ctrl+J would focus a textarea inside a hidden panel
  // — which silently does nothing — and the launcher would run close() on an
  // already-hidden panel, so the first click would appear to be ignored.
  // Asking the DOM, and the rail, is the only answer that cannot drift.
  _onScreen() {
    if (!this._panel || this._panel.style.display === "none") return false;
    if (typeof PANEL_RAIL !== "undefined" && PANEL_RAIL.isMinimized &&
        PANEL_RAIL.isMinimized(this._panel)) return false;
    return true;
  },

  toggle() { return this._onScreen() ? this.close() : this.open(); },

  async open() {
    // Before _ensurePanel: refusing has to leave NO panel and NO session
    // behind, not a hidden one. See _refuseInExportMode.
    if (this._refuseInExportMode()) return;
    if (!this._ensurePanel()) return;
    // Come back through restore() when the rail is holding it, never by
    // writing `display` ourselves: restore() is what removes the tab, and a
    // tab left standing for a panel that is already on screen is a control
    // that does nothing.
    if (typeof PANEL_RAIL !== "undefined" && PANEL_RAIL.isMinimized &&
        PANEL_RAIL.isMinimized(this._panel)) PANEL_RAIL.restore(this._panel);
    this._panel.style.display = "";
    this._open = true;
    // The canonical open, and the whole of it. undock() appends to the shared
    // floating layer, wires drag and resize, places at the shared right anchor
    // (rail-aware, viewport-clamped, measured against the panel's real width)
    // and raises — one call. It no-ops once the panel is already floating,
    // which is what preserves a position the user chose.
    if (this._ctl.isFloating()) this._ctl.bringToFront();
    else this._ctl.undock();
    // The panel outlives the dataset: it is scope:"global", so it survives
    // going back to Home and opening something else. Re-read on every open, or
    // the fascia keeps naming whatever was on screen when it was last built.
    this._syncScope();
    // Re-mount what close() tore down. The stage host is permanent markup, so
    // this is simply "start the orb again"; _mountOrb is idempotent.
    this._mountOrb();
    // _refreshStatus also resumes the last notebook on the first ready
    // refresh with nothing on screen — live sessions re-adopted, dead ones
    // replayed as a read-only record.
    await this._refreshStatus();
    // A turn can still be running behind a panel that was closed mid-flight.
    if (this.sessionId && (this.running || this._pending)) this._startPolling();
    const input = $("#assistant-input");
    if (input && !this._panel.classList.contains("is-gated")) input.focus();
  },

  close() {
    if (this._panel) this._panel.style.display = "none";
    this._open = false;
    // Deliberately NOT stopping the poll while work is outstanding. Polling a
    // live turn behind a hidden panel costs one request every 450 ms and keeps
    // the session honest.
    if (!this.running && !this._pending) this._stopPolling();
    // The orb does stop, though. close() only sets display:none, so the canvas
    // stays in the document and the library's IntersectionObserver never fires —
    // a hidden panel would otherwise keep a rAF loop running for as long as the
    // tab is open. open() re-mounts it.
    this._destroyOrb();
    const launcher = $("#assistant-launcher");
    if (launcher) launcher.focus();
  },

  async _refreshStatus(force) {
    // `_probing` is what the "Checking…" card reads. It matters on the very
    // first open: a probe runs a CLI process, and a panel that looks broken
    // for half a second gets a Retry press before it has answered.
    this._probing = true;
    this._renderGate();
    try {
      this.status = await (await fetch(
        "/api/agent/status" + (force ? "?force=1" : ""))).json();
    } catch (e) { /* keep the last known state */ }
    this._probing = false;
    this._renderGate();
    this._adoptSignIn();
    // Resume the last notebook on the FIRST refresh that finds us ready with
    // nothing on screen. Living here rather than only in open() covers the
    // gate's Retry button: sign in, press Retry, and the notebook comes back
    // — instead of the first send silently overwriting the stored last
    // session with a fresh empty one.
    if (this._ready() && this._panel && !this.sessionId &&
        !this.entries.length && !this._resumeTried) {
      this._resumeTried = true;
      await this._resumeLast();
      if (this.sessionId && (this.running || this._pending)) this._startPolling();
    }
  },

  // Every runtime the server registered, in its order. Empty against a server
  // that does not report `providers` — see the shim in _activeProvider.
  _providers() {
    const s = this.status || {};
    return Array.isArray(s.providers) ? s.providers : [];
  },

  // One entry by id, or null. Null for an id the server does not register,
  // which is what a stale stored choice and a session left over from a
  // differently-configured server both look like.
  _provider(id) {
    return (id && this._providers().find((p) => p.id === id)) || null;
  },

  // The provider a new session will use, and what the server said about it.
  // The user's choice wins over the server's default — including when that
  // choice has since gone unusable, because gating on "you picked Codex and
  // Codex is signed out" is the truth, and the picker beside the gate is how
  // it is undone. One entry of `status.providers`, or a shim built from the
  // top-level fields when talking to a server that does not report them.
  _activeProvider() {
    const s = this.status || {};
    const list = this._providers();
    if (list.length) {
      return this._provider(this.providerId) ||
             list.find((p) => p.id === s.active) || list[0];
    }
    if (!s.auth) return null;
    return { id: null, label: "the assistant",
             available: !!s.sdk, reason: s.sdk_reason || "",
             auth: s.auth,
             state: s.sdk ? (s.auth.logged_in ? "ready" : "logged_out") : "missing" };
  },

  // The states a user may actually work in. `unknown` is here for the same
  // reason it is selectable at all: the runtime is INSTALLED, and the only
  // thing missing is THIS APP'S ability to ask whether somebody is signed in.
  // Refusing to open would turn a gap in our knowledge into a lockout for a
  // user who is perfectly signed in. If they are not, the runtime says so
  // itself on the first turn, in its own words, which beats a guess made here.
  _usableState(state) { return state === "ready" || state === "unknown"; },

  _ready() {
    const p = this._activeProvider();
    return !!(p && this._usableState(p.state));
  },

  // ---- the gate ----------------------------------------------------------
  //
  // Six states, and they are six because they need six different actions from
  // the user. Five come from the server as `provider.state`; `checking` is the
  // browser's own, and it exists because a probe runs a CLI process — a panel
  // that looks broken for half a second is a panel people press Retry on
  // before it has answered.
  //
  //   checking     a probe is in flight, nothing is known yet
  //   ready        installed and signed in — no gate at all
  //   unknown      installed, and the runtime offers NO read-only way to ask
  //                whether anybody is signed in. Usable, because locking out a
  //                signed-in user over our own blind spot would be the worse
  //                error — but never described as signed in, because nothing
  //                here knows that.
  //   logged_out   installed, nobody signed in. The user signs in with the
  //                runtime's OWN command, started by the card's button or typed
  //                in their own terminal. PointillViz never asks for a
  //                password, a token or any credential, and stores none: the
  //                sign-in belongs to the vendor's CLI.
  //   missing      the runtime is not installed
  //   error        the probe itself failed — a wedged CLI, a timeout
  //
  _renderGate() {
    const body = $("#assistant-gate");
    if (!body || !this._panel) return;
    const p = this._activeProvider();
    const gated = !this._ready();
    // The card a runtime that cannot be asked gets instead of the gate. It is
    // about the runtime answering the notebook on screen, like the account.
    const offered = !gated && this._offersSignIn(this._provider(this.sessionProvider) || p);
    this._panel.classList.toggle("is-gated", gated);
    body.hidden = !gated && !offered;
    // Before the early return, and deliberately: the fascia survives the gate
    // (only the body, composer and approval bar are hidden by .is-gated), so
    // the picker is the one control still reachable when the chosen runtime is
    // the reason the panel is gated — which is exactly when it is needed.
    this._syncProvider();
    if (!gated) {
      const who = $("#assistant-who");
      if (who) {
        // The account shown is the one ANSWERING the notebook on screen, not
        // the one a new notebook would use. Those differ for as long as it
        // takes to press New after changing the picker, and naming the wrong
        // account beside a running turn is a claim about who ran it.
        const auth = ((this._provider(this.sessionProvider) || p) || {}).auth || {};
        // Not "signed in" while the card below says that cannot be known.
        const name = auth.label || auth.email || auth.method || (offered ? "" : "signed in");
        // How the user is authenticated, in words, from the non-secret mode
        // the provider reported. Never derived here from anything, and blank
        // when the provider would not say — a guess about which credential is
        // in use is worse than silence.
        const how = { subscription: "subscription", api_key: "API key" }[auth.mode];
        who.textContent = how ? `${name} · ${how}` : name;
      }
      if (offered) {
        const shown = this._provider(this.sessionProvider) || p;
        body.innerHTML = this._signInHtml(shown);
        this._wireSignIn(shown);
      } else {
        body.innerHTML = "";     // gone, not merely out of sight
      }
      return;
    }
    // Whoever the last runtime was signed in as, this one is not: the picker can
    // move from a signed-in runtime to a signed-out one's card.
    const who = $("#assistant-who");
    if (who) who.textContent = "";
    const label = (p && p.label) || "the assistant";
    const auth = (p && p.auth) || {};
    if (this._probing && !this.status) {
      body.innerHTML = this._gateHtml(
        "Checking…", `Asking whether ${label} is available on this machine.`, "");
    } else if (!p) {
      body.innerHTML = this._gateHtml(
        "No assistant runtime is registered",
        "The server reported no providers at all.", "");
    } else if (p.state === "error") {
      body.innerHTML = this._gateHtml(
        "Could not check " + label,
        "The check itself failed. Nothing was changed. Press Retry.",
        "", p.reason || "");
    } else if (p.state === "missing") {
      body.innerHTML = this._gateHtml(
        "One package missing",
        p.reason || `${label} is not installed.`,
        auth.hint_install || this._installHint(p));
    } else if (this._canSignIn(p)) {
      body.innerHTML = this._signInHtml(p);
    } else {
      body.innerHTML = this._gateHtml(
        "Sign in once, in a terminal",
        `This uses your own ${label} account — no API key, and PointillViz ` +
        "never sees your password or token. Run this in any terminal, finish " +
        "the sign-in in your browser, then press Retry. You will not need the " +
        "terminal again.",
        auth.hint || "",
        auth.reason || "");
    }
    const retry = $("#assistant-gate-retry");
    if (retry) retry.onclick = () => this._refreshStatus(true);
    if (p) this._wireSignIn(p);
  },

  // The install command, when the server put one in the reason. Kept dumb on
  // purpose: the gate prints what the provider said and invents nothing.
  _installHint(p) {
    const m = /Install it with:\s*(.+)$/.exec(p.reason || "");
    return m ? m[1].trim() : "";
  },

  // `command` is optional: "Checking…" and a failed probe have nothing for
  // the user to type, and an empty <code> block reads as a missing value.
  _gateHtml(title, prose, command, detail) {
    return `
      <div class="de-state" role="status">
        <span class="es-title">${asstEsc(title)}</span>
        <p>${asstEsc(prose)}</p>
        ${this._cmdHtml(command)}
        ${detail ? `<p class="asst-gate-detail">${asstEsc(detail)}</p>` : ""}
        <div class="asst-gate-actions">
          <button type="button" id="assistant-gate-retry" class="btn btn-primary">Retry</button>
        </div>
      </div>`;
  },

  _cmdHtml(command) {
    return !command ? "" : `<div class="asst-cmd">
          <code>${asstEsc(command)}</code>
          <button type="button" class="btn-mini asst-icon-btn" data-copy="${asstEsc(command)}"
                  title="Copy" aria-label="Copy this command"
            ><span class="material-symbols-outlined" aria-hidden="true">content_copy</span></button>
        </div>`;
  },

  // ---- signing in from the card ------------------------------------------
  //
  // The button starts the runtime's OWN sign-in command on this computer
  // (backend/agent_login.py), and that command opens the vendor's page in the
  // browser. The card has no field, on purpose: a code the vendor's page asks
  // to paste goes into a terminal and never through this app, which is what the
  // terminal command under the button is for.
  //
  // A runtime that answers whether somebody is signed in stays behind the gate
  // until it answers yes, and then the card goes by itself. One whose check went
  // unanswered (`unknown`: Antigravity's asks its vendor's servers) works
  // whatever this card says, so the card sits above the notebook without
  // blocking anything, and goes when the person says they are signed in or a
  // question is answered.

  _canSignIn(p) { return !!(p && p.auth && p.auth.sign_in); },

  // Whether the picker may land on this runtime. A signed-out one with a button
  // is worth going to: it is how someone signed in to one runtime reaches
  // another's card.
  _selectable(p) {
    return this._usableState(p.state) || (p.state === "logged_out" && this._canSignIn(p));
  },

  _offersSignIn(p) {
    return !!p && p.state === "unknown" && this._canSignIn(p) && !this._saidSignedIn(p.id);
  },

  // A yes or no and nothing else, like the chosen runtime: there is no
  // credential here to store.
  _saidSignedIn(id) {
    try {
      return typeof STORE !== "undefined" && !!STORE.get(this._SIGNED_IN_KEY + id, false);
    } catch (e) { return false; }
  },
  _saySignedIn(id, yes) {
    try {
      if (typeof STORE === "undefined") return;
      if (yes) STORE.set(this._SIGNED_IN_KEY + id, true);
      else STORE.del(this._SIGNED_IN_KEY + id);
    } catch (e) { /* storage may be unavailable */ }
  },

  _signInHtml(p) {
    const label = asstEsc(p.label);
    const auth = p.auth || {};
    const run = this._signIns[p.id] || {};
    const waiting = run.state === "waiting";
    // The runtime that cannot be asked cannot end the wait by itself either.
    const blind = p.state === "unknown";
    const ownAccount = "no API key, and PointillViz never sees your password or token.";
    const link = /^https:\/\//.test(run.url || "")
      ? ` If no browser opened, <a href="${asstEsc(run.url)}" target="_blank"
           rel="noopener noreferrer">open the sign-in page</a>.`
      : "";
    const prose = waiting
      ? (blind ? "Finish in your browser, then press I'm signed in."
               : "Finish in your browser. This card goes away by itself.") +
        link + " If the page shows a code to paste, use the terminal command below instead."
      : blind
        ? `PointillViz cannot ask ${label} whether you are signed in. If you are not, ` +
          `sign in once with your own account — ${ownAccount}`
        : `This uses your own ${label} account — ${ownAccount}`;
    const then = blind ? "press I'm signed in" : "press Retry";
    const lead = auth.hint_remote ? "Not working?" : "Not working, or on a remote machine?";
    return `
      <div class="de-state" role="status">
        <span class="es-title">Sign in once</span>
        <p>${prose}</p>
        <div class="asst-gate-actions">
          <button type="button" id="assistant-gate-signin" class="btn btn-primary"${waiting ? " disabled" : ""}
            >${waiting ? "Waiting for sign-in…" : `Sign in to ${label}`}</button>
          ${waiting ? `<button type="button" id="assistant-gate-cancel" class="btn">Cancel</button>` : ""}
          ${blind ? `<button type="button" id="assistant-gate-signedin" class="btn">I'm signed in</button>` : ""}
        </div>
        ${run.note ? `<p class="asst-gate-detail">${asstEsc(run.note)}</p>` : ""}
        ${!auth.hint ? "" : `<p class="asst-gate-detail">${lead} Run this in any terminal, then ${then}:</p>`}
        ${this._cmdHtml(auth.hint)}
        ${!auth.hint_remote ? "" : `<p class="asst-gate-detail">On a remote machine:</p>`}
        ${this._cmdHtml(auth.hint_remote)}
        ${!blind && auth.reason ? `<p class="asst-gate-detail">${asstEsc(auth.reason)}</p>` : ""}
        ${blind ? "" : `<div class="asst-gate-actions">
          <button type="button" id="assistant-gate-retry" class="btn">Retry</button>
        </div>`}
      </div>`;
  },

  _wireSignIn(p) {
    const go = $("#assistant-gate-signin");
    if (go) go.onclick = () => this._startSignIn(p.id);
    const cancel = $("#assistant-gate-cancel");
    if (cancel) cancel.onclick = () => this._cancelSignIn(p.id);
    const said = $("#assistant-gate-signedin");
    if (said) said.onclick = () => {
      this._saySignedIn(p.id, true);
      this._cancelSignIn(p.id);
    };
  },

  async _startSignIn(id) {
    // Before the request, so the button cannot be pressed twice.
    this._signIns[id] = { state: "waiting", url: "" };
    this._renderGate();
    let r = { state: "failed" };
    try {
      const res = await fetch("/api/agent/login", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: id }) });
      if (res.ok) r = await res.json();
    } catch (e) { /* reported as a failed sign-in */ }
    // Cancelled while the request was out.
    if (this._signIns[id]) this._applySignIn(id, r);
  },

  async _cancelSignIn(id) {
    const running = !!this._signIns[id];
    delete this._signIns[id];
    this._syncSignInPoll();
    this._renderGate();
    if (!running) return;
    try {
      await fetch("/api/agent/login/cancel", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: id }) });
    } catch (e) { /* the server's own time limit stops it */ }
  },

  // Rendered only when something changed: this runs every two seconds, and the
  // card is a live region holding a button somebody may be about to press.
  _applySignIn(id, r) {
    if (r.signed_in === true) {
      delete this._signIns[id];
      this._syncSignInPoll();
      this._refreshStatus(true).then(() => {
        const input = $("#assistant-input");
        if (input && this._onScreen() && !this._panel.classList.contains("is-gated")) input.focus();
      });
      return;
    }
    const before = this._signIns[id] || {};
    const p = this._provider(id);
    const next = r.state === "waiting"
      ? { state: "waiting", url: r.url || "" }
      : { state: "idle", url: "", note: {
          failed: "The sign-in did not finish. Try again, or use the terminal command below.",
          timed_out: "The sign-in waited too long and was stopped. Try again, or use the terminal command below.",
          finished: p && p.state === "unknown"
            ? "The sign-in command ended. If you signed in, press I'm signed in."
            : "The sign-in command ended, but nobody is signed in yet. Try again, or use the terminal command below.",
        }[r.state] || "" };
    this._signIns[id] = next;
    if (next.state !== before.state || next.url !== before.url || next.note !== before.note) {
      this._renderGate();
    }
    this._syncSignInPoll();
  },

  // One timer for however many are waiting, and none when nothing is. It keeps
  // going behind a closed panel so the card is right when it opens again; the
  // server's own time limit ends every wait.
  _syncSignInPoll() {
    const waiting = Object.keys(this._signIns).filter((id) => this._signIns[id].state === "waiting");
    if (!waiting.length) {
      clearTimeout(this._signInTimer);
      this._signInTimer = null;
    } else if (!this._signInTimer) {
      this._signInTimer = setTimeout(async () => {
        this._signInTimer = null;
        await Promise.all(waiting.map((id) => this._pollSignIn(id)));
        this._syncSignInPoll();
      }, this._SIGN_IN_POLL_MS);
    }
  },

  async _pollSignIn(id) {
    let r = null;
    try {
      const res = await fetch(`/api/agent/login?provider=${encodeURIComponent(id)}`);
      if (res.ok) r = await res.json();
    } catch (e) { /* counted below */ }
    const run = this._signIns[id];
    if (!run || run.state !== "waiting") return;     // cancelled meanwhile
    if (r) { this._applySignIn(id, r); return; }
    // Five misses in a row is a server that has gone, and nothing is waiting.
    run.misses = (run.misses || 0) + 1;
    if (run.misses >= 5) this._applySignIn(id, { state: "failed" });
  },

  // A sign-in outlives the page that started it: after a reload the command is
  // still running, and the card must say so rather than offer to start another.
  async _adoptSignIn() {
    const p = this._activeProvider();
    if (!p || !p.id || this._signIns[p.id] || !this._canSignIn(p)) return;
    if (p.state === "unknown" && this._saidSignedIn(p.id)) return;
    try {
      const r = await (await fetch(`/api/agent/login?provider=${encodeURIComponent(p.id)}`)).json();
      if (r.state === "waiting" && !this._signIns[p.id]) this._applySignIn(p.id, r);
    } catch (e) { /* nothing to adopt, then */ }
  },

  // What a turn says about the runtime that cannot be asked. An answer means
  // somebody is signed in; a failure may mean nobody is, so the card comes back,
  // and it blocks nothing if the failure was something else. A dead session's
  // record says nothing about now.
  _learnSignIn(ok) {
    if (this._replayArchived) return;
    const p = this._provider(this.sessionProvider);
    if (!p || p.state !== "unknown" || !this._canSignIn(p)) return;
    if (ok === this._saidSignedIn(p.id)) return;
    this._saySignedIn(p.id, ok);
    if (ok) this._cancelSignIn(p.id);
    else this._renderGate();
  },

  // ---- session -----------------------------------------------------------

  // The id of the most recent session, kept across reloads so open() can
  // offer the notebook back. STORE is util.js's localStorage shorthand; the
  // guards make its absence (a stripped-down embed, a blocked storage) cost
  // the resume feature and nothing else.
  _storeLast(sid) {
    try {
      if (typeof STORE === "undefined") return;
      if (sid) STORE.set(this._LAST_KEY, sid);
      else STORE.del(this._LAST_KEY);
    } catch (e) { /* storage may be unavailable */ }
  },
  _lastSession() {
    try {
      return typeof STORE !== "undefined" ? STORE.get(this._LAST_KEY, null) : null;
    } catch (e) { return null; }
  },

  // The chosen runtime, kept across reloads for the same reason the last
  // session id is: a preference that has to be re-set on every page load is
  // not a preference. AN ID AND NOTHING ELSE is stored — never a token, a key,
  // an account name or any part of one. There is nothing else to store: the
  // frontend never sees a credential, because every sign-in belongs to the
  // vendor's own CLI and is read back only as the non-secret `auth` summary.
  _storeProvider(id) {
    try {
      if (typeof STORE === "undefined") return;
      if (id) STORE.set(this._PROVIDER_KEY, id);
      else STORE.del(this._PROVIDER_KEY);
    } catch (e) { /* storage may be unavailable */ }
  },
  _savedProvider() {
    try {
      return typeof STORE !== "undefined" ? STORE.get(this._PROVIDER_KEY, null) : null;
    } catch (e) { return null; }
  },

  // Hand a session back to the server rather than merely forgetting it here.
  //
  // NOT AWAITED, on purpose. The panel has already moved on, nothing it
  // renders depends on the answer, and a runtime teardown gives a CLI
  // subprocess up to five seconds to go quietly — five seconds of a frozen
  // picker on the one interaction that has to feel immediate. A failure is
  // swallowed for the same reason: the six-hour sweep is still behind this,
  // so the worst case is a session that lingers until that sweep.
  _closeSession(sid) {
    if (!sid) return;
    try {
      fetch("/api/agent/close",
            { method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ session_id: sid }) }).catch(() => {});
    } catch (e) { /* the panel has already moved on */ }
  },

  async _ensureSession() {
    if (this.sessionId) return true;
    if (this._creatingSession) return this._creatingSession;
    // A notebook reopened from its record (Notebooks, a reload, a session the
    // server swept) is CONTINUED under its own id, on its own runtime; only an
    // empty panel gets a new session.
    const pending = this._replaySid && this.entries.length
      ? this._continueSession(this._replaySid) : this._createSession();
    this._creatingSession = pending;
    this._syncProvider();
    try { return await pending; }
    finally {
      if (this._creatingSession === pending) this._creatingSession = null;
      this._syncProvider();
    }
  },

  async _createSession() {
    const epoch = this._sessionEpoch;
    try {
      // NO CHOICE MEANS NO KEY. A panel that has never been asked which
      // runtime to use, and whose active one is the server's own default,
      // names no runtime, so the server's default applies without a special
      // case here. The one exception: when nobody chose but the runtime ON
      // SCREEN is not the server's default (because the default is not
      // installed), that one is named, because the panel is already showing
      // it and the session has to match what it says. Model and effort follow
      // the same rule — absent unless chosen.
      const pid = this.providerId || (this._activeProvider() || {}).id;
      const prefs = this._effectiveSettings(pid);
      const body = {};
      if (pid && (this.providerId || pid !== "claude")) body.provider = pid;
      if (prefs.model) body.model = prefs.model;
      if (prefs.effort) body.effort = prefs.effort;
      const r = await fetch("/api/agent/session", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await r.json().catch(() => ({}));
      if (epoch !== this._sessionEpoch) {
        if (r.ok && data.session_id) this._closeSession(data.session_id);
        return false;
      }
      if (!r.ok) {
        this._note(asstEsc(data.error || "Could not start a session."), "error");
        return false;
      }
      this.sessionId = data.session_id;
      this.cursor = data.cursor || 0;
      this.allowCommands = data.allow_commands !== false;
      this.viewerControl = data.viewer_control || "off";
      this._runtimeLive = data.runtime_live;
      // What the SERVER says it started, never what we asked for: a server
      // that ignored the request, or defaulted elsewhere, must show its own
      // answer on the plate rather than ours.
      this.sessionProvider = data.provider || null;
      this.sessionSettings = data.settings || null;
      this._sessionEpoch++;
      this._storeLast(this.sessionId);
      this._syncMode();
      this._syncViewerControl();
      await this._applyPendingViewerControl();
      // Through the gate rather than straight to _syncProvider: the ACCOUNT on
      // the plate belongs to the runtime that just started, and it is the gate
      // that writes it. Without this the plate would keep naming the previous
      // runtime's account until the next status refresh.
      this._renderGate();
      return true;
    } catch (e) {
      this._note("Could not reach the server.", "error");
      return false;
    }
  },

  // A viewer-control choice made before the session existed
  // (setViewerControl declines to guess at a server confirmation with nothing
  // to confirm against, and just remembers the choice) is applied for real
  // against the session that just came into being — otherwise it would
  // silently stay whatever a new session starts at ("off"), even though the
  // select had shown something else the whole time. Awaited by its callers, so
  // nothing that depends on the session (starting with the very first send())
  // can run ahead of the policy it is meant to have in place before that.
  async _applyPendingViewerControl() {
    if (this._viewerControlPending == null) return;
    if (this._viewerControlPending !== this.viewerControl) {
      await this.setViewerControl(this._viewerControlPending);
    } else {
      this._viewerControlPending = null;
      this._syncViewerControl();
    }
  },

  // Continue the notebook on screen under its OWN id: the server makes a
  // session on its record and its runtime (backend agent.reopen_session), and
  // the first message reopens the runtime's own conversation, or carries the
  // record into a new one. The cursor stays where the replay left it unless
  // the server's record is shorter, so nothing is applied twice.
  async _continueSession(sid) {
    const epoch = this._sessionEpoch;
    try {
      const r = await fetch("/api/agent/session", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ notebook: sid }),
      });
      const data = await r.json().catch(() => ({}));
      if (epoch !== this._sessionEpoch) return false;
      if (!r.ok) {
        this._note(asstEsc(data.error || "This notebook could not be continued."), "error");
        return false;
      }
      this.sessionId = data.session_id;
      if (Number.isFinite(data.cursor)) this.cursor = Math.min(this.cursor, data.cursor);
      this.allowCommands = data.allow_commands !== false;
      this.viewerControl = data.viewer_control || "off";
      this._runtimeLive = data.runtime_live;
      this.sessionProvider = data.provider || this.sessionProvider;
      this.sessionSettings = data.settings || this.sessionSettings;
      this._sessionEpoch++;
      this._storeLast(this.sessionId);
      this._syncMode();
      this._syncViewerControl();
      await this._applyPendingViewerControl();
      this._renderGate();
      if (data.running) {
        this.running = true;
        this._setBusy(true);
        this._startPolling();
      }
      return true;
    } catch (e) {
      this._note("Could not reach the server.", "error");
      return false;
    }
  },

  // Reopen the last notebook after a reload or a server restart.
  async _resumeLast() {
    const sid = this._lastSession();
    if (!sid || this.sessionId || this.entries.length) return false;
    return this._openRecord(sid, { forgetIfGone: true });
  },

  // Show one notebook in the empty panel. Two cases, told apart by the
  // backend: its session is still LIVE (the poll returns events with no
  // `archived` flag) and is simply adopted — cursor, policy, a running turn's
  // spinner and any pending approval all come back — or it is not, and its
  // events.jsonl record is replayed through the renderer: figures resolve
  // against its run directory, permission records show their verdicts but
  // never raise a live approval bar, and the next question continues it
  // (_ensureSession → _continueSession).
  async _openRecord(sid, { forgetIfGone = false } = {}) {
    // The panel is fully interactive while this fetch runs — a send or New
    // during it creates a fresh session that the stale response must never
    // be spliced over. Same staleness class _poll guards with its captured
    // sid; the epoch also covers the window inside newSession where the old
    // session is cleared but the new one has not yet been created.
    const epoch = this._sessionEpoch;
    let data;
    try {
      const r = await fetch(
        `/api/agent/events?session=${encodeURIComponent(sid)}&cursor=0`);
      if (!r.ok) {
        // 410: no live session and no record — for example a cleaned runs/
        // directory. Forget it so this fetch happens once.
        if (r.status === 410 && forgetIfGone) this._storeLast(null);
        return false;
      }
      data = await r.json();
    } catch (e) { return false; }
    if (epoch !== this._sessionEpoch || this.sessionId || this.entries.length) {
      return false;
    }
    const events = data.events || [];
    const archived = !!data.archived;
    // An archived record with no user turn renders an empty notebook with a
    // banner — worse than the empty state. A live session is adopted even
    // when empty: it is real and sendable.
    if (archived && !events.some(ev => ev.t === "user")) return false;

    this._replaySid = sid;
    // Live or archived, the record says which runtime answered it. `null` for
    // a record that does not name one — the picker then shows the notebook as
    // locked without naming a runtime nobody wrote down.
    this.sessionProvider = data.provider || null;
    this.sessionSettings = data.settings || null;
    if (!archived) this.sessionId = sid;
    else {
      this._note("Reopened notebook. Your next question continues it.", "note");
    }
    this._replayArchived = archived;
    try {
      for (const ev of events) this._apply(ev);
    } finally {
      this._replayArchived = false;
    }
    this.cursor = data.cursor || events.length;
    if (archived) {
      // Any approval the dead session was still waiting on can never be
      // answered; its drawer record must not claim otherwise.
      $$("#assistant-notebook .asst-perm-record .asst-verdict")
        .forEach(v => {
          if (v.classList.length === 1) {
            v.className = "asst-verdict expired";
            v.textContent = "expired";
          }
        });
      const open = this._entry();
      if (open && !open.closed) {
        // A turn that died emits `error` with no `done`; the replay marks
        // the entry errored, and the glyph must say crash, not Stop.
        this._closeEntry(open.errored ? { error: true } : { interrupted: true });
      }
      this.running = false;
      this._setBusy(false);
    } else {
      this.allowCommands = data.allow_commands !== false;
      this.viewerControl = data.viewer_control || "off";
      this._runtimeLive = data.runtime_live;
      this._syncMode();
    this._syncViewerControl();
      this.running = !!data.running;
      this._setBusy(this.running);
      if (this.running || this._pending) this._startPolling();
    }
    this._syncCount();
    // The reopened notebook names the runtime that produced it — including a
    // dead one, whose record is the only place that answer now exists.
    this._renderGate();
    return true;
  },

  async newSession() {
    // The notebook on screen is kept — its record stays in runs/ and it is
    // listed under Notebooks, where it can be continued — so leaving it needs
    // no confirmation. A running turn is the exception: New stops it.
    if (this.running && typeof confirm === "function" &&
        !confirm("A turn is still running. Start a new notebook anyway? " +
                 "The running turn stops; this notebook stays under Notebooks.")) return;
    // Given back to the server, not merely forgotten here, exactly as the
    // runtime switch does: New is the main way to abandon a session, and the
    // guarantee has to hold for the control people actually press. The record
    // on disk is untouched by closing: `close_session` ends the live session,
    // and events.jsonl stays where a replay — or a continuation — finds it.
    const abandoned = this.sessionId;
    this._clearNotebook();
    this._closeSession(abandoned);
    await this._ensureSession();
    const input = $("#assistant-input");
    if (input) input.focus();
  },

  // Empty the panel and forget the session it showed, for New and for opening
  // another notebook. Nothing on the server is touched here.
  _clearNotebook() {
    this.sessionId = null;
    this.sessionProvider = null;
    this.sessionSettings = null;
    this.cursor = 0;
    this.entries = [];
    this.results = [];
    this.readouts = 0;
    this._pending = null;
    this._pendingRest = [];
    this._pendingEntry = null;   // its element goes with the notebook below
    this._runtimeLive = undefined;
    this._replaySid = null;
    this._resumeTried = true;    // New means new — never resume over it
    this._sessionEpoch++;        // and an in-flight resume must notice
    this._stopPolling();
    this.running = false;
    this.closeFocus();
    this.toggleIndex(false);
    this._setBusy(false);
    // Both orbs: innerHTML = "" below detaches the composing one, and a new
    // notebook is the natural place to give the status orb back its memory too.
    $("#assistant-notebook").innerHTML = "";
    const meter = $("#assistant-meter");
    if (meter) meter.disabled = true;
    this._renderPending();
    this._renderEmpty();
    // _syncCount unlocks the picker on its way past: the lock is "this
    // notebook has entries", and the notebook was just emptied.
    this._syncCount();
  },

  // ---- notebooks ---------------------------------------------------------
  // Every notebook with a question in it, newest first, from the server's
  // records (GET /api/agent/notebooks). Opening one replays it here; the next
  // question continues it under its own id and runtime.

  async toggleNotebooks(force) {
    const box = $("#assistant-notebooks");
    const btn = $("#assistant-notebooks-btn");
    if (!box) return;
    const open = force != null ? !!force : box.hidden;
    box.hidden = !open;
    if (btn) btn.setAttribute("aria-expanded", String(open));
    if (!open) return;
    this.toggleIndex(false);
    this.toggleAgent(false);
    box.innerHTML = `<p class="asst-notebooks-note" role="status">Loading…</p>`;
    let list = null;
    try {
      const r = await fetch("/api/agent/notebooks");
      if (r.ok) list = (await r.json()).notebooks || [];
    } catch (e) { list = null; }
    if (box.hidden) return;                       // closed while it loaded
    box.innerHTML = this._notebooksHtml(list);
    const here = box.querySelector("[aria-current]") || box.querySelector("button:not([disabled])");
    if (here) here.focus();
  },

  _notebooksHtml(list) {
    const busy = this.running || !!this._pending || !!this._creatingSession;
    const head = `<div class="asst-notebooks-head"><span>Notebooks</span>` +
      (busy ? `<span class="asst-notebooks-hint">Stop the running turn to switch</span>` : "") +
      `</div>`;
    if (list === null) {
      return head + `<p class="asst-notebooks-note" role="alert">The notebooks could not be loaded.</p>`;
    }
    if (!list.length) {
      return head + `<p class="asst-notebooks-note">No notebooks yet. Each one you ask a question in is kept here.</p>`;
    }
    const current = this.sessionId || this._replaySid;
    return head + `<ul class="asst-notebooks-list">` + list.map((nb) => {
      const here = nb.id === current;
      const runtime = (this._provider(nb.provider) || {}).label || nb.provider || "";
      const n = Number(nb.entries) || 0;
      const meta = [`${n} ${n === 1 ? "entry" : "entries"}`, runtime, this._ago(nb.updated),
                    here ? "open" : (nb.running ? "running" : "")].filter(Boolean).join(" · ");
      return `<li><button type="button" data-notebook="${asstEsc(nb.id)}"` +
        `${here ? ' aria-current="true"' : ""}${busy && !here ? " disabled" : ""}>` +
        `<span class="asst-notebooks-title">${asstEsc(nb.title || "Untitled")}</span>` +
        `<span class="asst-notebooks-meta">${asstEsc(meta)}</span></button></li>`;
    }).join("") + `</ul>`;
  },

  // "just now", "12 min ago", "3 h ago", "yesterday", then the date.
  _ago(ts) {
    const t = Number(ts) || 0;
    const s = Math.max(0, Date.now() / 1000 - t);
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    if (s < 2 * 86400) return "yesterday";
    return new Date(t * 1000).toLocaleDateString(undefined,
      { year: "numeric", month: "short", day: "numeric" });
  },

  // Leave the notebook on screen (its session is given back to the server;
  // its record stays) and show `sid` in its place.
  async openNotebook(sid) {
    this.toggleNotebooks(false);
    if (!sid || sid === (this.sessionId || this._replaySid)) return;
    if (this.running || this._pending || this._creatingSession) return;
    const leaving = this.sessionId;
    this._clearNotebook();
    this._resumeTried = true;    // a reload's resume must not land on top of it
    this._storeLast(sid);
    this._closeSession(leaving);
    if (!(await this._openRecord(sid))) {
      this._note("That notebook could not be opened.", "error");
      return;
    }
    if (this.sessionId && (this.running || this._pending)) this._startPolling();
    const input = $("#assistant-input");
    if (input && !this._panel.classList.contains("is-gated")) input.focus();
  },

  // ---- sending -----------------------------------------------------------

  // The lasso, read at SEND time — the same read-at-run-time rule plugins.js
  // states over its _subset/_sectionFilter: a selection is viewer state, and
  // the message must carry what the user is looking at when they press Run,
  // not what they had selected when the panel opened. Null — meaning the
  // message carries no selection at all — when the lasso modules are absent
  // or nothing is selected.
  //
  // ATLAS DATASETS: indices are positions in the browser's COMPOSED space
  // (whichever sections, at whatever LOD, in whatever order this viewer
  // currently holds) — a space the backend cannot rebind from indices alone.
  // So an atlas selection also carries its own composition, the version it
  // was drawn under, and a fingerprint of the two together
  // (ATLAS.compositionFingerprint(), which the backend recomputes and
  // compares — see backend/agent.py::_bind_atlas_selection). If the
  // fingerprint is not ready yet (a recompose just happened and the async
  // hash has not landed), the selection is withheld entirely rather than
  // sent unverifiable — same as "nothing selected".
  _selection() {
    if (typeof POLYGON === "undefined" || typeof VIEWER === "undefined") return null;
    const sel = POLYGON.selectedIndices;
    if (!sel || !sel.length) return null;
    // publishSelection is the one producer of selectedIndices and stamps
    // selectionSource beside it; the backend whitelists exactly this pair, and
    // anything unrecognized degrades to "lasso" rather than costing the send.
    const out = {
      indices: Array.from(sel),
      n: sel.length,
      source: POLYGON.selectionSource === "slab" ? "slab" : "lasso",
    };
    const section = this._sectionFilter();
    if (section != null) out.section_filter = section;
    if (VIEWER.meta && VIEWER.meta.atlas) {
      if (typeof ATLAS === "undefined") return null;
      const composition = ATLAS.composition();
      const fingerprint = ATLAS.compositionFingerprint();
      if (!composition || !fingerprint) return null;
      // Nested under `atlas`, matching backend/agent.py::_bind_atlas_selection
      // and the view_context.atlas shape — the same composition/version/
      // fingerprint triple in both places, so the backend can require the
      // two to agree.
      out.atlas = { composition, composition_version: ATLAS.version, fingerprint };
      // The outline, when the selection is one 2D shape: the server adds the
      // cells inside it that this level of detail does not draw.
      const geometry = typeof POLYGON.selectionGeometry === "function"
        ? POLYGON.selectionGeometry() : null;
      if (geometry) out.atlas.geometry = geometry;
    }
    return out;
  },

  // Same derivation as plugins.js's _sectionFilter, kept textually in step on
  // purpose: the viewer's per-section visibility IS the "isolated section"
  // state, and exactly one visible section out of several is what isolation
  // looks like. Deriving it in both places from the same source is what keeps
  // the Tools panel and this one from ever naming different sections.
  _sectionFilter() {
    if (typeof VIEWER === "undefined") return null;
    const vis = VIEWER.sectionVisibility;
    const nSec = ((VIEWER.meta && VIEWER.meta.section_levels) || []).length;
    if (!vis || nSec < 2) return null;
    let only = -1;
    for (let i = 0; i < vis.length; i++) {
      if (vis[i] !== 1) continue;
      if (only >= 0) return null;                    // more than one: not isolated
      only = i;
    }
    return only >= 0 ? only : null;
  },

  async send() {
    const input = $("#assistant-input");
    const text = (input.value || "").trim();
    if (!text || this.running) return;
    if (!this._ready()) { await this._refreshStatus(); return; }

    // The message is committed the moment it is sent: the box empties, Send
    // locks and the question is on screen before any request leaves. Starting
    // the agent can take seconds (the runtime's sign-in check, then its
    // process), and a panel that showed nothing for that long would invite a
    // second Enter.
    input.value = "";
    this._autosize(input);
    this.running = true;
    this._setBusy(true);
    const entry = this._openEntry(text, { pending: true });
    if (!this.sessionId || this._runtimeLive === false) this._showStarting(entry);

    // A message that never reached the agent goes back in the box (unless
    // something new was typed there meanwhile), and its question leaves the
    // notebook. Skipped when New or another notebook already took the panel.
    const unsend = (html) => {
      if (this._pendingEntry === entry) {
        entry.el.remove();
        this._pendingEntry = null;
        // Without this the flag stays set and Send is disabled forever — the
        // panel looks alive and refuses every message.
        this.running = false;
        this._setBusy(false);
      }
      if (!input.value) { input.value = text; this._autosize(input); }
      if (html) this._note(html, "error");
    };

    // The dataset on screen, so "this section" means what the user means. Sent
    // per message rather than pinned at session start, because they can switch
    // datasets mid-conversation.
    this._syncScope();
    const context = {};
    if (this.scope) context.dataset = this.scope;
    // The selection rides along per message for the same reason as the
    // dataset. Absence is load-bearing: the backend materializes a selection
    // when one arrives and DELETES the materialized one when none does — a
    // cleared lasso honoured later would be a silently-wrong answer — so "no
    // selection key" is the message "the user cleared it", never a shortcut.
    const selection = this._selection();
    if (selection) context.selection = selection;

    try {
      if (!(await this._ensureSession())) { unsend(""); return; }
      // Only when the user pressed "Attach view" for THIS message — one-shot,
      // consumed here regardless of outcome, so a failed capture/upload never
      // leaves the toggle silently armed for the next message too.
      let screenshot = null;
      if (this._attachScreenshot) {
        this._attachScreenshot = false;
        this._syncScreenshotToggle();
        screenshot = await this._captureAndUploadScreenshot();
      }
      // The full view_context rides along unconditionally — it carries no
      // large arrays (a panel list and an atlas composition, not cell data),
      // so unlike the screenshot it needs no explicit user action. See
      // frontend/js/viewContext.js and backend/view_context.py.
      if (typeof VIEW_CONTEXT !== "undefined") {
        const vc = VIEW_CONTEXT.build();
        if (vc) {
          if (screenshot) vc.screenshot = screenshot;
          context.view_context = vc;
        }
      }
      const post = () => fetch("/api/agent/send", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: this.sessionId, text, context }),
      });
      let r = await post();
      if (r.status === 410) {
        // The server gave the session up between polls (swept, or restarted).
        // The notebook is continued under its own id and the message is sent
        // once more, rather than lost.
        if (this.entries.length) this._replaySid = this._replaySid || this.sessionId;
        this.sessionId = null;
        this._stopPolling();
        this._showStarting(entry);
        if (await this._ensureSession()) r = await post();
      }
      if (!r.ok) {
        const data = await r.json().catch(() => ({}));
        if (r.status === 410) this.sessionId = null;
        unsend(asstEsc(data.error || "Send failed."));
        return;
      }
    } catch (e) {
      // A killed server, a closed laptop and a dropped VPN all arrive here.
      unsend("The server did not answer. Your message is back in the box.");
      return;
    }
    // Accepted: the session runs one turn at a time, so the next `user` event
    // in its record is this message, as the server recorded it.
    entry.accepted = true;
    this._startPolling();
  },

  // "Agent starting…" under a question whose agent has to start first: a new
  // session, a continued notebook, or the message after a Stop or a crash
  // closed the process. The server's `user` event replaces it (_adoptEntry).
  _showStarting(entry) {
    if (!entry || this._pendingEntry !== entry) return;
    if (!entry.starting) {
      const line = document.createElement("div");
      line.className = "asst-starting";
      line.setAttribute("role", "status");
      line.textContent = "Agent starting…";
      entry.stream.appendChild(line);
      entry.starting = line;
    }
    const word = $("#assistant-state");
    if (word) word.textContent = "Starting";
  },

  async interrupt() {
    if (!this.sessionId) return;
    const stop = $("#assistant-stop");
    // Optimistic, because the truth arrives on the next 450 ms poll and a Stop
    // button that stays live for half a second reads as ignored. Said with a
    // class and the accessible name rather than by writing textContent: the
    // button is a circle holding an icon element, and assigning text would
    // delete the icon and leave the word "Stopping…" overflowing a 32px disc.
    if (stop) {
      stop.disabled = true;
      stop.classList.add("is-stopping");
      stop.setAttribute("aria-label", "Stopping");
      stop.title = "Stopping…";
    }
    try {
      await fetch("/api/agent/interrupt", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: this.sessionId }),
      });
    } catch (e) { /* the poll reports the real state */ }
  },

  async setAllowCommands(allow) {
    this.allowCommands = !!allow;
    this._syncMode();
    this._syncViewerControl();
    if (!this.sessionId) return;
    await fetch("/api/agent/policy", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: this.sessionId, allow_commands: !!allow }),
    }).catch(() => {});
  },

  // Off/Ask/Allow for the viewer-control tool family. A separate setting and
  // a separate control from Mode (allowCommands): this one lets the assistant
  // change what the browser itself shows, which is a materially different
  // thing to hand over than "run this shell command". Never set by the model
  // — only this method (called from the SELECT's own onchange, and once more
  // from _createSession() below) ever changes it.
  //
  // `this.viewerControl` is CONFIRMED truth only — the last value the
  // backend actually acknowledged — never touched by this method until a
  // response says so. Setting it optimistically up front would mean that
  // picking Allow before any session existed shows "Allow" forever while
  // every session the server actually creates still starts at "off", and
  // that a failed request leaves the select claiming a state the backend never
  // agreed to, with no way to tell from the UI alone. `_viewerControlPending`
  // is what the select shows WHILE that is still being sorted out, so a click
  // always gets immediate feedback without ever being reported as a settled
  // fact before it is one — see _syncViewerControl's own note on the split.
  //
  // Ordering, across two kinds of "the world moved under this call":
  //   - `_viewerControlReqSeq` — ANOTHER setViewerControl() call (the user
  //     changed their mind again) started after this one. Its own
  //     resolution is authoritative; this call's answer, however it turns
  //     out, must never land on top of it, in either direction.
  //   - `this._sessionEpoch` — the SESSION this call was made against was
  //     closed or replaced (a new one created, a resume, a "New") while
  //     the request was in flight. Applying a stale session's answer to
  //     whatever session exists now would silently misreport that one's
  //     actual state.
  async setViewerControl(value) {
    value = (value === "ask" || value === "allow") ? value : "off";
    const rollbackTo = this.viewerControl;
    const token = ++this._viewerControlReqSeq;
    this._viewerControlPending = value;
    this._syncViewerControl();

    if (!this.sessionId) {
      // Nothing to confirm against yet. The choice is not lost: whenever a
      // session next comes into being, _createSession() reads
      // `_viewerControlPending` and pushes it for real, through this exact
      // same method — see that function's own note.
      return;
    }

    const sid = this.sessionId;
    const epoch = this._sessionEpoch;
    let ok = false, confirmed = null, errorText = "";
    try {
      const r = await fetch("/api/agent/policy", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: sid, viewer_control: value }),
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok && (data.viewer_control === "off" || data.viewer_control === "ask"
                   || data.viewer_control === "allow")) {
        ok = true; confirmed = data.viewer_control;
      } else {
        errorText = data.error ||
          `Could not change Autopilot (HTTP ${r.status}).`;
      }
    } catch (e) {
      errorText = "The server did not answer. Autopilot was not changed.";
    }

    if (token !== this._viewerControlReqSeq) return;   // superseded — see above
    if (epoch !== this._sessionEpoch) {
      // The session moved without a NEWER setViewerControl() call ever
      // running (the token check above already would have caught that) —
      // typically _createSession()'s own direct `this.viewerControl =
      // data.viewer_control` assignment for a brand new session, or the
      // session simply closing. Nobody else is coming to resolve OUR
      // pending marker, so leaving it set would strand the select showing
      // "pending" forever for a request that will never settle. Only clear
      // it if it is still exactly the value THIS call set — the token
      // check passing already establishes nothing else has touched it.
      if (this._viewerControlPending === value) {
        this._viewerControlPending = null;
        this._syncViewerControl();
      }
      return;
    }

    this._viewerControlPending = null;
    if (ok) {
      // What the SERVER says it set, never blindly what was asked for — the
      // same discipline _createSession() already applies to provider/model.
      this.viewerControl = confirmed;
    } else {
      this.viewerControl = rollbackTo;
      this._note(asstEsc(errorText), "error");
    }
    this._syncViewerControl();
  },

  async answerPermission(requestId, allow) {
    let live = true;
    try {
      const r = await fetch("/api/agent/permission", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: this.sessionId, request_id: requestId,
                               allow: !!allow }),
      });
      const data = await r.json().catch(() => ({}));
      // The backend answers {"ok": live} and it is false when the request had
      // already timed out. The card is settled from that answer, never before
      // the POST: an expired request shown as approved would be a lie about a
      // safety decision.
      live = r.ok && data.ok !== false;
    } catch (e) { live = false; }
    this._settlePermission(requestId, live ? (allow ? "ok" : "no") : "expired");
  },

  // ---- viewer control: applying one requested change ---------------------

  async _applyViewerAction(ev) {
    // The session that asked, read before any await: capture_view uploads to
    // it and paint_values reads from it, even if New is pressed meanwhile.
    const sessionId = this.sessionId;
    const record = document.createElement("div");
    record.className = "asst-tool asst-viewer-action-record";
    record.dataset.request = ev.request_id;
    const detail = this._describeViewerAction(ev.tool, ev.args);
    record.innerHTML =
      `<span class="pvs-tag is-effectful">VIEW</span>
       <span class="asst-tool-detail" title="${asstEsc(detail)}"
         >${asstEsc(ev.tool)} — ${asstEsc(detail)}</span>
       <span class="asst-verdict">applying…</span>`;
    const steps = this._stepList(ev.tool);
    if (steps) { steps.pending = true; steps.body.appendChild(record); }

    // A replayed DEAD session must NEVER re-apply an old camera move (or
    // any other mutation) against whatever dataset happens to be open now —
    // same reasoning as _raisePermission's identical guard. The record above
    // still shows what was asked; the paired viewer_action_result event
    // (already in the record, since this is a replay) fills in what happened
    // via _showViewerActionResult, exactly like a permission's resolution.
    if (this._replayArchived) return;

    if (typeof VIEWER_CONTROL === "undefined") {
      this._reportViewerAction(ev.request_id, false,
        "This build of PointillViz has no viewer-control executor loaded.");
      return;
    }
    // apply() is async: gene/multi-gene paint kinds fetch real expression
    // data before they can report whether the layer actually took effect —
    // see viewerControl.js's own note on why acknowledgement must wait for
    // that load rather than racing it.
    const result = await VIEWER_CONTROL.apply(ev.tool, ev.args, ev.dataset, { sessionId });
    // paint_values' key: the viewer has no legend for an assistant paint, so
    // the record of the action carries it.
    if (result.ok && result.legend) record.appendChild(this._viewKey(result.legend));
    this._reportViewerAction(ev.request_id, !!result.ok, result.error || "", result.detail);
  },

  // A paint_values layer's key: its label, then a colour bar with its domain
  // or a swatch per category, and the grey of cells without a value. Built
  // with textContent alone; the label and the category names are the model's.
  _VIEW_KEY_MAX_SWATCHES: 12,
  _viewKey(legend) {
    const key = document.createElement("div");
    key.className = "asst-view-key";
    const title = document.createElement("div");
    title.className = "asst-view-key-label";
    title.textContent = String(legend.label || "");
    key.appendChild(title);
    const row = document.createElement("div");
    row.className = "asst-figure-legend";
    const fmt = (v) => (typeof FIGURE_CHARTS !== "undefined" && FIGURE_CHARTS._fmt)
      ? FIGURE_CHARTS._fmt(v) : String(v);
    const swatch = (color, text) => {
      const item = document.createElement("span");
      item.className = "asst-figure-legend-item";
      const sw = document.createElement("i");
      sw.className = "asst-figure-legend-swatch";
      sw.style.background = color;
      const name = document.createElement("span");
      name.textContent = text;
      item.append(sw, name);
      return item;
    };
    if (legend.kind === "continuous") {
      const wrap = document.createElement("div");
      wrap.className = "asst-figure-colorbar-wrap";
      const bar = document.createElement("div");
      bar.className = "asst-figure-colorbar";
      if (typeof FIGURE_CHARTS !== "undefined") bar.style.background = FIGURE_CHARTS.cmapCss(legend.colormap);
      const range = document.createElement("div");
      range.className = "asst-figure-colorbar-range";
      const lo = document.createElement("span");
      lo.textContent = fmt(legend.domain[0]);
      const hi = document.createElement("span");
      hi.textContent = fmt(legend.domain[1]);
      range.append(lo, hi);
      wrap.append(bar, range);
      row.appendChild(wrap);
    } else {
      const cats = legend.categories || [];
      for (const c of cats.slice(0, this._VIEW_KEY_MAX_SWATCHES)) row.appendChild(swatch(c.color, c.name));
      if (cats.length > this._VIEW_KEY_MAX_SWATCHES) {
        const more = document.createElement("span");
        more.className = "asst-figure-legend-title";
        more.textContent = `+${cats.length - this._VIEW_KEY_MAX_SWATCHES} more`;
        row.appendChild(more);
      }
    }
    if (legend.n_painted < legend.n_cells) {
      row.appendChild(swatch("rgba(70, 74, 86, 0.6)",
        `no value (${(legend.n_cells - legend.n_painted).toLocaleString()} cells)`));
    }
    key.appendChild(row);
    return key;
  },

  //: A short, human line for the audit record — mirrors agent_policy.
  //: describe_call's own reasoning (show the argument that carries the
  //: content, not a JSON blob nobody reads).
  _describeViewerAction(tool, args) {
    args = args || {};
    if (tool === "set_viewer_camera") {
      if (args.fit) return `fit ${args.fit}`;
      const parts = [];
      if (args.target) parts.push(`target=[${args.target.join(", ")}]`);
      if (args.zoom !== undefined) parts.push(`zoom=${args.zoom}`);
      if (args.rotation_2d !== undefined) parts.push(`rotation_2d=${args.rotation_2d}`);
      if (args.rotation_orbit !== undefined) parts.push(`rotation_orbit=${args.rotation_orbit}`);
      if (args.rotation_x !== undefined) parts.push(`rotation_x=${args.rotation_x}`);
      return parts.join(", ") || "(no fields)";
    }
    if (tool === "set_viewer_tab") return `tab_id=${args.tab_id}`;
    if (tool === "set_viewer_paint") {
      const parts = [`kind=${args.kind}`];
      if (args.gene) parts.push(`gene=${args.gene}`);
      if (args.genes) parts.push(`genes=[${args.genes.join(", ")}]`);
      if (args.field) parts.push(`field=${args.field}`);
      if (args.colormap) parts.push(`colormap=${args.colormap}`);
      return parts.join(", ");
    }
    if (tool === "set_viewer_selection") {
      const parts = [`op=${args.op}`];
      if (args.cells) parts.push(`cells=[${args.cells.length}]`);
      if (args.polygon) parts.push(`polygon=[${args.polygon.length} pts]`);
      if (args.rect) parts.push(`rect=[${args.rect.join(", ")}]`);
      if (args.box3d) parts.push(`box3d=${JSON.stringify(args.box3d)}`);
      return parts.join(", ");
    }
    if (tool === "capture_view") return `size=${args.size}`;
    if (tool === "paint_values") {
      const parts = [`kind=${args.kind}`];
      if (args.label) parts.push(`label=${args.label}`);
      if (args.colormap) parts.push(`colormap=${args.colormap}`);
      if (Array.isArray(args.domain)) parts.push(`domain=[${args.domain.join(", ")}]`);
      if (Array.isArray(args.categories)) parts.push(`categories=${args.categories.length}`);
      if (args.n_cells !== undefined) parts.push(`cells=${args.n_cells}`);
      return parts.join(", ");
    }
    if (tool === "set_viewer_sections") {
      const parts = [`op=${args.op}`];
      if (Array.isArray(args.sections)) {
        const more = args.sections.length > 8 ? `, +${args.sections.length - 8} more` : "";
        parts.push(`sections=[${args.sections.slice(0, 8).join(", ")}${more}]`);
      }
      return parts.join(", ");
    }
    if (tool === "focus_on") {
      let what = "(nothing)";
      if (args.cell_type != null) what = `cell_type=${args.cell_type}`;
      else if (args.category) what = `${args.category.field}=${args.category.value}`;
      else if (args.section != null) what = `section=${args.section}`;
      else if (Array.isArray(args.bounds)) what = `bounds=[${args.bounds.join(", ")}]`;
      else if (args.selection) what = "selection";
      return args.padding != null ? `${what}, padding=${args.padding}` : what;
    }
    return JSON.stringify(args).slice(0, 200);
  },

  async _reportViewerAction(requestId, ok, error, detail) {
    this._showViewerActionResult(requestId, ok, error);
    // The view as it stands after the action, so tools later in the same turn
    // (and get_view_context) see it as it is now, not as it was when the
    // message was sent: an atlas's sections, the camera, the paint.
    let viewContext;
    if (ok && typeof VIEW_CONTEXT !== "undefined") {
      try { viewContext = VIEW_CONTEXT.build() || undefined; } catch (e) { viewContext = undefined; }
    }
    try {
      await fetch("/api/agent/viewer_action_result", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: this.sessionId, request_id: requestId,
                               ok: !!ok, error: error || "",
                               detail: (detail && typeof detail === "object") ? detail : undefined,
                               view_context: viewContext }),
      });
    } catch (e) { /* the backend's own 20s clock times the call out either way */ }
  },

  _showViewerActionResult(requestId, ok, error) {
    const record = $$("#assistant-notebook .asst-viewer-action-record")
      .find(el => el.dataset.request === requestId);
    if (!record) return;
    const verdict = record.querySelector(".asst-verdict");
    if (verdict) {
      verdict.textContent = ok ? "applied" : "failed";
      verdict.title = ok ? "" : (error || "");
      verdict.className = "asst-verdict " + (ok ? "ok" : "no");
    }
  },

  // ---- polling -----------------------------------------------------------

  _startPolling() {
    // The reset comes BEFORE the guard, not after it. `send()` calls this while
    // the previous turn's two idle sweeps may still be counting down: the timer
    // already exists, so an early return would skip the reset, and the next
    // tick would push _idleSweeps to 2 and tear the poll down — on a turn that
    // had just started, so none of its output would ever arrive. Resetting
    // unconditionally is also correct in the only other case: an
    // already-running poll being asked to keep going is exactly a reason to
    // stop counting down.
    this._idleSweeps = 0;
    if (this._timer) return;
    this._timer = setInterval(() => this._poll(), 450);
    this._poll();
  },

  _stopPolling() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  },

  async _poll() {
    if (!this.sessionId) return this._stopPolling();
    // An in-flight guard, because a poll slower than the 450 ms interval would
    // otherwise be issued again with the SAME cursor: every event in the
    // overlap would be applied twice, producing duplicate entries and — worse
    // — duplicate DOM ids for the same published panel.
    if (this._polling) return;
    this._polling = true;
    // The session this poll is FOR, captured before the await. Everything after
    // the fetch resolves — the cursor, allowCommands, every _apply, running,
    // _setBusy — must not run against whatever session is current by then.
    // New pressed mid-turn nulls sessionId, clears the notebook and starts a
    // fresh session; without the capture the in-flight poll would land the
    // DEAD session's events in the new empty notebook and overwrite the new
    // cursor with the old one's.
    const sid = this.sessionId;
    let data;
    try {
      const r = await fetch(
        `/api/agent/events?session=${encodeURIComponent(sid)}&cursor=${this.cursor}`);
      if (r.status === 410) {
        // The server lost the session (restart, or it was swept). Say so once
        // and stop, rather than polling a dead id forever. Unless the user has
        // already moved on — then this 410 is about a session nobody is
        // looking at any more, and the note would be about the wrong one.
        if (this.sessionId !== sid) return;
        this.sessionId = null;
        this._stopPolling();
        this.running = false;
        this._pending = null;
        this._pendingRest = [];
        this._renderPending();
        this._setBusy(false);
        this._note("This assistant session ended. Press New to start another.", "error");
        return;
      }
      data = await r.json();
    } catch (e) {
      // ONE dropped poll costs a round trip and nothing else — the cursor is
      // unmoved, so the next one collects the gap. A RUN of them is a different
      // event: the server was restarted or the machine went to sleep, and the
      // panel then sits with Send disabled and a spinner turning, forever,
      // saying nothing. Silence is the correct response to the first few and
      // the wrong response to the twentieth.
      if (++this._pollFails === 12) {          // ~5s at the 450 ms interval
        this._note("Lost contact with the server. Still trying — the panel will " +
                   "catch up on its own if it comes back.", "error");
      }
      return;
    } finally {
      this._polling = false;
    }
    // The session changed while this request was in flight. Its payload
    // belongs to a notebook that is no longer on screen; drop it whole.
    if (this.sessionId !== sid) return;
    // Which runtime is answering, straight from the server, and BEFORE the
    // archived branch below returns: a replayed record names its runtime too,
    // and the plate should keep saying which one produced what is on screen
    // after the session itself is over.
    // Guarded the same way `provider` is, one line down, and for the same
    // reason: an answer that carries no provenance is "not told", never "told
    // it was the default". A poll that lands on an empty tail must not rewrite
    // what the notebook on screen says it was answered by.
    if (data.settings && Object.keys(data.settings).length) {
      this.sessionSettings = data.settings;
    }
    if (data.provider && data.provider !== this.sessionProvider) {
      this.sessionProvider = data.provider;
      this._renderGate();          // the account moves with the runtime
    } else {
      this._syncProvider();        // the lock still tracks `running`
    }
    // The server no longer holds this session live — it was swept, or the
    // server restarted — and answered from the on-disk record instead. For a
    // notebook that was mid-conversation that is the same news as a 410, with
    // one improvement the record makes possible: the response
    // carries the TAIL of the record from our cursor — events flushed to
    // disk that never reached this tab — so the notebook is completed from
    // the record before the session is declared over. Applied as an archived
    // replay (drawer records, never a live approval bar), then stop rather
    // than quietly adopting running:false / allow_commands:false as if the
    // session were alive.
    if (data.archived) {
      this._replaySid = this._replaySid || sid;
      this._replayArchived = true;
      try {
        for (const ev of (data.events || [])) this._apply(ev);
      } finally {
        this._replayArchived = false;
      }
      this.cursor = data.cursor;
      $$("#assistant-notebook .asst-perm-record .asst-verdict").forEach(v => {
        if (v.classList.length === 1) {
          v.className = "asst-verdict expired";
          v.textContent = "expired";
        }
      });
      const open = this._entry();
      if (open && !open.closed) {
        this._closeEntry(open.errored ? { error: true } : { interrupted: true });
      }
      this.sessionId = null;
      this._stopPolling();
      this.running = false;
      this._pending = null;
      this._pendingRest = [];
      this._renderPending();
      this._setBusy(false);
      this._note("This assistant session ended. Your next question continues " +
                 "this notebook.", "note");
      return;
    }
    if (this._pollFails) {
      if (this._pollFails >= 12) this._note("Reconnected.", "note");
      this._pollFails = 0;
    }
    this.cursor = data.cursor;
    this.allowCommands = data.allow_commands !== false;
    this._runtimeLive = data.runtime_live;
    this._syncMode();
    this._syncViewerControl();
    for (const ev of (data.events || [])) this._apply(ev);
    this.running = !!data.running;
    this._setBusy(this.running);

    // CLOSE AN ENTRY THE BACKEND NEVER FINISHED. `done` is emitted from a
    // ResultMessage, and two paths never produce one: a transport-level failure
    // inside `_drain` (which emits `error` and drops the client), and an
    // interrupt. In both, `running` goes false and, without this, the entry
    // would stay open — glyph on "pending", drawer still reading "Method ·
    // running", no receipt — until the NEXT question force-closed it. A crashed
    // turn would look like a live one indefinitely, which is the single worst
    // thing an idle panel can claim. Doing it here rather than in each backend
    // path covers every way a turn can end without saying so.
    if (!this.running) {
      const open = this._entry();
      if (open && !open.closed) {
        this._closeEntry(open.errored ? { error: true } : { interrupted: true });
      }
    }

    // One extra sweep after the turn ends, so the last events cannot be
    // stranded by the interval firing before they were appended. A pending
    // permission keeps the poll alive regardless: it is the one state where
    // nothing is "running" and everything is waiting.
    if (!this.running && !this._pending) {
      if (++this._idleSweeps >= 2) this._stopPolling();
    } else {
      this._idleSweeps = 0;
    }
  },

  // ---- rendering: events into entries ------------------------------------

  _apply(ev) {
    switch (ev.t) {
      case "user": {
        // The question this tab put on screen at Enter, now recorded: it
        // becomes the entry instead of a copy of it appearing below. Once the
        // server has accepted the send, the next question in the record is
        // this one whatever its text; before that, only the same text is.
        const waiting = this._pendingEntry;
        if (waiting && waiting.el.isConnected && (waiting.accepted || waiting.prompt === ev.text)) {
          this._adoptEntry(waiting, ev.text);
        } else {
          this._openEntry(ev.text);
        }
        break;
      }
      case "text":
        this._streamEl().appendChild(this._prose(ev.text));
        break;
      case "thinking":
        this._appendThinking(ev.text);
        break;
      case "tool":
        this._methodEl(ev.name).appendChild(this._toolRow(ev));
        break;
      case "permission":
        this._raisePermission(ev);
        break;
      case "permission_resolved":
        // The bar already shows the verdict when the user clicked it here;
        // this event exists so a SECOND browser tab (or a timeout) also
        // settles it instead of leaving live buttons on a dead request.
        this._settlePermission(ev.request_id, ev.behavior === "allow" ? "ok" : "no");
        break;
      case "viewer_action":
        // No approval bar here — by the time this event exists, Off/Ask/Allow
        // already ran on the backend (see Session.apply_viewer_action); this
        // notebook's only job is to actually DO it and say whether it worked.
        this._applyViewerAction(ev);
        break;
      case "viewer_action_result":
        // Recorded for the SAME reason permission_resolved is: a second
        // browser tab replaying this session's record sees the outcome even
        // though it never ran the mutation itself.
        this._showViewerActionResult(ev.request_id, ev.ok, ev.error);
        break;
      case "panel":
        this._streamEl().appendChild(this._panelSection(ev.panel));
        break;
      case "error": {
        this._streamEl().appendChild(this._errorBox(ev.text));
        // Remembered on the ENTRY, because a turn that dies inside _drain never
        // emits `done` and the close is therefore synthesised in _poll, which
        // has no other way to tell a crash from a Stop. The glyph and the
        // receipt say different things about those two and a reader is entitled
        // to the difference.
        const failed = this._entry();
        if (failed && !failed.closed) failed.errored = true;
        this._learnSignIn(false);
        break;
      }
      case "done": {
        this._closeEntry(ev);
        const ended = this._entry();
        if (ended && !ev.interrupted) this._learnSignIn(!ev.error && !ended.errored);
        break;
      }
      case "status":
        this._applyStatus(ev);
        break;
    }
    this._stickToBottom();
  },

  _applyStatus(ev) {
    const word = $("#assistant-state");
    if (ev.state === "policy" && ev.text) { this._note(asstEsc(ev.text), "note"); return; }
    if (!word) return;
    if (ev.state === "running") word.textContent = "Running";
    else if (ev.state === "ready") word.textContent = "Ready";
    else if (ev.state === "idle") word.textContent = ev.text === "Stopped." ? "Stopped" : "Idle";
  },

  // ---- entries -----------------------------------------------------------

  // `pending`: the question send() puts on screen at Enter, before the server
  // has recorded it. It is kept out of `entries` (nothing counts, exports or
  // continues it yet) until its `user` event arrives and _adoptEntry takes it.
  _openEntry(promptText, { pending = false } = {}) {
    const host = $("#assistant-notebook");
    if (!host) return null;
    // An entry left open by a `done` that never arrived — an interrupt, a
    // transport hang — would otherwise absorb the next turn's output. Close it
    // honestly instead of silently merging two questions into one record.
    const stale = this._entry();
    if (stale && !stale.closed) this._closeEntry({ interrupted: true });

    const n = this.entries.length + 1;
    const li = document.createElement("li");
    li.className = "asst-entry is-new pv-fade-ok" + (pending ? " is-pending" : "");
    li.dataset.entry = String(n);
    // No method drawer here: the steps sit in the stream, each folded list
    // under the line of prose that announced it (_stepList).
    li.innerHTML = `
      <div class="asst-gutter" aria-hidden="true">
        <div class="asst-gutter-mark">
          <span class="asst-n">${n}</span>
          <span class="material-symbols-outlined asst-glyph">pending</span>
        </div>
      </div>
      <div class="asst-entry-main">
        <div class="asst-prompt"></div>
        <div class="asst-stream"></div>
      </div>`;
    li.querySelector(".asst-prompt").textContent = promptText || "";
    // Anything opened while a sent question waits for its record belongs
    // before that question, as it will in the record.
    const waiting = this._pendingEntry;
    if (!pending && waiting && waiting.el.parentNode === host) host.insertBefore(li, waiting.el);
    else host.appendChild(li);

    const entry = {
      n, el: li, closed: false,
      prompt: promptText || "",
      // Captured NOW, not read from this.sessionId when the <img> is built:
      // pressing New nulls the live id, and every figure already on screen
      // would then point at a session that no longer exists. During a replay
      // of a dead session the live id is null on purpose, and _replaySid is
      // the session whose run directory holds the figures.
      sessionId: this.sessionId || this._replaySid,
      stream: li.querySelector(".asst-stream"),
      glyph: li.querySelector(".asst-glyph"),
      steps: null,          // the step list new steps join; see _stepList
      stepBlocks: [],       // every step list of this entry, in order
      starting: null,       // the "Agent starting…" line; see _showStarting
      errored: false,
    };
    if (pending) {
      this._pendingEntry = entry;
      this._stickToBottom();
      return entry;
    }
    this.entries.push(entry);
    this._syncCount();
    return entry;
  },

  // The pending question becomes the entry its `user` event opens. Its number
  // and session are settled now (the session may not have existed at Enter),
  // and its text is the record's, which is what a replay will show.
  _adoptEntry(entry, text) {
    this._pendingEntry = null;
    const stale = this._entry();
    if (stale && !stale.closed) this._closeEntry({ interrupted: true });
    entry.n = this.entries.length + 1;
    entry.el.dataset.entry = String(entry.n);
    entry.el.querySelector(".asst-n").textContent = String(entry.n);
    entry.el.classList.remove("is-pending");
    if (typeof text === "string" && text !== entry.prompt) {
      entry.prompt = text;
      entry.el.querySelector(".asst-prompt").textContent = text;
    }
    entry.sessionId = this.sessionId || this._replaySid;
    if (entry.starting) { entry.starting.remove(); entry.starting = null; }
    this.entries.push(entry);
    this._syncCount();
  },

  _closeEntry(ev) {
    const entry = this._entry();
    if (!entry || entry.closed) return;
    entry.closed = true;
    // NOTHING about cost, elapsed time, step count or token usage is rendered
    // anywhere in this panel. ev.turns, ev.seconds, ev.cost_usd and ev.usage
    // all still arrive on `done` and are still written to the session record on
    // disk — they are simply not shown. A running price, a step tally and a
    // stopwatch are three ways of telling someone to hurry up while they are
    // reading an answer, and none of them changes what the answer says.
    // _usageBits / _usageDetail are kept for the same reason the fields are:
    // the data is there if this is ever wanted behind a preference.
    const bits = [];
    if (ev.interrupted) bits.push("interrupted");

    const receipt = document.createElement("div");
    receipt.className = "asst-receipt" + (ev.error ? " is-error" : "");
    receipt.innerHTML =
      `<span>${asstEsc(bits.join(" · "))}</span>
       <span class="asst-entry-actions">
         <button type="button" class="btn-mini" data-copy-entry="${entry.n}"
                 title="Copy this entry as Markdown">Copy</button>
         <button type="button" class="btn-mini" data-rerun-entry="${entry.n}"
                 title="Put this question back in the composer">Re-run</button>
       </span>`;
    entry.el.querySelector(".asst-entry-main").appendChild(receipt);

    // Every step list is folded from the moment it appears and stays as the
    // reader left it — the working is available, not imposed. The exception
    // is a list holding an approval or a viewer change: that record is why
    // the turn paused, so it is opened rather than left to be looked for.
    for (const b of entry.stepBlocks) if (b.pending) b.el.setAttribute("open", "");
    entry.el.classList.add("is-closed");

    entry.glyph.textContent = ev.interrupted ? "block" : (ev.error ? "error" : "check");
    entry.glyph.className = "material-symbols-outlined asst-glyph " +
      (ev.error ? "is-error" : ev.interrupted ? "" : "is-ok");
    this._syncCount();
  },

  _entry() { return this.entries.length ? this.entries[this.entries.length - 1] : null; },

  // A stream/method host that always exists. The backend can emit outside a
  // turn (the `ready` status, a policy change, an error raised before the
  // first question), and dropping those events silently is how a message the
  // user needed disappears with no trace. The detached fallback is the last
  // resort: an event arriving before the panel is built must not throw out of
  // the poll loop and stop every event after it.
  _liveEntry() {
    const e = this._entry();
    if (e && !e.closed) return e;
    return this._openEntry("") || this._entry();
  },
  _streamEl() {
    const e = this._liveEntry();
    return e ? e.stream : document.createElement("div");
  },

  // The folded list a step joins: tool calls, thinking, approval and viewer
  // records. A step goes into the list directly under the entry's latest line
  // of prose; once prose, a result or an error follows that list, the next
  // step starts a new one. So each line the model writes before its steps is
  // read with exactly the steps it led to, in the order they happened. The
  // summary names the steps — what they were, never how many.
  _stepList(name) {
    const e = this._liveEntry();
    if (!e) return null;
    let b = e.steps;
    if (!b || e.stream.lastElementChild !== b.el) {
      const d = document.createElement("details");
      d.className = "asst-method asst-steps";
      d.innerHTML = `<summary><span class="asst-steps-label">Method</span>` +
                    `<span class="asst-steps-names"></span></summary>` +
                    `<div class="asst-method-body"></div>`;
      e.stream.appendChild(d);
      b = { el: d, body: d.querySelector(".asst-method-body"),
            names: d.querySelector(".asst-steps-names"), seen: [],
            think: null, thinkBody: null, thinkCount: 0, pending: false };
      e.steps = b;
      e.stepBlocks.push(b);
    }
    if (name && !b.seen.includes(name)) {
      b.seen.push(name);
      b.names.textContent = b.seen.join(", ");
    }
    return b;
  },
  _methodEl(name) {
    const b = this._stepList(name);
    return b ? b.body : document.createElement("div");
  },

  // ---- rendering: rows ---------------------------------------------------

  // Whether a call could change something on this machine, or reach off it,
  // is decided by the SERVER, from the same policy that decides whether to
  // ask about it — the `effectful` field on the tool event. One source, asked
  // once: a second list kept here could disagree with the policy about a tool
  // (calling it effectful while the policy waves it through), and such a
  // disagreement is an exfiltration path.
  //
  // The set below is for REPLAY ONLY: it classifies the tool events of a
  // record that carry no `effectful` field. Nothing else may use it.
  _LEGACY_EFFECTFUL: new Set(["Bash", "Write", "Edit", "NotebookEdit",
                              "WebFetch", "WebSearch"]),
  // This app's own MCP tools, which can do nothing a browser request could not
  // already do. `_short()` has already stripped the mcp__pointillviz__ prefix
  // by the time the name reaches here.
  _OWN: new Set(["list_datasets", "describe_dataset", "describe_sections",
                 "list_plugins", "run_plugin", "publish_panel",
                 "list_analyses", "read_analysis"]),

  _toolRow(ev) {
    // A button, not a div: the argument is truncated to one line, and a
    // truncated `rm -rf …` is exactly the thing a user has to be able to
    // finish reading — a title tooltip is mouse-only and unreachable.
    const row = document.createElement("button");
    row.type = "button";
    row.className = "asst-tool";
    row.setAttribute("aria-expanded", "false");
    const effectful = ev.effectful !== undefined
      ? !!ev.effectful                       // the server said so
      : this._LEGACY_EFFECTFUL.has(ev.name); // a record without the field
    const kind = effectful ? " is-effectful"
               : this._OWN.has(ev.name) ? " is-own" : "";
    row.innerHTML =
      `<span class="asst-tool-name${kind}">${asstEsc(ev.name)}</span>` +
      `<span class="asst-tool-detail">${asstEsc(ev.detail || "")}</span><span></span>`;
    row.onclick = () => {
      const open = row.classList.toggle("is-open");
      row.setAttribute("aria-expanded", String(open));
    };
    return row;
  },

  // One thinking drawer per step list, gathering every thinking block of that
  // stretch of work rather than stacking one accordion per block.
  _appendThinking(text) {
    const b = this._stepList("thinking");
    if (!b) return;
    if (!b.think) {
      const d = document.createElement("details");
      d.className = "asst-think";
      d.innerHTML = `<summary></summary><div class="asst-think-body"></div>`;
      b.body.appendChild(d);
      b.think = d;
      b.thinkBody = d.querySelector(".asst-think-body");
    }
    b.thinkCount++;
    b.think.querySelector("summary").textContent =
      `Thinking · ${b.thinkCount} block${b.thinkCount === 1 ? "" : "s"}`;
    b.thinkBody.textContent +=
      (b.thinkBody.textContent ? "\n\n" : "") + String(text || "");
  },

  _prose(text) {
    const div = document.createElement("div");
    div.className = "asst-prose";
    div.innerHTML = asstMd(text);
    return div;
  },

  _errorBox(text) {
    const div = document.createElement("div");
    div.className = "asst-error";
    div.setAttribute("role", "alert");
    div.textContent = String(text == null ? "" : text);
    return div;
  },

  // A note that belongs to no turn: a policy change, a lost session.
  _note(html, kind) {
    const host = $("#assistant-notebook");
    if (!host) return;
    const div = document.createElement("div");
    div.className = kind === "error" ? "asst-error" : "de-state";
    div.setAttribute("role", kind === "error" ? "alert" : "status");
    div.innerHTML = html;
    // Above a question still waiting for its record: the notes a starting
    // agent sends (its version, "Continued…") are recorded before the
    // question, and a replay shows them there too.
    const waiting = this._pendingEntry;
    if (waiting && waiting.el.parentNode === host) host.insertBefore(div, waiting.el);
    else host.appendChild(div);
    this._stickToBottom();
  },

  // ---- rendering: published panels ---------------------------------------

  _panelSection(panel) {
    const entry = this._entry();
    if (entry) entry.el.classList.add("has-readout");
    const rid = "R" + String(++this.readouts).padStart(2, "0");
    const sessionId = (entry && entry.sessionId) || this.sessionId;
    const domId = "asst-out-" + panel.id;
    this.results.push({ rid, domId, panel, sessionId,
                        title: panel.title, kind: panel.kind });

    const section = document.createElement("section");
    section.className = "pvt-out asst-readout asst-out-" + panel.kind;
    section.id = domId;
    const head = document.createElement("div");
    head.className = "asst-out-head";
    head.innerHTML =
      `<span class="asst-rid">${rid}</span>
       <h5 class="pvt-out-title">${asstEsc(panel.title)}</h5>
       <span class="pvs-tag">${asstEsc(ASSISTANT_KIND[panel.kind] || panel.kind)}</span>
       <button type="button" class="btn-mini asst-icon-btn" data-focus="${asstEsc(panel.id)}"
               title="Fill the panel with this result" aria-label="Enlarge this result"
         ><span class="material-symbols-outlined" aria-hidden="true">open_in_full</span></button>`;
    section.appendChild(head);
    section.appendChild(this._panelBodyFor(panel, sessionId));

    // Provenance on the RESULT, not on the session. Which dataset it was
    // computed from, how big the file is and which run directory holds it —
    // the three things needed to find it again or to say where a figure in a
    // paper came from. `panel.dataset` is stamped by the backend at publish
    // time (declared by the model, or the send-time context); the session's
    // scope is only a fallback for a panel that carries no such stamp —
    // scope tracks whatever was on screen at the last open/send, which is
    // neither necessarily current nor what the result was computed from.
    const prov = [panel.dataset || this.scope || null,
                  // The population size, when the backend stamped one: a
                  // statistic computed over 812 lassoed cells must not read as
                  // one computed over the dataset. Number.isFinite with no
                  // coercion, so an absent field, a null and a numeric string
                  // all print nothing rather than "0 cells" or a guess.
                  Number.isFinite(panel.n_cells)
                    ? `${Number(panel.n_cells).toLocaleString()} cells` : null,
                  panel.bytes ? `${Math.round(panel.bytes / 1024)} kB` : null,
                  sessionId ? `run ${sessionId}` : null].filter(Boolean);
    if (prov.length) {
      const p = document.createElement("p");
      p.className = "asst-provenance";
      p.textContent = prov.join(" · ");
      section.appendChild(p);
    }

    // The code that produced the number, under the provenance line — the same
    // disclosure gesture as the method drawer, because it answers the same
    // kind of question, and reusing .asst-method buys its styling for free.
    // Everything goes in via textContent: the content is model-authored code
    // and the filename is a path, and either through innerHTML would be an
    // injection surface bought for nothing. Lives HERE rather than in
    // _panelBodyFor, so the focus layer (which renders through _panelBodyFor
    // alone) deliberately shows the result without its code: focus is for
    // reading a figure large, and the inline section keeps the record.
    if (panel.derivation && panel.derivation.content) {
      const d = panel.derivation;
      const drawer = document.createElement("details");
      drawer.className = "asst-method asst-derivation";
      const sum = document.createElement("summary");
      // One trailing newline is a file convention, not a line.
      const lines = String(d.content).replace(/\n$/, "").split("\n").length;
      sum.textContent =
        `Derivation · ${d.file || "script"} · ${lines} line${lines === 1 ? "" : "s"}` +
        (d.truncated ? " · truncated" : "");
      const pre = document.createElement("pre");
      pre.className = "asst-code";
      pre.textContent = d.content;
      drawer.append(sum, pre);
      section.appendChild(drawer);
    }

    // A result that lands while the user is reading the trace must never be
    // silently invisible — that is the one failure a filtered view can
    // introduce that a second window cannot.
    if (this.channel === "trace") {
      const btn = $('.asst-channel-btn[data-channel="readouts"]');
      if (btn) btn.classList.add("has-unread");
    }
    // A publish is the one thing that changes what the index holds.
    this._syncIndexBtn();
    return section;
  },

  // The payload of one published panel, without its head — so the focus layer
  // renders from the same code as the inline section rather than from a second
  // copy that can drift.
  _panelBodyFor(panel, sessionId) {
    const box = document.createElement("div");
    if (panel.kind === "figure") box.appendChild(this._figure(panel, sessionId));
    else if (panel.kind === "interactive_figure") box.appendChild(this._interactiveFigure(panel, sessionId));
    else if (panel.kind === "markdown") box.appendChild(this._prose(panel.text || ""));
    else if (panel.kind === "table") box.appendChild(this._table(panel));
    else if (panel.kind === "metrics") box.appendChild(this._metrics(panel.metrics || []));
    if (panel.caption) {
      const p = document.createElement("p");
      p.className = "asst-caption";
      p.textContent = panel.caption;
      box.appendChild(p);
    }
    return box;
  },

  // ---- the result index ---------------------------------------------------
  // The channel filter answers "show me only results". This answers "the one
  // from twenty minutes ago".

  toggleIndex(force) {
    const list = $("#assistant-index");
    const btn = $("#assistant-meter");
    if (!list) return;
    const open = force != null ? force : list.hidden;
    list.hidden = !open;
    if (btn) btn.setAttribute("aria-expanded", String(open));
    if (!open) return;
    list.innerHTML = this.results.length ? this.results.map(r => `
      <li class="asst-index-row">
        <button type="button" data-jump="${asstEsc(r.domId)}">
          <span class="asst-index-rid">${asstEsc(r.rid)}</span>
          <span class="asst-index-title">${asstEsc(r.title)}</span>
          <span>${asstEsc(ASSISTANT_KIND[r.kind] || r.kind)}</span>
        </button>
      </li>`).reverse().join("")
      : `<li class="asst-index-row"><button type="button" disabled
           ><span class="asst-index-title">Nothing published yet</span></button></li>`;
  },

  jumpTo(domId) {
    this.toggleIndex(false);
    if (this._panel && this._panel.classList.contains("is-focused")) this.closeFocus();
    const el = $("#" + domId);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.add("flash", "pv-fade-ok");
    setTimeout(() => el.classList.remove("flash"), 900);
  },

  // ---- the focus layer ----------------------------------------------------

  openFocus(panelId) {
    const rec = this.results.find(r => r.panel.id === panelId);
    const host = $("#assistant-focus");
    if (!rec || !host || !this._panel) return;
    const body = $("#assistant-panel > .pv-panel-body");
    // display:none resets scrollTop, so it is saved here and restored on exit.
    // That is the whole cost of replacing the body instead of overlaying it,
    // and it buys back the single-scroller invariant.
    this._focusScroll = body ? body.scrollTop : 0;
    this._focusReturn = panelId;
    host.innerHTML = "";
    const head = document.createElement("div");
    head.className = "asst-focus-head";
    head.innerHTML =
      `<button type="button" class="btn-mini asst-icon-btn" data-unfocus="1"
               aria-label="Back to the session"
        ><span class="material-symbols-outlined" aria-hidden="true">arrow_back</span></button>
       <h5>${asstEsc(rec.title)}</h5>
       <span class="pvs-tag">${asstEsc(ASSISTANT_KIND[rec.kind] || rec.kind)}</span>`;
    host.appendChild(head);
    host.appendChild(this._panelBodyFor(rec.panel, rec.sessionId));
    this._panel.classList.add("is-focused");
    const back = host.querySelector("[data-unfocus]");
    if (back) back.focus();
  },

  closeFocus() {
    if (!this._panel) return;
    this._panel.classList.remove("is-focused");
    const body = $("#assistant-panel > .pv-panel-body");
    if (body && this._focusScroll != null) body.scrollTop = this._focusScroll;
    const back = this._focusReturn && $("#asst-out-" + this._focusReturn);
    const btn = back && back.querySelector("[data-focus]");
    if (btn) btn.focus();
    this._focusReturn = null;
  },

  setChannel(channel) {
    this.channel = channel === "readouts" ? "readouts" : "trace";
    if (this._panel) this._panel.dataset.channel = this.channel;
    $$(".asst-channel-btn").forEach(b => {
      const on = b.dataset.channel === this.channel;
      b.setAttribute("aria-selected", String(on));
      if (on) b.classList.remove("has-unread");
    });
    // The readouts view is the report; landing at the top of it is right,
    // where landing at the top of the trace would throw away your place.
    if (this.channel === "readouts") {
      const body = $("#assistant-panel > .pv-panel-body");
      if (body) body.scrollTop = 0;
    }
  },

  _figure(panel, sessionId) {
    const sid = sessionId || this.sessionId;
    const url = `/api/agent/artifact/${encodeURIComponent(sid)}/` +
                encodeURIComponent(panel.file);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "asst-figure-btn";
    btn.title = "Open the full-resolution image in a new tab";
    const img = document.createElement("img");
    img.className = "asst-figure";
    img.src = url;
    img.alt = panel.title;
    img.loading = "lazy";
    // A dead artifact URL paints nothing on a dark plate, which is
    // indistinguishable from a figure the model never produced. Say what
    // happened instead.
    img.onerror = () => {
      const gone = document.createElement("div");
      gone.className = "de-state de-error";
      gone.textContent = "This figure is no longer available — its session ended.";
      btn.replaceWith(gone);
    };
    btn.appendChild(img);
    btn.onclick = () => window.open(url, "_blank", "noopener");
    return btn;
  },

  // A pannable/zoomable point plot, not a static image — the container is
  // returned synchronously (empty) and INTERACTIVE_FIGURE.mount() fills it
  // once the spec is fetched and validated; see frontend/js/interactiveFigure.js
  // for the renderer and its own security/cleanup discipline. `panel.file`
  // is the reference agent_tools._normalise put on the panel — never the
  // point/color arrays themselves.
  _interactiveFigure(panel, sessionId) {
    const sid = sessionId || this.sessionId;
    const container = document.createElement("div");
    container.className = "asst-figure-interactive-mount";
    if (typeof INTERACTIVE_FIGURE === "undefined" || !panel.file) {
      container.textContent = "This interactive figure cannot be shown in this build.";
      return container;
    }
    // Not awaited: _panelBodyFor must return synchronously so the entry
    // renders immediately, the same way _figure()'s <img> paints once its
    // own fetch resolves rather than blocking the section on it.
    INTERACTIVE_FIGURE.mount(container, sid, panel.file);
    return container;
  },

  _table(panel) {
    const wrap = document.createElement("div");
    const cols = panel.columns || [];
    const rows = panel.rows || [];
    // A column is numeric if every present value in it is; that decides both
    // the alignment and the sort, and it matches how the Tools panel already
    // presents a plugin's table.
    const numeric = cols.map((_c, i) =>
      rows.length > 0 && rows.every(r => r[i] == null || typeof r[i] === "number"));
    wrap.className = "pvt-table-wrap";
    const head = cols.map((c, i) =>
      `<th${numeric[i] ? ' class="pvt-num"' : ""} aria-sort="none"
        ><button type="button" class="pvt-sort" data-col="${i}">${asstEsc(c)}</button></th>`).join("");
    const body = rows.map(
      r => `<tr>${r.map((v, i) =>
        `<td${numeric[i] ? ' class="pvt-num"' : ""}>${asstEsc(asstCell(v))}</td>`)
        .join("")}</tr>`).join("");
    wrap.innerHTML = `<table class="pvt-table"><thead><tr>${head}</tr></thead>` +
                     `<tbody>${body}</tbody></table>`;
    this._wireSort(wrap, rows, numeric);
    const outer = document.createElement("div");
    outer.className = "pvt-out";
    outer.appendChild(wrap);
    if (panel.truncated) {
      const note = document.createElement("p");
      note.className = "pvt-table-note";
      note.textContent = `First ${rows.length} rows.`;
      outer.appendChild(note);
    }
    return outer;
  },

  _wireSort(wrap, rows, numeric) {
    const table = wrap.querySelector("table");
    const tbody = table.querySelector("tbody");
    // Captured ONCE, in the source order of `rows`. Reading tbody.children at
    // click time looks equivalent and is not: after the first sort the DOM is
    // no longer in source order, so `trs[k]` stops meaning "the row for
    // rows[k]" and the second click shuffles the table into nonsense.
    const trs = Array.from(tbody.children);
    let sortCol = -1, asc = true;
    wrap.querySelectorAll(".pvt-sort").forEach(btn => {
      btn.onclick = () => {
        const i = Number(btn.dataset.col);
        asc = (i === sortCol) ? !asc : true;
        sortCol = i;
        const order = rows.map((_r, k) => k).sort((a, b) => {
          const x = rows[a][i], y = rows[b][i];
          // Nulls last, whichever way the column is pointing: an absent value
          // is not the smallest value, it is a missing one.
          if (x == null && y == null) return a - b;
          if (x == null) return 1;
          if (y == null) return -1;
          const d = numeric[i] ? x - y : String(x).localeCompare(String(y));
          return asc ? d : -d;
        });
        for (const k of order) tbody.appendChild(trs[k]);
        table.querySelectorAll("th").forEach((th, k) =>
          th.setAttribute("aria-sort", k === i ? (asc ? "ascending" : "descending") : "none"));
      };
    });
  },

  _metrics(metrics) {
    const wrap = document.createElement("div");
    wrap.className = "asst-metrics";
    wrap.innerHTML = metrics.map(m => `
      <div class="asst-metric">
        <div class="asst-metric-value">${asstEsc(asstCell(m.value))}${
          m.unit ? `<span>${asstEsc(m.unit)}</span>` : ""}</div>
        <div class="asst-metric-label">${asstEsc(m.label)}</div>
      </div>`).join("");
    return wrap;
  },

  // ---- permissions -------------------------------------------------------

  _raisePermission(ev) {
    // Two surfaces for one request. The bar is pinned above the composer and
    // is what the user acts on; the step list keeps a permanent record so the
    // notebook stays auditable six months later.
    const record = document.createElement("div");
    record.className = "asst-tool asst-perm-record";
    record.dataset.request = ev.request_id;
    record.innerHTML =
      `<span class="pvs-tag is-effectful">PERM</span>
       <span class="asst-tool-detail" title="${asstEsc(ev.detail)}"
         >${asstEsc(ev.tool)} — ${asstEsc(ev.detail)}</span>
       <span class="asst-verdict">pending</span>`;
    const steps = this._stepList(ev.tool);
    if (steps) { steps.pending = true; steps.body.appendChild(record); }

    // A replayed DEAD session keeps the drawer record — the audit trail —
    // but must never raise the live approval bar: the request it describes
    // cannot be answered, and a bar with working Allow/Deny buttons on a
    // decision that was already made (or timed out) is a lie about a safety
    // control. The paired permission_resolved event settles the record; any
    // record still pending at the end of the replay is marked expired there.
    if (this._replayArchived) return;

    // ONE AT A TIME, BUT NEVER DROPPED. Claude Code issues tool calls in
    // parallel, and `Session._pending` on the backend is a dict keyed by
    // tool_use_id precisely because two approvals can be outstanding at once.
    // A single slot here would silently discard the first: its bar would be
    // replaced by the second, its Allow and Deny buttons would go with it, and
    // the only way it could ever be answered would be to wait out the
    // five-minute backend timeout — which then DENIES a tool the user was
    // never shown. A safety decision that can be made invisibly, by a clock,
    // is the worst failure this panel could have.
    //
    // Queued rather than stacked: two approval bars is a worse thing to put in
    // front of somebody than one bar and a count, and answering them in arrival
    // order is the only order that matches what the model asked for.
    const req = { id: ev.request_id, tool: ev.tool, detail: ev.detail,
                  ts: ev.ts || (Date.now() / 1000) };
    if (this._pending && this._pending.id !== req.id) {
      if (!this._pendingRest.some(r => r.id === req.id)) this._pendingRest.push(req);
    } else {
      this._pending = req;
    }
    this._renderPending();
    this._setBusy(this.running);
  },

  _renderPending() {
    const bar = $("#assistant-pending");
    if (!bar) return;
    if (this._countdown) { clearInterval(this._countdown); this._countdown = null; }
    if (!this._pending) { bar.hidden = true; bar.innerHTML = ""; return; }
    const p = this._pending;
    bar.hidden = false;
    const queued = this._pendingRest.length;
    bar.innerHTML = `
      <div class="asst-pending-head">
        <span class="material-symbols-outlined" aria-hidden="true">warning</span>
        <span>Approval needed · ${asstEsc(p.tool)}${
          queued ? ` · ${queued} more waiting` : ""}</span>
        <span class="asst-countdown" id="assistant-countdown"></span>
      </div>
      ${p.detail ? `<pre class="asst-pending-detail"></pre>` : ""}
      <div class="asst-pending-actions">
        <button type="button" class="btn btn-primary btn-mini" data-allow="1">Allow</button>
        <button type="button" class="btn-mini" data-allow="0">Deny</button>
      </div>`;
    const detail = bar.querySelector(".asst-pending-detail");
    if (detail) detail.textContent = p.detail;
    bar.querySelectorAll("[data-allow]").forEach(b => {
      b.onclick = () => {
        bar.querySelectorAll("[data-allow]").forEach(x => { x.disabled = true; });
        this.answerPermission(p.id, b.dataset.allow === "1");
      };
    });
    // Focus the BAR, not the Allow button. The bar appears while the user is
    // typing — that is the only time it can appear — so putting focus on the
    // default action arms Enter and Space to approve a command nobody has read
    // yet, and both are keys somebody mid-sentence is about to press. Focusing
    // the container is what `role="alertdialog"` is for: a screen reader
    // announces the whole bar including the command, Tab reaches Allow and
    // Deny, and no single keystroke decides anything.
    if (this._onScreen()) bar.focus();

    // The backend denies after PERMISSION_TIMEOUT_S and says nothing until it
    // does. Showing the clock is the difference between "it is waiting for me"
    // and "it has hung".
    const tick = () => {
      const el = $("#assistant-countdown");
      if (!el) return;
      const left = Math.max(0, Math.round(p.ts + 300 - Date.now() / 1000));
      el.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
      if (left <= 0) this._settlePermission(p.id, "expired");
    };
    tick();
    this._countdown = setInterval(tick, 1000);
  },

  _settlePermission(requestId, verdict) {
    if (this._pending && this._pending.id === requestId) {
      // Promote the next queued approval into the bar rather than clearing it.
      // Anything else strands the queue: the turn is still blocked on it, and
      // nothing else will ever raise it again.
      // Where focus was when the bar took it. If the user is still inside the
      // bar — they answered with the keyboard — focus has to go somewhere, and
      // the composer is where they were before the interruption. Without this
      // it lands on <body> and the next keystroke goes nowhere.
      const inBar = document.activeElement &&
                    $("#assistant-pending") &&
                    $("#assistant-pending").contains(document.activeElement);
      this._pending = this._pendingRest.shift() || null;
      this._renderPending();
      this._setBusy(this.running);
      if (inBar && !this._pending) {
        const input = $("#assistant-input");
        if (input && this._onScreen()) input.focus();
      }
    } else {
      // Settled from somewhere else while it was still queued — a second tab
      // answered it, or the backend timed it out. Drop it so it is never
      // promoted into the bar as a decision that has already been made.
      const i = this._pendingRest.findIndex(r => r.id === requestId);
      if (i !== -1) { this._pendingRest.splice(i, 1); this._renderPending(); }
    }
    // Found by SCANNING rather than by building a selector: CSS.escape is not
    // universally present (absent under jsdom, and in older browsers), and an
    // id interpolated into a selector string is a parse error waiting for the
    // first unusual character. There are only ever a handful of these.
    const record = $$("#assistant-notebook .asst-perm-record")
      .find(el => el.dataset.request === requestId);
    if (!record) return;
    const v = record.querySelector(".asst-verdict");
    if (!v || v.classList.length > 1) return;   // already settled
    v.className = "asst-verdict " + verdict;
    v.textContent = verdict === "ok" ? "allowed"
                  : verdict === "no" ? "denied" : "expired";
  },

  // ---- chrome ------------------------------------------------------------

  _stickToBottom() {
    const t = $("#assistant-panel > .pv-panel-body");
    if (!t) return;
    // Stick to the bottom only if the user is already there — scrolling back to
    // re-read something must not be undone by the next token arriving.
    if (t.scrollHeight - t.scrollTop - t.clientHeight < 90) t.scrollTop = t.scrollHeight;
  },

  _syncScreenshotToggle() {
    const btn = $("#assistant-attach-screenshot");
    if (!btn) return;
    btn.classList.toggle("is-active", this._attachScreenshot);
    btn.setAttribute("aria-pressed", this._attachScreenshot ? "true" : "false");
    // Said in the title and the accessible name, not by rewriting textContent:
    // the control is a 28px disc holding an @, and the armed state is
    // carried by .is-active's colour. Writing "View attached" into it would
    // delete the glyph and overflow the circle.
    const label = this._attachScreenshot ? "View attached" : "Attach the current view";
    btn.title = this._attachScreenshot
      ? "A screenshot of the current view will be sent with your next message"
      : "Attach a screenshot of the current view to your next message — not sent otherwise";
    const sr = btn.querySelector(".sr-only");
    if (sr) sr.textContent = label;
  },

  // Captures the CURRENT deck.gl canvas (SCREENSHOT._captureThumbnail640x400,
  // frontend/js/screenshot.js — the same blank/black-rejecting capture the
  // dataset-thumbnail path uses) and uploads it once, only because the user
  // pressed "Attach view" for THIS message. Returns {ref, width, height,
  // captured_at} on success, or null — with a visible note — on any failure;
  // never throws into send(), and never sends the image bytes anywhere but
  // this one upload.
  async _captureAndUploadScreenshot() {
    if (typeof SCREENSHOT === "undefined" || !this.sessionId) return null;
    let blob;
    try {
      blob = await SCREENSHOT._captureThumbnail640x400();
    } catch (e) {
      this._note(asstEsc(
        e && e.code === "blank-capture"
          ? "The current view is empty, so no screenshot was attached."
          : "Could not capture the current view; no screenshot was attached."),
        "error");
      return null;
    }
    try {
      const r = await fetch(`/api/agent/sessions/${encodeURIComponent(this.sessionId)}/screenshot`, {
        method: "POST", headers: { "Content-Type": "image/png" }, body: blob,
      });
      if (!r.ok) {
        const data = await r.json().catch(() => ({}));
        this._note(asstEsc(data.error || "The screenshot could not be attached."), "error");
        return null;
      }
      return await r.json();
    } catch (e) {
      this._note(asstEsc("The screenshot could not be attached — the server did not answer."), "error");
      return null;
    }
  },

  _setBusy(busy) {
    const send = $("#assistant-send");
    const stop = $("#assistant-stop");
    const word = $("#assistant-state");
    if (send) send.disabled = busy;
    if (stop) {
      stop.hidden = !busy;
      // The counterpart to interrupt()'s optimistic lock — restored the same
      // way it was set, without touching the icon child.
      if (!busy) {
        stop.disabled = false;
        stop.classList.remove("is-stopping");
        stop.setAttribute("aria-label", "Stop");
        stop.title = "Stop";
      }
    }
    if (word && !busy && /^(Running|Starting)$/.test(word.textContent)) word.textContent = "Idle";
    // A pending approval outranks busy: it is the one state where nothing is
    // running and everything is waiting, and it is the state a user is most
    // likely to mistake for a hang. It is NOT a third orb state — the library
    // ships no "blocked" animation, and an orb that merely slowed down would
    // say "still working", which is exactly the misreading to avoid. The word
    // and the stage's amber tint carry it instead.
    const waiting = !!this._pending;
    this._setOrbState(busy && !waiting ? "solving" : "composing");
    const stage = $("#assistant-stage");
    if (stage) {
      stage.classList.toggle("is-busy", !!busy && !waiting);
      stage.classList.toggle("is-waiting", waiting);
    }
    if (word) {
      word.classList.toggle("is-waiting", waiting);
      if (waiting) word.textContent = "Awaiting approval";
    }
    // No per-second interval: nothing here changes while a turn runs.
    this._syncIndexBtn();
    this._syncCount();
  },

  // The handle for the published-result index, and nothing else.
  //
  // Deliberately not a live meter (elapsed time, step count, running cost): a
  // price rising in the corner of the eye taxes attention for the whole of
  // every turn.
  //
  // It says what it OPENS, rather than carrying an icon: a count is the one
  // thing worth knowing before you open a list.
  _syncIndexBtn() {
    const el = $("#assistant-meter");
    if (!el) return;
    const n = this.results.length;
    // Disabled with nothing published: a control that opens an empty list is
    // worse than no control.
    el.textContent = n ? `${n} ${n === 1 ? "result" : "results"}` : "";
    el.disabled = !n;
  },

  // What the model is being pointed at, said out loud, so "this section"
  // never means something the user cannot see and cannot check.
  //
  // `VIEWER.meta.name` is THE accessor for "which dataset is open" in this app
  // — boundaries.js, cellqc.js, celltypedistribution.js, colocalization.js,
  // communities.js and diffexp.js all read it, directly or through the panel
  // context's `meta`. The name read here becomes `this.scope`, from which
  // `send()` posts `context.dataset` and agent.py prepends its ambient-context
  // line ("[The user is currently viewing the dataset …]").
  _syncScope() {
    const el = $("#assistant-scope");
    if (!el) return;
    let name = "";
    try {
      if (typeof VIEWER !== "undefined" && VIEWER && VIEWER.meta) {
        name = VIEWER.meta.name || "";
      }
    } catch (e) { /* the viewer may not be open */ }
    this.scope = name || null;
    el.textContent = name ? `on ${name}` : "no dataset open";
  },

  // ---- which runtime -------------------------------------------------------
  //
  // A native <select>, and the choice of control is the design. What has to be
  // said here is "these four exist, one is usable, and here is why the others
  // are not" — and a disabled <option> says the whole of that with a keyboard
  // model, a screen-reader story and a platform popup already written. Every
  // bespoke alternative reimplements those three and gets at least one wrong.
  //
  // Two rules, both inherited from the backend's contract rather than invented
  // here:
  //
  //   `ready` AND `unknown` ARE SELECTABLE. `logged_out`, `missing` and
  //   `error` are listed, disabled, carrying what the PROVIDER said about
  //   itself — its `reason` and its `auth.hint`, never a sentence composed
  //   here from the state name. The gate prints the same story at length for
  //   whichever runtime is selected, so a stored choice that has gone unusable
  //   is explained rather than silently swapped.
  //
  //   `unknown` is selectable but still ANNOTATED: it reads
  //   "<label> · sign-in state unknown", never a bare label, because a bare
  //   label is the same thing `ready` shows and would quietly claim a sign-in
  //   nobody verified.
  //
  //   A NOTEBOOK IS NAILED TO ITS RUNTIME. One session, one provider — that is
  //   the backend's decision, and the picker has to hold it or a record ends
  //   up with entries answered by different models and nothing saying which.
  //   So the lock is ENTRIES, not `sessionId`: newSession() creates a session
  //   eagerly, so locking on the id would mean the picker was disabled from
  //   the first moment the panel opened and could never be used at all. An
  //   EMPTY session is not a notebook; setProvider discards and remakes it.
  _syncProvider() {
    const sel = $("#assistant-provider");
    if (!sel) return;
    const list = this._providers();
    // A stored id this server does not register is a stale preference, not a
    // request. Forget it, rather than posting it and collecting the 400 the
    // session route correctly answers with.
    if (list.length && this.providerId && !this._provider(this.providerId)) {
      this.providerId = null;
      this._storeProvider(null);
    }
    // One runtime is not a choice, and a select with a single option implies
    // an alternative that does not exist. Nothing is registered at all only
    // before the first status has landed, or against a server that does not
    // report `providers` — the fallback shim has no id to offer either way.
    const shownId = this.sessionProvider || (this._activeProvider() || {}).id || "";
    let entries = list;
    // A session running on something this server no longer lists. Naming it,
    // disabled, beats showing a blank box or — worse — silently displaying
    // the wrong runtime as the one that answered the notebook on screen.
    if (shownId && !this._provider(shownId)) {
      entries = [{ id: shownId, label: shownId, state: "error",
                   reason: "This notebook's runtime is no longer registered on the server.",
                   auth: {} }].concat(list);
    }
    sel.hidden = entries.length < 2;
    const locked = this.entries.length > 0 || this.running || !!this._pending || !!this._creatingSession;
    // Options are rebuilt only when what they would SAY changes. _poll calls
    // this every 450 ms, and an unconditional innerHTML write would tear down
    // the platform popup under a user who had it open.
    const sig = JSON.stringify([entries.map((p) => [p.id, p.label, p.state, ASSISTANT._selectable(p)]), shownId]);
    if (sig !== this._providerSig) {
      this._providerSig = sig;
      sel.innerHTML = entries.map((p) => {
        // Two different questions, never to be conflated: CAN this be
        // chosen, and is there something to SAY about it. `unknown` is
        // choosable AND has something to say, so it is annotated without
        // being disabled.
        const usable = ASSISTANT._selectable(p);
        // Short, because a select is as wide as its widest option and this one
        // shares a scrolling row with the account. The full sentence is the
        // `title` below, and the gate carries it at length.
        const why = { logged_out: "sign in", missing: "not installed",
                      error: "unavailable",
                      unknown: "sign-in state unknown" }[p.state] || p.state;
        // `reason` is the runtime's; `auth.reason` is the sign-in's, and
        // exactly one of the two is filled for any given state. Both come from
        // the provider verbatim — the same strings the gate prints.
        const auth = p.auth || {};
        const title = p.state !== "ready"
          ? [p.reason || auth.reason, auth.hint].filter(Boolean).join(" — ")
          : "";
        return `<option value="${asstEsc(p.id)}"${usable ? "" : " disabled"}` +
               `${title ? ` title="${asstEsc(title)}"` : ""}>` +
               `${asstEsc(p.state === "ready" ? p.label
                                              : `${p.label} · ${why}`)}</option>`;
      }).join("");
      // A disabled option can be SHOWN as selected even though it cannot be
      // chosen — which is precisely the state "you picked Codex, Codex signed
      // out" needs, and the reason the picker is not simply filtered down to
      // the usable ones.
      sel.value = shownId;
    }
    sel.disabled = locked;
    const shownLabel = (entries.find((p) => p.id === shownId) || {}).label;
    sel.title = locked
      ? (shownLabel
          ? `This notebook is running on ${shownLabel}. Press New to start one ` +
            "on a different runtime."
          : "This notebook is fixed to the runtime that started it. Press New " +
            "to start one on a different runtime.")
      : "Which runtime this notebook runs on.";
    this._syncModelControls();
    // Rides along here rather than gaining its own call sites, for the reason
    // the comment in _syncCount gives: this is already the single sync point
    // for everything provider-shaped, called from all seven places that can
    // change it.
    this._syncAgentLabel();
  },

  // Changing the runtime is changing what the NEXT question is answered by.
  // An empty session is discarded rather than kept beside the new choice: it
  // holds no record, nobody has seen it, and leaving it would mean the first
  // question after the switch ran on the runtime the user just changed away
  // from. The server sweeps the abandoned id on its own, exactly as it does
  // for the session newSession() walks away from.
  async setProvider(id) {
    if (this.running || this._pending || this._creatingSession) {
      this._syncProvider(); return;
    }
    this._customModel = false;
    const p = this._provider(id);
    // Not a real choice, not a usable one, or not a change: re-render, so a
    // select the user opened and dismissed on a disabled option snaps back to
    // what is actually selected instead of appearing to have taken it.
    if (!p || !this._selectable(p) || id === this.providerId) {
      this._providerSig = null;
      this._syncProvider();
      return;
    }
    this.providerId = id;
    this._storeProvider(id);
    if (this.sessionId && !this.entries.length) {
      const abandoned = this.sessionId;
      this.sessionId = null;
      this.sessionProvider = null;
      this.sessionSettings = null;
      this.cursor = 0;
      this._sessionEpoch++;      // an in-flight resume must notice
      this._stopPolling();
      this._storeLast(null);
      // Given up on the SERVER too, not merely dropped here. Without this the
      // abandoned session would keep its CLI subprocess, its runtime and a
      // valid publish token until the six-hour sweep — and switching runtimes
      // twice would leave two of them.
      this._closeSession(abandoned);
      // Not on a runtime waiting to be signed in to: the first send makes it.
      if (this._ready()) await this._ensureSession();
    } else if (!this.sessionId) {
      this.sessionProvider = null;
      this.sessionSettings = null;
    }
    this._renderGate();
    this._adoptSignIn();
  },

  async _loadModels(pid, force = false) {
    if (!pid || this._modelLoads[pid]) return;
    this._modelLoads[pid] = true;
    this._syncModelControls();
    try {
      const r = await fetch(`/api/agent/models?provider=${encodeURIComponent(pid)}${force ? "&force=1" : ""}`);
      const data = await r.json();
      this._modelCatalogs[pid] = {
        models: Array.isArray(data.models) ? data.models : [],
        efforts: Array.isArray(data.efforts) ? data.efforts : [],
        error: data.error || (!r.ok ? "Could not load models." : ""),
      };
    } catch (_) {
      this._modelCatalogs[pid] = { models: [], efforts: [], error: "Could not load models. Press Refresh to retry." };
    } finally {
      delete this._modelLoads[pid];
      this._syncModelControls();
    }
  },

  // What will actually be SENT for `pid`, once the saved preferences have been
  // reconciled against the catalog. A stored effort the chosen model no longer
  // offers is DROPPED rather than sent: the runtime enumerated that model's
  // levels, so this is a fact and not a guess, and sending it would 400 every
  // session start over a choice the user can no longer see. Only a LISTED
  // model settles it — a pinned id typed into "Other model…" has no known
  // levels, so the value stands and the runtime is left to decide.
  _effectiveSettings(pid) {
    const prefs = this._modelPrefs[pid] || {};
    const out = { model: prefs.model || null, effort: prefs.effort || null, dropped: null };
    const catalog = this._modelCatalogs[pid];
    if (!out.effort || !catalog || catalog.error) return out;
    const entry = out.model ? catalog.models.find(m => m.id === out.model)
                            : catalog.models.find(m => m.is_default);
    if (entry && !(entry.efforts || []).includes(out.effort)) {
      out.dropped = out.effort;
      out.effort = null;
    }
    return out;
  },

  _syncModelControls() {
    const row = $("#assistant-model-settings");
    if (!row) return;
    const p = this._provider(this.sessionProvider) || this._activeProvider();
    const pid = this.sessionProvider || p?.id;
    row.hidden = !pid;
    if (!pid) return;
    const locked = !!(this.entries.length || this.running || this._pending || this._creatingSession);
    const settled = this._effectiveSettings(pid);
    const prefs = this.sessionSettings || settled;
    const model = prefs.model || "", effort = prefs.effort || "";
    const catalog = this._modelCatalogs[pid];
    if (!catalog && !this._modelLoads[pid] && this._usableState(p?.state)) {
      this._loadModels(pid); return;
    }
    const models = catalog?.models || [];
    const selected = model ? models.find(m => m.id === model) : models.find(m => m.is_default);
    const custom = this._customModel || (!!model && !selected);
    const sel = $("#assistant-model"), input = $("#assistant-model-custom"), eff = $("#assistant-effort");
    const options = [{ id: "", label: "Runtime default" }, ...models.filter(m => m.id !== "default")
      .map(m => ({ id: m.id, label: `${m.label} · ${m.id}` })), { id: "__custom__", label: "Other model…" }];
    // Keep an explicit 'default' alias selectable, including on replay.
    if (model === "default") options.splice(1, 0, { id: "default", label: "Default alias" });
    const fill = (el, opts, value) => {
      const sig = JSON.stringify([opts, value]);
      if (el.dataset.options !== sig) {
        el.innerHTML = opts.map(o => `<option value="${asstEsc(o.id)}">${asstEsc(o.label)}</option>`).join("");
        el.value = value;
        el.dataset.options = sig;
      }
    };
    fill(sel, options, custom ? "__custom__" : model);
    sel.disabled = locked || !this._usableState(p?.state);
    input.hidden = !custom;
    input.disabled = locked || !this._usableState(p?.state);
    if (document.activeElement !== input) input.value = model;
    let levels = selected ? selected.efforts || [] : catalog?.efforts || [];
    // An effort that is set but unlisted is still OFFERED — otherwise the one
    // control that could clear it would have nothing to clear. That happens
    // whenever the level cannot be checked (no catalog, a failed read, an
    // unlisted model); a level the catalog positively contradicts has already
    // been dropped by _effectiveSettings and never reaches here.
    if (effort && !levels.includes(effort)) levels = levels.concat(effort);
    const effortOptions = [{ id: "", label: selected?.default_effort ? `Default (${selected.default_effort})` : "Runtime default" },
      ...levels.map(id => ({ id, label: ({ xhigh: "Extra high", none: "None" })[id] || id.charAt(0).toUpperCase() + id.slice(1) }))];
    fill(eff, effortOptions, effort);
    // Deliberately NOT disabled on a catalog error: a saved effort is still
    // sent then, and if the runtime refuses it every session start fails with
    // a 400 — greyed out, the one control that could clear the value would
    // refuse to open, leaving a panel with no way out of its own state.
    eff.disabled = locked || !levels.length || !this._usableState(p?.state);
    $("#assistant-model-refresh").disabled = !!this._modelLoads[pid] || !this._usableState(p?.state);
    // A model the catalog does not list has no known effort levels, so the
    // ones offered are the runtime's whole vocabulary and only the runtime
    // itself can refuse them — at turn time, not here. Say that, rather than
    // presenting a checked-looking list that was never checked.
    const note = locked ? "Model and effort are fixed for this notebook. Choose New to change them." :
      this._modelLoads[pid] ? "Loading models…" : catalog?.error ||
      (settled.dropped && !this.sessionSettings
        ? `This model no longer offers ${settled.dropped} thinking effort, so the runtime's default is used.`
        : selected && !levels.length ? "This model does not expose a thinking-effort setting." :
          custom ? "Sent as typed. This runtime does not list it, so its thinking-effort " +
                   "levels cannot be checked here." : "");
    // Written only when it CHANGES: this is a polite live region and _poll
    // calls through here every 450 ms, so an unconditional assignment makes a
    // screen reader repeat the same sentence for as long as the panel is open.
    const el = $("#assistant-model-note");
    if (el.textContent !== note) el.textContent = note;
  },

  async setModelSetting(key, value) {
    if (!["model", "effort"].includes(key) || this.entries.length || this.running || this._pending || this._creatingSession) {
      this._syncModelControls(); return;
    }
    const pid = this.sessionProvider || (this._activeProvider() || {}).id;
    if (!pid) return;
    const prefs = { ...(this.sessionSettings || this._modelPrefs[pid] || {}), [key]: value || null };
    if (key === "model") { prefs.effort = null; this._customModel = false; }
    this._modelPrefs[pid] = prefs;
    try { if (typeof STORE !== "undefined") STORE.set(this._MODEL_PREFS_KEY, this._modelPrefs); } catch (_) {}
    const abandoned = this.sessionId;
    this.sessionId = null;
    this.sessionSettings = null;
    this.cursor = 0;
    this._sessionEpoch++;
    this._stopPolling();
    // Only when there was one to forget. A panel that has not started a
    // session yet may still hold the pointer to a notebook it is about to
    // resume, and picking a model for the NEXT one is not a reason to drop it.
    if (abandoned) this._storeLast(null);
    this._closeSession(abandoned);
    this._syncModelControls();
    // Choices can be made before the first session. An eagerly created empty
    // session is replaced so it cannot answer with the previous settings.
    if (abandoned) await this._ensureSession();
  },

  _syncMode() {
    const btn = $("#assistant-mode");
    if (!btn) return;
    const auto = !!this.allowCommands;
    btn.classList.toggle("is-auto", auto);
    btn.setAttribute("aria-pressed", String(auto));
    // Just the word, plus the caret every pill carries: beside the Agent pill
    // in the composer it is the only thing it could be, and the title carries
    // the full explanation.
    btn.innerHTML =
      `<span class="material-symbols-outlined" aria-hidden="true">${
        auto ? "bolt" : "lock"}</span><span>${auto ? "Auto" : "Ask"}</span>` +
      `<span class="asst-pill-caret material-symbols-outlined" aria-hidden="true">expand_more</span>`;
  },

  // The Agent popover: runtime, model and thinking effort, which are one
  // decision. Idempotent, so the outside-click handler can call it
  // unconditionally.
  toggleAgent(force) {
    const pop = $("#assistant-agent-pop");
    const btn = $("#assistant-agent");
    if (!pop || !btn) return;
    const show = force === undefined ? pop.hidden : !!force;
    pop.hidden = !show;
    btn.setAttribute("aria-expanded", String(show));
  },

  // The pill says which runtime is live, because that is the one thing about
  // the popover's contents worth seeing without opening it. Falls back to the
  // generic word for the fallback shim, whose provider has no id and no label
  // worth printing.
  _syncAgentLabel() {
    const el = $("#assistant-agent-label");
    if (!el) return;
    const p = this._provider(this.sessionProvider) || this._activeProvider();
    el.textContent = (p && p.id) ? (p.label || p.id) : "Agent";
    const btn = $("#assistant-agent");
    // The pill is the way OUT of a gated panel — "you picked Codex and Codex is
    // signed out" — so it has to read as the thing to press, not as inert
    // chrome. See the note above _activeProvider.
    if (btn) btn.classList.toggle("is-unready", !!(p && p.state && !this._usableState(p.state)));
  },

  // Renders the current Off/Ask/Allow state onto the SELECT and gives the
  // panel a hard-to-miss visual tell whenever it is not Off, because the UI
  // must clearly show when control is allowed. `Allow`
  // in particular gets an outline color the way `.is-effectful` marks a risky
  // tool call, because letting the assistant move the shared canvas without
  // asking is exactly that kind of thing.
  _syncViewerControl() {
    const sel = $("#assistant-viewer-control");
    const pending = this._viewerControlPending;
    // The SELECT always shows what the user most recently asked for, even
    // while that is still unconfirmed — reverting it to the old value the
    // instant a click registers would fight the user's own input. What
    // `pending` changes is whether that shown value is a FACT yet: the
    // panel-level classes below (what every OTHER piece of this UI reads to
    // decide whether the assistant may touch the viewer) follow the
    // CONFIRMED `viewerControl` only, never the optimistic pending one — see
    // setViewerControl's own note on why.
    if (sel) {
      sel.value = pending != null ? pending : this.viewerControl;
      sel.setAttribute("aria-busy", pending != null ? "true" : "false");
    }
    const panel = this._panel;
    if (panel) {
      panel.classList.toggle("is-viewer-ask", this.viewerControl === "ask");
      panel.classList.toggle("is-viewer-allow", this.viewerControl === "allow");
      panel.classList.toggle("is-viewer-control-pending", pending != null);
    }
  },

  _syncCount() {
    const badge = $("#assistant-count");
    if (!badge) return;
    const n = this.entries.length;
    const open = this._entry() && !this._entry().closed;
    badge.textContent = open ? `In [${n}]` : (n ? `${n} ${n === 1 ? "entry" : "entries"}` : "New");
    const label = $("#assistant-in-label");
    if (label) label.textContent = `In [${open ? n : n + 1}]`;
    // The runtime picker locks on exactly the number this function reports, so
    // it rides along rather than being re-called at each of the nine places
    // that change the entry list.
    this._syncProvider();
  },

  // The notebook starts genuinely empty. There is no headline, no explanatory
  // sub-sentence and no starter prompts: the composer's placeholder already
  // says what the panel does, and the orb on the stage above says whether it is
  // working. _renderEmpty is a no-op hook: newSession and _ensurePanel both
  // call it, and a future empty state would want exactly this seam.
  _renderEmpty() {
    const host = $("#assistant-notebook");
    if (!host || host.children.length) return;
    host.innerHTML = "";
  },

  // ---- the orb -------------------------------------------------------------
  // thinking-orbs-universal 1.1.0, vendored (MIT) — see
  // frontend/vendor/thinking-orbs/NOTICE.md for why three raw files and no
  // bundler.
  //
  // Loaded with dynamic import() FROM A CLASSIC SCRIPT, and that is not
  // interchangeable with a <script type="module"> island. Module scripts are
  // deferred, so an island evaluates after _ensurePanel has already built the
  // panel. import() also fails in exactly the right way: under jsdom it
  // rejects, _orbLib stays null, the mount becomes a no-op, and the host
  // renders as an empty box.
  //
  // ONE orb, mounted once when the panel opens and living for as long as the
  // panel does. It is never unmounted to show a different state; it is told to
  // change state, which is what updateOptions is for. Two states and only two:
  //
  //   composing — the agent is not working. The resting state.
  //   solving   — a turn is running.
  //
  // `searching` is deliberately unused. It would mean "a tool is running", and
  // that is not observable here: backend/agent_events.py emits `tool` once, at
  // the opening edge, with no paired completion.
  _orbLib: null,
  _orbLoad: null,
  _orb: null,
  _orbMounting: false,
  _orbState: "composing",

  _orbs() {
    if (!this._orbLoad) {
      this._orbLoad = (async () => {
        try { return (this._orbLib = await import("/static/vendor/thinking-orbs/index.js")); }
        catch (e) { return null; }   // jsdom, or the file did not ship
      })();
    }
    return this._orbLoad;
  },

  // The canvas carries role="img" and an aria-label the library rewrites on
  // every updateOptions, so it must be silenced ON THE CANVAS — hiding the
  // wrapper does not suppress a role the canvas sets on itself. #assistant-state
  // sits beside it as role="status" and says the same thing in words.
  _mute(orb) {
    if (orb && orb.canvas) orb.canvas.setAttribute("aria-hidden", "true");
    return orb;
  },

  // The `_orbMounting` latch is load-bearing, not belt-and-braces. Two callers
  // reach this on a single open — _ensurePanel and then open() a few statements
  // later — and `_orb` is only assigned AFTER an await, so both would sail past
  // a plain `if (this._orb) return;` and mount a canvas each: two orbs, side by
  // side, overflowing the host. The latch is set synchronously, so the second
  // caller turns back before it can await anything.
  async _mountOrb() {
    if (this._orb || this._orbMounting) return;
    this._orbMounting = true;
    try {
      const lib = await this._orbs();
      const host = $("#assistant-orb");
      if (!lib || !host || !host.isConnected) return;
      this._orb = this._mute(lib.mountOrb(host, {
        state: this._orbState, size: 64, theme: "dark",
      }));
    } finally { this._orbMounting = false; }
  },

  // Idempotent, and called on every poll via _setBusy — so it compares before
  // it writes. updateOptions rewrites the canvas aria-label unconditionally,
  // and at 450 ms intervals that is a screen reader repeating itself forever.
  _setOrbState(state) {
    if (state === this._orbState) return;
    this._orbState = state;
    if (this._orb) this._orb.updateOptions({ state });
  },

  // close() only sets display:none, so the canvas stays in the document and the
  // library's IntersectionObserver never fires — a hidden panel would otherwise
  // keep a rAF loop running for as long as the tab is open. open() re-mounts.
  _destroyOrb() {
    if (this._orb) { this._orb.destroy(); this._orb = null; }
  },

  // ---- export ------------------------------------------------------------

  // The notebook, as one Markdown document. Nothing in this app persists a
  // session, so this is the only way an analysis outlives the tab — which is
  // exactly why it walks the entry list rather than the transcript DOM.
  entryMarkdown(entry) {
    const out = [`## In [${entry.n}]\n\n${entry.prompt || "(no prompt)"}\n`];
    for (const node of entry.stream.children) {
      const title = node.querySelector(".pvt-out-title");
      if (title) out.push(`### ${title.textContent}`);
      const img = node.querySelector("img.asst-figure");
      if (img) out.push(`![${img.alt}](${img.getAttribute("src")})`);
      const table = node.querySelector("table.pvt-table");
      if (table) {
        const head = Array.from(table.querySelectorAll("thead th")).map(t => t.textContent.trim());
        out.push(`| ${head.join(" | ")} |`);
        out.push(`| ${head.map(() => "---").join(" | ")} |`);
        for (const tr of table.querySelectorAll("tbody tr")) {
          out.push(`| ${Array.from(tr.children).map(td => td.textContent.trim()).join(" | ")} |`);
        }
      }
      const metrics = node.querySelectorAll(".asst-metric");
      for (const m of metrics) {
        out.push(`- **${m.querySelector(".asst-metric-label").textContent}**: ` +
                 `${m.querySelector(".asst-metric-value").textContent}`);
      }
      const prose = node.querySelector(".asst-prose") ||
                    (node.classList.contains("asst-prose") ? node : null);
      if (prose) out.push(asstProseText(prose).trim());
      const caption = node.querySelector(".asst-caption");
      if (caption) out.push(`*${caption.textContent}*`);
      // The derivation travels as a fenced block so the exported record stays
      // self-checking. Scoped to .asst-derivation, because a markdown panel's
      // own fenced code also renders as pre.asst-code and must not be exported
      // twice — once as prose and once as a script it never was.
      const drawer = node.querySelector(".asst-derivation");
      if (drawer) {
        // The summary line (file · lines · truncated) travels too: an
        // exported script that was cut at the snapshot cap must not read
        // as the whole program, and the record must still say which file it
        // was. The cap is the backend's DERIVATION_MAX_CHARS.
        const sum = drawer.querySelector("summary");
        if (sum) out.push(`**${sum.textContent}**`);
        let code = drawer.querySelector("pre").textContent.replace(/\n$/, "");
        if (sum && /· truncated$/.test(sum.textContent)) {
          code += "\n# … TRUNCATED: the snapshot stops at 20,000 characters; " +
                  "the full file is in the session's run directory";
        }
        out.push("```python\n" + code + "\n```");
      }
    }
    const receipt = entry.el.querySelector(".asst-receipt span");
    if (receipt) out.push(`\n\`${receipt.textContent}\``);
    return out.join("\n\n");
  },

  // A real file, not the clipboard.
  //
  // Markdown would be perishable by construction: figures would come out as
  // `![](/api/agent/artifact/<sid>/<file>)`, relative URLs scoped to a
  // session, so the export would stop rendering the moment the session it
  // documents ended.
  //
  // ONE self-contained .html file instead, with every figure inlined as a
  // base64 data: URI. HTML rather than PDF for three reasons: the notebook is
  // already HTML, so fidelity is free and the text stays selectable and
  // searchable; the vendored jsPDF can only lay out text you feed it line by
  // line (reportDesigner.js does mm-space arithmetic for a FIXED
  // template, and a notebook is arbitrary reflowing content with tables, code
  // and images); and its .html() plugin renders through html2canvas, which
  // throws on this app's color-mix() CSS and would produce a raster page with
  // no selectable text anyway. The print stylesheet below is what makes
  // Ctrl/Cmd+P produce a good PDF, so the user gets both for the cost of one.
  async exportNotebook() {
    if (!this.entries.length) { this._toast("Nothing to export yet."); return; }
    const btn = $("#assistant-export");
    if (btn) btn.disabled = true;
    try {
      this._toast("Building the export…");
      const html = await this._buildExportHtml();
      const sid = this.sessionId || this._replaySid || "session";
      const name = `pointillviz-assistant-${EXPORT_ARCHIVE.safeName(this.scope || sid)}`
                 + `-${EXPORT_ARCHIVE.utcStamp(new Date())}.html`;
      // Built fully, THEN downloaded — the house rule dataexport.js states as
      // "nothing is downloaded on any failure path".
      EXPORT_ARCHIVE.download(new Blob([html], { type: "text/html;charset=utf-8" }), name);
      this._toast(`Exported ${this.entries.length} ${this.entries.length === 1 ? "entry" : "entries"} — open it, or print it to PDF`);
    } catch (e) {
      this._toast("The export could not be built.", "error");
    } finally {
      if (btn) btn.disabled = false;
    }
  },

  // Figures are live same-origin URLs, never data: URIs (see _figure). Inlining
  // is therefore a plain fetch — no CORS, no tainted canvas. Per-image failure
  // is expected and survivable: the artifact route is session-scoped, so a
  // reopened notebook's figures 404, and the honest thing is to say so in the
  // file rather than ship a broken <img>.
  async _inlineFigures(root) {
    const imgs = Array.from(root.querySelectorAll("img.asst-figure"));
    for (const img of imgs) {
      try {
        const r = await fetch(img.src);
        if (!r.ok) throw new Error(String(r.status));
        const blob = await r.blob();
        img.src = await new Promise((res, rej) => {
          const fr = new FileReader();
          fr.onload = () => res(fr.result);
          fr.onerror = rej;
          fr.readAsDataURL(blob);
        });
      } catch (e) {
        const note = document.createElement("p");
        note.className = "x-missing";
        note.textContent = "This figure is no longer available — its session ended.";
        img.replaceWith(note);
      }
    }
  },

  async _buildExportHtml() {
    const src = $("#assistant-notebook");
    const root = src.cloneNode(true);

    // A question still waiting for its record is not part of the notebook yet.
    root.querySelectorAll(".asst-entry.is-pending, .asst-starting").forEach(n => n.remove());
    // Formulas as MathML, which a browser draws on its own: KaTeX's HTML
    // rendering needs its stylesheet and fonts, which the file does not carry.
    root.querySelectorAll(".asst-math").forEach(m => asstMathForExport(m));

    // Interactive chrome means nothing in a file. Copy/re-run/expand buttons
    // are unwrapped to their text rather than deleted, so a figure caption or
    // a sort header does not vanish with its button.
    root.querySelectorAll(
      "[data-copy], [data-copy-entry], [data-rerun-entry], [data-focus], [data-unfocus], [data-jump]"
    ).forEach(b => b.remove());
    root.querySelectorAll(".asst-entry-actions, .asst-figure-actions").forEach(n => n.remove());
    root.querySelectorAll("button").forEach(b => {
      const span = document.createElement("span");
      span.textContent = b.textContent;
      b.replaceWith(span);
    });
    // Everything the reader would otherwise have to click open: the method
    // drawer, thinking blocks, derivations. A collapsed <details> in a static
    // file is content the reader cannot reach and will not know is there.
    root.querySelectorAll("details").forEach(d => { d.open = true; });
    // Live mounts cannot be serialised — INTERACTIVE_FIGURE.mount() paints into
    // a deck.gl canvas that this clone does not carry.
    root.querySelectorAll(".asst-figure-interactive, [data-interactive-figure]").forEach(n => {
      const note = document.createElement("p");
      note.className = "x-missing";
      // A clickable matplotlib figure (image_map) HAS a picture: keep it,
      // as a plain figure that _inlineFigures below embeds, and drop only
      // the regions, which need the viewer to mean anything.
      const pic = n.querySelector("img.asst-imagemap-img");
      if (pic && pic.getAttribute("src")) {
        const img = document.createElement("img");
        img.className = "asst-figure";
        img.src = pic.src;
        img.alt = pic.alt || "";
        note.textContent = "Its clickable links to the Cell View are only available inside PointillViz.";
        n.replaceWith(img, note);
        return;
      }
      note.textContent = "An interactive figure was here. It is only available inside PointillViz.";
      n.replaceWith(note);
    });
    await this._inlineFigures(root);

    const esc = (t) => asstEsc(String(t == null ? "" : t));
    const when = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
    const sid = this.sessionId || this._replaySid || "(none)";
    const n = this.entries.length;
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PointillViz Assistant — ${esc(this.scope || sid)}</title>
<style>${EXPORT_NOTEBOOK_CSS}</style>
</head><body>
<header class="x-head">
  <h1>PointillViz Assistant</h1>
  <p class="x-meta">${esc(this.scope || "no dataset")} · ${n} ${n === 1 ? "entry" : "entries"} · exported ${esc(when)}</p>
  <p class="x-meta">session ${esc(sid)}</p>
</header>
<main>${root.innerHTML}</main>
</body></html>`;
  },

  _copy(text, message) {
    if (!navigator.clipboard) { this._toast("Clipboard is unavailable here."); return; }
    navigator.clipboard.writeText(text).then(
      () => this._toast(message || "Copied"),
      () => this._toast("Could not copy."));
  },

  // ---- what a turn cost, in the runtime's own terms -----------------------
  //
  // `done.usage` is OPAQUE and it is about ONE TURN. Runtimes do not agree on
  // what a turn costs: the Claude SDK reports dollars it computed itself and
  // fills `cost_usd`; Codex reports token counts and no price at all. Nothing
  // here converts one into the other — a dollar figure derived from a local
  // price table would be a number in a scientific record that nobody can
  // reconcile with a bill.
  //
  // WHAT IS NOT HERE, on purpose: the account. Rate-limit windows, reset
  // times, credit balances, lifetime totals, streaks and the plan name all
  // describe a subscription rather than an analysis, and the backend does not
  // put them in the event. If they are ever shown it belongs in transient
  // status UI that persists nothing — which is why there is no tier list in
  // this file and must not be one.
  //
  // Absent is absent. A runtime that reports nothing gets no line, not an
  // empty one.
  //
  // TWO NAMING CONVENTIONS, side by side, on purpose. Codex's keys are
  // Codex's app-server field names verbatim (camelCase); Antigravity's are
  // its own documented per-turn fields verbatim too (snake_case, from
  // `antigravity_cli.py`'s `USAGE_FIELDS`) — this file does not rewrite one
  // provider's native names into another's, so it reads both rather than
  // asking the backend to pretend they agree. `thinking_tokens` is labelled
  // "thinking", never reusing Codex's "reasoning": it is a COUNT the
  // documented headless CLI reports, not a summary of any reasoning text —
  // see the `thinking` event this runtime never emits.
  _USAGE_LABELS: {
    inputTokens: "in", outputTokens: "out", totalTokens: "tokens",
    cachedInputTokens: "cached", reasoningOutputTokens: "reasoning",
    input_tokens: "in", output_tokens: "out", total_tokens: "tokens",
    cache_read_tokens: "cached", thinking_tokens: "thinking",
  },

  _usageNum(n) {
    return typeof n === "number" ? n.toLocaleString() : asstEsc(String(n));
  },

  // The headline for the receipt line: what this turn used. The breakdown
  // lives behind the detail button, because a receipt that grows past a line
  // stops being readable.
  _usageBits(usage) {
    const t = usage && usage.tokens;
    if (!t) return [];
    const total = t.totalTokens != null ? t.totalTokens : t.total_tokens;
    const input = t.inputTokens != null ? t.inputTokens : t.input_tokens;
    const output = t.outputTokens != null ? t.outputTokens : t.output_tokens;
    const n = total != null ? total
            : (input != null && output != null ? input + output : null);
    return n == null ? [] : [`${this._usageNum(n)} tokens`];
  },

  // The breakdown, as a hover. A <details> would reflow the notebook; a title
  // attribute costs nothing and hides nothing. ONLY THE KNOWN NAMES ABOVE ARE
  // EVER READ — an allowlist, not "every numeric key present" — so a field
  // this file has never heard of (an account balance, a reset time, from a
  // producer that should not have put one in `tokens` but did) is silently
  // dropped rather than displayed under its raw name.
  _usageDetail(usage) {
    const t = (usage && usage.tokens) || null;
    if (!t || typeof t !== "object") return "";
    const lines = [];
    for (const k of Object.keys(this._USAGE_LABELS)) {
      const v = t[k];
      if (typeof v !== "number") continue;
      lines.push(`${this._USAGE_LABELS[k]}: ${this._usageNum(v)}`);
    }
    if (!lines.length) return "";
    return `<button type="button" class="btn-mini asst-usage"
              title="${asstEsc(lines.join("\n"))}"
              aria-label="What this turn used">Usage</button>`;
  },

  _toast(m) { if (typeof toast === "function") toast(m); },

  // ---- the panel ---------------------------------------------------------

  _ensurePanel() {
    if (this._panel) return true;
    if (typeof DOCKABLE_PANELS === "undefined" || typeof PANEL_INTERACTIONS === "undefined") {
      // Both are hard dependencies of a floating panel and DOCKABLE_PANELS
      // THROWS when PANEL_INTERACTIONS is missing. Failing here with a visible
      // message beats open() dereferencing a null panel with no explanation.
      this._toast("The Assistant needs the panel system, which did not load.");
      return false;
    }
    const p = document.createElement("div");
    p.className = "assistant-panel pv-panel-chrome";
    p.id = "assistant-panel";
    p.setAttribute("role", "region");
    p.setAttribute("aria-label", "Assistant notebook");
    p.innerHTML = `
      <header class="pv-panel-header">
        <h4 class="pv-panel-title">
          <span class="material-symbols-outlined" aria-hidden="true"
                style="font-size:18px">auto_awesome</span><span>Assistant</span>
        </h4>
        <span id="assistant-count" class="analysis-popup-badge">New</span>
        <span class="pv-panel-grip" aria-hidden="true"></span>
        <div class="pv-panel-actions">
          <button type="button" class="btn-mini asst-icon-btn" id="assistant-export"
                  title="Export this notebook as a web page you can keep, read or print to PDF"
                  aria-label="Export this notebook"
            ><span class="material-symbols-outlined" aria-hidden="true">download</span></button>
          <button type="button" class="btn-mini asst-icon-btn" id="assistant-notebooks-btn"
                  title="Notebooks: open an earlier one and continue it"
                  aria-label="Notebooks" aria-haspopup="dialog" aria-expanded="false"
                  aria-controls="assistant-notebooks"
            ><span class="material-symbols-outlined" aria-hidden="true">history</span></button>
          <button type="button" class="btn-mini asst-icon-btn" id="assistant-new"
                  title="New notebook" aria-label="Start a new notebook"
            ><span class="material-symbols-outlined" aria-hidden="true">add</span></button>
          <button type="button" class="btn-mini asst-icon-btn" id="assistant-close"
                  aria-label="Close">&times;</button>
        </div>
      </header>
      <div class="asst-fascia">
        <div class="asst-fascia-row">
          <span class="asst-channel" role="tablist" aria-label="What to show">
            <button type="button" class="asst-channel-btn" role="tab" data-channel="trace"
                    aria-selected="true">Trace</button>
            <button type="button" class="asst-channel-btn" role="tab" data-channel="readouts"
                    aria-selected="false">Readouts</button>
          </span>
          <!-- Autopilot sits on the plate, never behind a disclosure: it is a
               safety switch, and a safety switch behind a disclosure triangle is
               invisible at the moment it matters. The viewer_control_*_test.cjs
               files also drive it with page.selectOption, which requires an
               element that is actually on screen. -->
          <label class="asst-viewer-control-label" for="assistant-viewer-control">
            Autopilot${globalThis.PARAM_HELP?.html("Autopilot", "Off: the assistant cannot "
              + "change the viewer.\nAsk: it asks here before every camera move, tab switch or selection "
              + "change.\nAllow: it may change the viewer without asking, for this notebook only — never "
              + "carried over to a new one.", { cls: "pv-help-flush" }) ?? ""}
            <select class="asst-provider" id="assistant-viewer-control"
                    aria-label="Let the assistant control the main viewer">
              <option value="off">Off</option>
              <option value="ask">Ask</option>
              <option value="allow">Allow</option>
            </select>
          </label>
          <span class="asst-spacer"></span>
          <span class="asst-who" id="assistant-who"></span>
          <button type="button" class="asst-meter" id="assistant-meter"
                  aria-expanded="false" aria-controls="assistant-index"
                  title="Jump to a published result" disabled></button>
        </div>
      </div>
      <!-- The stage. One orb, always on, centred above the trace: composing
           whenever the agent is idle and solving while it works. It is the
           panel's only activity indicator.

           The state word sits here too, beside the thing it describes, which
           is what keeps the fascia to one row. -->
      <div class="asst-stage" id="assistant-stage">
        <span class="asst-orb asst-orb-lg" id="assistant-orb" aria-hidden="true"></span>
        <span class="asst-stage-text">
          <span class="asst-state" id="assistant-state" role="status">Ready</span>
          <!-- The dataset name lives here, beside the state word, not on the
               fascia: there it would share a scrolling strip with the channel
               tabs, the viewer-control select, the account and the index button,
               and a long name would be ellipsised to a fragment that identifies
               nothing. Here it has a whole line, and "what is happening / what
               it is looking at" is one thought. -->
          <span class="asst-scope" id="assistant-scope"></span>
        </span>
      </div>
      <div id="assistant-gate" class="asst-gate" hidden></div>
      <ul class="asst-index" id="assistant-index" hidden
          aria-label="Published results"></ul>
      <div class="asst-notebooks" id="assistant-notebooks" role="dialog"
           aria-label="Notebooks" hidden></div>
      <div class="pv-panel-body">
        <ol id="assistant-notebook" class="asst-notebook" role="log"
            aria-live="polite" aria-relevant="additions"
            aria-label="Assistant session"></ol>
      </div>
      <div class="asst-focus" id="assistant-focus"></div>
      <!-- tabindex="-1" so _renderPending can move focus to the bar ITSELF
           rather than to its Allow button — see the note there. -->
      <div class="asst-pending" id="assistant-pending" role="alertdialog"
           tabindex="-1" aria-label="Approval needed" hidden></div>
      <div class="asst-composer">
        <span class="asst-in-label" id="assistant-in-label">In [1]</span>
        <!-- .asst-dock is a positioning context and nothing else: no fill, no
             radius, NO overflow. The bloom has to bleed past the face's corners,
             and anything that clips (which is what .pv-glass-surface does —
             overflow:hidden, and both its pseudo-element slots are spent on the
             sheen and the rim) would cut exactly the effect off at the edge. So
             the material is built from two real children. -->
        <div class="asst-dock" id="assistant-dock">
          <span class="asst-dock-bloom" aria-hidden="true"></span>
          <div class="asst-dock-face">
            <!-- The @ affordance is the screenshot control: the only context this
                 app can attach to a message is the current view, so @ and "Attach
                 view" are the same verb. _syncScreenshotToggle and the export-mode
                 test find it by its id. -->
            <button type="button" class="asst-at" id="assistant-attach-screenshot"
                    aria-pressed="false"
                    title="Attach a screenshot of the current view to your next message — not sent otherwise"
              ><span aria-hidden="true">@</span><span class="sr-only">Attach the current view</span></button>
            <textarea id="assistant-input" rows="2" aria-label="Ask the assistant"
                      placeholder="Ask about the data — it writes and runs its own analysis."></textarea>
            <div class="asst-composer-row">
              <!-- Pill 1. The wrapper is the popover's positioning context; the
                   popover itself is a sibling of the button so that opening it
                   cannot resize the row. -->
              <span class="asst-pill-wrap">
                <button type="button" class="asst-pill" id="assistant-agent"
                        aria-expanded="false" aria-haspopup="true"
                        aria-controls="assistant-agent-pop"
                        title="Which runtime this notebook runs on, and the model and thinking effort it uses"
                  ><span id="assistant-agent-label">Agent</span
                  ><span class="asst-pill-caret material-symbols-outlined" aria-hidden="true">expand_more</span></button>
                <div class="asst-agent-pop" id="assistant-agent-pop" role="dialog"
                     aria-label="Agent settings" hidden>
                  <label class="asst-pop-label">Runtime
                    <select class="asst-provider" id="assistant-provider"
                            aria-label="Which runtime this notebook runs on" hidden></select>
                  </label>
                  <!-- The id matters: _syncModelControls opens by looking this node up
                       and returning early if it is absent, so without the wrapper the
                       whole model and effort state machine would be silently disabled
                       rather than fail loudly. -->
                  <div class="asst-model-settings" id="assistant-model-settings" hidden>
                    <label class="asst-model-label">Model
                      <select class="asst-provider" id="assistant-model" aria-label="Assistant model"></select>
                    </label>
                    <label class="asst-effort-label">Thinking effort
                      <select class="asst-provider" id="assistant-effort" aria-label="Thinking effort"></select>
                    </label>
                    <button type="button" class="btn-mini" id="assistant-model-refresh" title="Reload models from the runtime">Refresh</button>
                    <input class="input" id="assistant-model-custom" aria-label="Custom model ID" placeholder="Model ID or alias" autocomplete="off" spellcheck="false" hidden>
                    <p class="asst-model-note" id="assistant-model-note" role="status"></p>
                  </div>
                </div>
              </span>
              <!-- Pill 2. Same lozenge; it carries .asst-mode, which the is-auto
                   colour rule and both themes key off. -->
              <button type="button" class="asst-pill asst-mode" id="assistant-mode" aria-pressed="true"
                      title="Auto: commands run without asking. Ask: a command that changes something waits for your approval here. Read-only commands (ls, grep, cat) always run — Claude Code classifies those itself, before this switch is consulted."></button>
              <span class="asst-spacer"></span>
              <button type="button" class="asst-send" id="assistant-stop" hidden
                      aria-label="Stop" title="Stop"
                ><span class="material-symbols-outlined" aria-hidden="true">stop</span></button>
              <button type="button" class="asst-send is-primary" id="assistant-send"
                      aria-label="Run" title="Run"
                ><span class="material-symbols-outlined" aria-hidden="true">arrow_upward</span></button>
            </div>
          </div>
        </div>
      </div>`;
    document.body.appendChild(p);
    this._panel = p;
    this._renderEmpty();
    // The stage orb starts as soon as the panel exists and runs until close().
    // Its host is permanent markup, not something the empty state writes,
    // so this is the one mount site at build time.
    this._mountOrb();
    this._syncMode();
    this._syncViewerControl();
    this._syncCount();

    $("#assistant-close").onclick = () => this.close();
    $("#assistant-new").onclick = () => this.newSession();
    $("#assistant-notebooks-btn").onclick = () => this.toggleNotebooks();
    $("#assistant-export").onclick = () => this.exportNotebook();
    $("#assistant-send").onclick = () => this.send();
    $("#assistant-stop").onclick = () => this.interrupt();
    $("#assistant-attach-screenshot").onclick = () => {
      this._attachScreenshot = !this._attachScreenshot;
      this._syncScreenshotToggle();
    };
    $("#assistant-mode").onclick = () => this.setAllowCommands(!this.allowCommands);
    $("#assistant-agent").onclick = () => this.toggleAgent();
    $("#assistant-viewer-control").onchange = (e) => this.setViewerControl(e.target.value);
    $("#assistant-provider").onchange = (e) => this.setProvider(e.target.value);
    $("#assistant-model").onchange = (e) => {
      if (e.target.value === "__custom__") {
        this._customModel = true; this._syncModelControls(); $("#assistant-model-custom").focus();
      } else this.setModelSetting("model", e.target.value);
    };
    $("#assistant-model-custom").onchange = (e) => this.setModelSetting("model", e.target.value.trim());
    $("#assistant-effort").onchange = (e) => this.setModelSetting("effort", e.target.value);
    $("#assistant-model-refresh").onclick = () => this._loadModels(this.sessionProvider || this._activeProvider()?.id, true);
    $("#assistant-meter").onclick = () => this.toggleIndex();
    $$(".asst-channel-btn").forEach(b =>
      b.onclick = () => this.setChannel(b.dataset.channel));
    p.dataset.channel = this.channel;
    this._syncScope();

    const input = $("#assistant-input");
    input.addEventListener("input", () => this._autosize(input));
    input.addEventListener("keydown", (e) => {
      // Enter sends, Shift+Enter is a newline — the convention every chat box
      // in the world uses, and the one people try first.
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); this.send(); }
      else if (e.key === "Escape") { e.stopPropagation(); input.blur(); }
    });
    p.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || document.activeElement === input) return;
      // Escape unwinds one layer at a time and never closes the panel out from
      // under a pending approval — that would look like the decision was made.
      if (!$("#assistant-notebooks").hidden) { this.toggleNotebooks(false); return; }
      if (!$("#assistant-index").hidden) { this.toggleIndex(false); return; }
      if (p.classList.contains("is-focused")) { this.closeFocus(); return; }
      if (this._pending) return;
      this.close();
    });

    // One delegated handler for every generated click target.
    p.addEventListener("click", (e) => {
      const copy = e.target.closest("[data-copy]");
      if (copy) { this._copy(copy.dataset.copy, "Copied"); return; }
      const copyEntry = e.target.closest("[data-copy-entry]");
      if (copyEntry) {
        const entry = this.entries[Number(copyEntry.dataset.copyEntry) - 1];
        if (entry) this._copy(this.entryMarkdown(entry), "Entry copied as Markdown");
        return;
      }
      const rerun = e.target.closest("[data-rerun-entry]");
      if (rerun) {
        const entry = this.entries[Number(rerun.dataset.rerunEntry) - 1];
        // Deliberately does NOT auto-send. Re-running an analysis is not
        // deterministic, and a button that silently spends money and produces
        // a different answer is worse than one that hands you the question.
        if (entry) { input.value = entry.prompt; this._autosize(input); input.focus(); }
        return;
      }
      const focus = e.target.closest("[data-focus]");
      if (focus) { this.openFocus(focus.dataset.focus); return; }
      if (e.target.closest("[data-unfocus]")) { this.closeFocus(); return; }
      const jump = e.target.closest("[data-jump]");
      if (jump) { this.jumpTo(jump.dataset.jump); return; }
      const notebook = e.target.closest("[data-notebook]");
      if (notebook) { this.openNotebook(notebook.dataset.notebook); return; }
      if (!e.target.closest("#assistant-notebooks, #assistant-notebooks-btn")) this.toggleNotebooks(false);
      // Any click that is not the meter or inside the index closes the index.
      if (!e.target.closest("#assistant-index, #assistant-meter")) this.toggleIndex(false);
      // Same contract for the Agent popover. It holds native <select>s, whose
      // platform dropdowns raise clicks that do NOT land inside the popover on
      // every browser — so the test is "did the click land on the pill or
      // inside the popover", never "did it land outside".
      if (!e.target.closest("#assistant-agent-pop, #assistant-agent")) this.toggleAgent(false);
    });

    // Registered BEFORE the first undock(), because ensureWired matches the
    // element against the registry to decide whether to attach drag and
    // resize. The selector is state-qualified, matching every other float-only
    // panel — and matching its entry in PANEL_INTERACTIONS
    // .FLOATING_ANALYSIS, which is what buys click-to-raise, the shared
    // z-order, default placement and the minimize rail.
    //
    // scope:"global", like the help and settings modals, because the Assistant
    // is reachable from Home as well as the viewer: a notebook must not be torn
    // down because the user went back to the dataset list mid-analysis.
    if (typeof PANEL_REGISTRY !== "undefined" &&
        typeof PANEL_REGISTRY.registerDynamic === "function") {
      PANEL_REGISTRY.registerDynamic({
        key: "assistant", title: "Assistant",
        selector: "#assistant-panel.pv-panel-floating",
        scope: "global", category: "floating-panel", presence: "dynamic",
        capabilities: { closeable: true, collapsible: false, draggable: true, resizable: true },
        sourceFiles: ["frontend/js/assistant.js", "frontend/css/assistant.css"],
        availability: "always; opened from the Assistant launcher or Cmd/Ctrl+J",
        notes: "One panel: a notebook of numbered entries, each holding its prompt, " +
               "a collapsible method drawer, everything published through publish_panel, " +
               "and a cost receipt. Approvals appear in a pinned bar above the composer.",
      });
    }

    this._ctl = DOCKABLE_PANELS.create({ key: "assistant", panel: p });
    return true;
  },

  _autosize(el) {
    el.style.height = "auto";
    el.style.height = Math.min(180, el.scrollHeight) + "px";
  },
};

//: The tag shown on a published section. Says what KIND of result it is, in
//: the same vocabulary the Tools panel uses for a plugin's outputs.
const ASSISTANT_KIND = {
  figure: "FIGURE",
  interactive_figure: "INTERACTIVE",
  markdown: "NOTE",
  table: "TABLE",
  metrics: "METRICS",
};

function asstCell(v) {
  if (v === null || v === undefined) return "—";
  if (typeof v === "number" && !Number.isInteger(v)) {
    return Math.abs(v) >= 1000 || Math.abs(v) < 0.001
      ? v.toExponential(2) : v.toFixed(3);
  }
  return String(v);
}

// The exported notebook's stylesheet. Deliberately NOT this app's tokens: the
// file is read outside PointillViz, on white, usually printed. Light ground and
// dark ink regardless of the theme the panel was in, a system stack rather than
// the app's webfonts (which the file does not carry), and a print block that
// keeps an entry from being split across a page break — which is what makes
// Ctrl/Cmd+P produce a usable PDF and is the whole reason this is HTML.
const EXPORT_NOTEBOOK_CSS = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body { margin: 0; padding: 32px 24px 64px; background: #fff; color: #16181d;
       font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
main, .x-head { max-width: 820px; margin: 0 auto; }
.x-head { border-bottom: 2px solid #16181d; padding-bottom: 12px; margin-bottom: 28px; }
.x-head h1 { margin: 0 0 6px; font-size: 22px; letter-spacing: -0.01em; }
.x-meta { margin: 2px 0; color: #5b6070; font-size: 12px;
          font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.x-missing { color: #8a5a00; background: #fff6e5; border: 1px solid #f0d9a8;
             border-radius: 8px; padding: 8px 10px; font-size: 13px; }
ol.asst-notebook { list-style: none; margin: 0; padding: 0; }
.asst-entry { padding: 20px 0; border-top: 1px solid #e4e6ee; }
.asst-entry:first-child { border-top: 0; }
.asst-gutter { display: none; }
.asst-prompt { background: #f4f5fa; border-left: 3px solid #17715a; border-radius: 8px;
               padding: 10px 14px; margin: 0 0 14px; font-weight: 500; }
.asst-prose { background: #fafbfd; border: 1px solid #e4e6ee; border-radius: 8px;
               padding: 10px 14px; margin: 10px 0; }
.asst-prose + .asst-prose { margin-top: -10px; border-top: 0;
                            border-top-left-radius: 0; border-top-right-radius: 0; }
.asst-prose code, code { background: #f4f5fa; border-radius: 4px; padding: 1px 5px;
                         font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9em; }
pre, .asst-code { background: #f7f8fb; border: 1px solid #e4e6ee; border-radius: 8px;
                  padding: 12px; overflow-x: auto; white-space: pre-wrap; word-break: break-word;
                  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; }
img { max-width: 100%; height: auto; border-radius: 8px; border: 1px solid #e4e6ee; }
figure { margin: 14px 0; }
table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: 13px; }
th, td { border: 1px solid #e4e6ee; padding: 6px 9px; text-align: left; }
th { background: #f4f5fa; font-weight: 600; }
.asst-metrics { display: flex; flex-wrap: wrap; gap: 10px; margin: 12px 0; padding: 0; list-style: none; }
.asst-metric { border: 1px solid #e4e6ee; border-radius: 8px; padding: 8px 12px; min-width: 120px; }
.asst-receipt { color: #5b6070; font-size: 12px; margin-top: 10px;
                font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
details { margin: 10px 0; }
summary { cursor: default; color: #5b6070; font-size: 12px; text-transform: uppercase;
          letter-spacing: 0.06em; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.asst-method-body, .asst-think-body { border-left: 2px solid #e4e6ee; padding-left: 12px; margin-top: 8px; }
.asst-tool { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
             font-size: 12px; color: #5b6070; padding: 2px 0; }
.asst-math.is-display { display: block; margin: 8px 0; overflow-x: auto; }
@media print {
  body { padding: 0; font-size: 11pt; }
  .asst-entry { break-inside: avoid; page-break-inside: avoid; }
  img, table, pre { break-inside: avoid; page-break-inside: avoid; }
  .x-head { break-after: avoid; }
}
`;

function asstEsc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Mathematics in model prose, matched on the ESCAPED text after fenced code
// and before every other rule: an `_` or `*` inside a formula stays TeX
// instead of becoming emphasis, a `|` in one cannot split a table row, and a
// `$` inside code stays code. The alternatives, in the order they are tried at
// each position: inline code (kept as it is), an escaped dollar (a literal
// `$`), $$…$$ and \[…\] (displayed), \(…\) and $…$ (inline). A single-dollar
// formula opens and closes on a non-space, stays on one line and is not
// followed by a digit, so "between $5 and $10" stays two prices.
const ASST_MATH_RE = /(`[^`\n]+`)|(\\\$)|\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$(?![\s$])((?:\\[\s\S]|[^$\\\n])*?[^\s\\$])\$(?!\d)/g;

function asstUnescape(s) {
  return String(s).replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

// One formula: KaTeX's rendering (frontend/vendor/katex) when it is loaded,
// its source in a code span when it is not. KaTeX keeps its defaults for trust
// — \href, \url and the HTML extensions stay off — and it escapes what it
// emits, so a formula can no more inject markup than the prose around it.
// maxSize caps \rule and spacing at 20em. The source rides along in data-tex,
// where the Markdown copy and the export read it back.
function asstMath(tex, display) {
  let body = null;
  if (typeof katex !== "undefined") {
    try {
      body = katex.renderToString(tex, { displayMode: display, throwOnError: false,
                                        strict: "ignore", maxSize: 20 });
    } catch (e) { body = null; }
  }
  if (body == null) body = `<code>${asstEsc(tex)}</code>`;
  return `<span class="asst-math${display ? " is-display" : ""}" data-tex="${asstEsc(tex)}">${body}</span>`;
}

// A formula in the exported file: MathML, which a browser draws without
// KaTeX's stylesheet and fonts, or its source between delimiters when KaTeX
// is not loaded.
function asstMathForExport(node) {
  const tex = node.getAttribute("data-tex") || "";
  const display = node.classList.contains("is-display");
  if (typeof katex !== "undefined") {
    try {
      node.innerHTML = katex.renderToString(tex, { displayMode: display, throwOnError: false,
                                                  strict: "ignore", maxSize: 20, output: "mathml" });
      return;
    } catch (e) { /* the source, below */ }
  }
  node.textContent = display ? `$$${tex}$$` : `$${tex}$`;
}

// The text of rendered prose with each formula given back as its source
// between delimiters: what the Markdown copy of an entry carries.
function asstProseText(node) {
  const copy = node.cloneNode(true);
  copy.querySelectorAll(".asst-math").forEach((m) => {
    const tex = m.getAttribute("data-tex") || "";
    m.replaceWith(m.classList.contains("is-display") ? `$$${tex}$$` : `$${tex}$`);
  });
  return copy.textContent;
}

// A deliberately small markdown subset: headings, bold, italic, inline and
// fenced code, links, bullet and numbered lists, block quotes, GFM tables,
// paragraphs, and LaTeX formulas (asstMath). Everything is ESCAPED FIRST and
// the patterns only ever reintroduce tags from this list, so model output
// cannot inject markup. A full parser would be a dependency, and this renders
// every shape the panels actually use.
function asstMd(src) {
  // U+0001 delimits the formula placeholders below, so none may come in.
  const text = asstEsc(String(src || "").replace(/\u0001/g, ""));
  const blocks = [];

  // Fenced code first, replaced by a placeholder, so nothing inside it is
  // treated as markdown. The placeholder is delimited by NULs, which the
  // escape pass above cannot produce and no model reply survives as text — a
  // bare space-digit-space token would let a line of prose that happened to
  // read " 3 " be swapped for a code block that did not exist.
  // The language tag is [\w.+-]* rather than [a-z]*, so ```Python, ```c++ and
  // ```objective-c are recognised as fences instead of leaking literal
  // backticks into the transcript.
  const fenced = text.replace(/```[\w.+-]*\r?\n([\s\S]*?)```/g, (_m, code) => {
    blocks.push(`<pre class="asst-code">${code.replace(/\r?\n$/, "")}</pre>`);
    return ` ${blocks.length - 1} `;
  });

  const inline = (s) => s
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

  // A GFM table is three shapes at once — a header row, a delimiter row of
  // dashes and colons, and any number of body rows — and is matched as a unit,
  // because the delimiter row is the only thing distinguishing a table from
  // three sentences that happen to contain pipes.
  const isDelim = (s) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(s);
  const cells = (s) => s.replace(/^\s*\|/, "").replace(/\|\s*$/, "")
                        .split("|").map(c => c.trim());

  // Formulas next, each replaced by a U+0001-delimited placeholder that no
  // line or inline rule can match, and rendered back in at the very end.
  const maths = [];
  const prepared = fenced.replace(ASST_MATH_RE, (m, code, dollar, dd, br, par, d) => {
    if (code) return m;
    if (dollar) return "&#36;";
    const tex = asstUnescape(dd ?? br ?? par ?? d).trim();
    if (!tex) return m;
    maths.push(asstMath(tex, dd != null || br != null));
    return `\u0001${maths.length - 1}\u0001`;
  });

  const lines = prepared.split("\n");
  const out = [];
  let list = null;                       // "ul" | "ol" | null
  let para = [];                         // consecutive prose lines -> ONE <p>
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  const closePara = () => {
    if (!para.length) return;
    out.push(`<p>${inline(para.join(" "))}</p>`);
    para = [];
  };
  const close = () => { closePara(); closeList(); };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd();

    const ph = line.match(/^ (\d+) $/);
    if (ph) { close(); out.push(blocks[Number(ph[1])]); continue; }

    if (!line.trim()) { close(); continue; }

    if (line.includes("|") && i + 1 < lines.length && isDelim(lines[i + 1])) {
      close();
      const head = cells(line);
      const align = cells(lines[i + 1]).map(
        d => d.endsWith(":") ? (d.startsWith(":") ? "center" : "right") : "left");
      const body = [];
      let j = i + 2;
      for (; j < lines.length && lines[j].includes("|") && lines[j].trim(); j++) {
        body.push(cells(lines[j]));
      }
      i = j - 1;
      const th = head.map((c, k) =>
        `<th style="text-align:${align[k] || "left"}">${inline(c)}</th>`).join("");
      const tr = body.map(row => `<tr>${
        row.map((c, k) => `<td style="text-align:${align[k] || "left"}">${inline(c)}</td>`)
           .join("")}</tr>`).join("");
      out.push(`<div class="pvt-table-wrap"><table class="pvt-table">` +
               `<thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table></div>`);
      continue;
    }

    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) { close(); const n = h[1].length + 2; out.push(`<h${n}>${inline(h[2])}</h${n}>`); continue; }

    const quote = line.match(/^\s*&gt;\s?(.*)$/);
    if (quote) { close(); out.push(`<blockquote>${inline(quote[1])}</blockquote>`); continue; }

    const ul = line.match(/^\s*[-*]\s+(.*)$/);
    if (ul) {
      closePara();
      if (list !== "ul") { closeList(); out.push("<ul>"); list = "ul"; }
      out.push(`<li>${inline(ul[1])}</li>`); continue;
    }

    const ol = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
    if (ol) {
      closePara();
      if (list !== "ol") {
        closeList();
        // Honour the first item's number. A list that resumes at 4 after a
        // figure must not restart at 1, which would silently renumber the
        // model's own cross-references ("as step 4 showed") into nonsense.
        const start = Number(ol[1]);
        out.push(start > 1 ? `<ol start="${start}">` : "<ol>");
        list = "ol";
      }
      out.push(`<li>${inline(ol[2])}</li>`); continue;
    }

    // Prose. Consecutive lines join into ONE paragraph: a model hard-wraps at
    // about eighty columns, and one <p> per line would put a paragraph gap
    // inside every sentence.
    closeList();
    para.push(line.trim());
  }
  close();
  return out.join("").replace(/\u0001(\d+)\u0001/g, (_m, i) => maths[Number(i)] || "");
}

document.addEventListener("DOMContentLoaded", () => ASSISTANT.init());
