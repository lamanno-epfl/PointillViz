# Community tools in PointillViz

A **community tool** is a folder: a `plugin.json` manifest, an entry file
(`tool.py` or a native R `tool.R`) defining `run(ds, params)`, and the
`pixi.toml` and `pixi.lock` of the environment it runs in. PointillViz
generates the tool's form from the manifest and draws what it returns.

How to write one, in Python or R, check it against the gates and publish it
by pull request is the public registry's business:
[CONTRIBUTING.md](https://github.com/lamanno-epfl/pointillviz-registry/blob/main/CONTRIBUTING.md).
This file is the other half: how PointillViz installs, runs and removes tools.

## The SDK

Everything a tool touches — the dataset handle `ds`, the result contract, the
manifest and bundle rules, the gates, the runner and the pixi helpers — is
the **tool SDK**, the Python package `pointillviz_tool` published in the
registry. PointillViz vendors a byte copy of it in `sdk/pointillviz_tool/`,
and `sdk/VERSION` names the registry commit it came from. To update it:

```bash
scripts/sync_sdk.sh ../pointillviz-registry
```

`backend/__init__.py` puts `sdk/` on the path, and every tool's process gets
it on its `PYTHONPATH`, so a tool never depends on the SDK in its own
environment. The modules `backend/plugin_api.py`, `plugin_manifest.py`,
`plugin_bundle.py`, `plugin_validate.py`, `plugin_runner.py` and the rest
re-export the SDK's objects, so app code that imports from them gets the
SDK's own: `backend.plugin_api.PluginError` *is* `pointillviz_tool.PluginError`.
A tool imports `pointillviz_tool` itself: the app's own modules are not on its
path.

## Where tools live

One folder per installed tool, `plugins/<id>/` (or under
`$POINTILLVIZ_PLUGINS_DIR`). It holds the tool's files as published, its own
environment when it has one (`.pixi/`), and two files written at install time:

- `.pv_source.json`: `{source, installed_at, id, version, mode}`, where
  `source` is `{kind: "store", registry_url, id, url}` or
  `{kind: "upload", filename}`;
- `.pv_report.json`: the gates' report at install time.

There is no index: the folders are the list. A folder copied in by hand is a
tool too (`source.kind` is `"local"`); it runs without having passed the
gates, in its own environment if it has a `pixi.toml` (built on its first
run), otherwise in PointillViz's.

## Where a tool runs: the install mode

Every tool runs in a separate process. Which Python starts it is the tool's
install **mode**:

| Mode | When | The environment |
|---|---|---|
| `own` | the default for a tool with a `pixi.toml` | the tool's own, built by pixi from its `pixi.lock` inside `plugins/<id>/.pixi` |
| `shared` | chosen at install for a tool with a `pixi.toml` | PointillViz's own pixi environment, into which the tool's requirements were merged |
| `app` | a tool without a `pixi.toml` | PointillViz's environment as it is |

**Shared** installs edit PointillViz's `pixi.toml` and `pixi.lock` through
pixi: the tool's `[dependencies]`, `[pypi-dependencies]` and channels become a
feature `tool-<id>`, which joins the default environment, and `pixi install`
applies it. Those two files are part of PointillViz's repository, so git
shows them as changed while a tool is shared: uninstall the shared tools
before updating PointillViz with git, and install them again after. Shared
installs are offered only when PointillViz runs inside that environment
(`pixi run serve`); otherwise the store says why. Before a shared
install, `/api/plugins/install/check` solves the change on a copy and reports
it as **inconsistent** when the solve fails or a package PointillViz already
has would change or be removed. A tool that only adds packages is
consistent, whatever their versions.

**GPU.** A tool whose manifest has `"gpu": "optional"` or `"required"` can be
run on the GPU. A GPU run uses the tool's pixi environment named `gpu` when it
declares one (built at install time on a machine with a GPU), else
`default`. A CPU run sets `CUDA_VISIBLE_DEVICES=""`, so no library can find a
GPU. The tool sees the device as `ds.device` (`"cpu"` or `"cuda"`).

There is **no time or memory limit**. A run lasts until it finishes or is
cancelled; a cancel kills the run's whole process group, so anything the tool
started goes too.

## Installing

An install is a background job, one at a time:

1. **Download.** From the store: the bundle named in the registry's
   `index.json`, which must match the sha256 published there. From a file:
   the `.pvtool` the user chose. A bundle whose manifest id is not the id that
   was asked for is refused.
2. **Swap.** The bundle is unpacked as `plugins/.<id>.incoming`; an installed
   version is moved aside to `plugins/.<id>.retired`, and the new one takes its
   place. Folders whose names start with a dot are never listed.
3. **Environment.** Built where the tool will stay (a pixi environment cannot
   be moved): its own, or the shared one.
4. **Gates.** The SDK's gates run through the launcher the tool will run with,
   on the CPU, on a synthetic dataset.
5. **Done.** The sidecars are written and the retired version is deleted. A
   version that replaces a shared one in another mode takes the shared one's
   requirements out of PointillViz's environment.

Any failure deletes the new version and puts the retired one back exactly as
it was, its environment included, and for a shared install restores
PointillViz's environment; the job reports `{code, message}`, plus the gates'
report when they refused the tool. The new version carries a
`.pv_installing` file until step 5, so an install cut short by a stopped
server is undone the same way when the server starts again.

**Uninstalling** deletes the tool's folder, and its own environment with it.
For a tool installed into PointillViz's environment, its feature
`tool-<id>` is removed from `pixi.toml` and `pixi install` runs again, even
when the server runs outside that environment (without pixi, the uninstall is
refused rather than leaving the requirements behind).

## HTTP API

Routes in `backend/serve.py`, all JSON. A refusal is
`{status: "error", code, message}`: 404 when the thing asked for does not
exist, 400 otherwise.

The POST routes answer only the viewer's own page: another site's page gets a
403 and no CORS header. Install, install check and uninstall, which put code
on this computer, also answer only on it: the request must come from a
loopback address and name loopback in its `Host` (which stops DNS
rebinding), as the Assistant's routes do. Run, cancel and validate work from
any address the viewer is opened at, as its other analyses do.

| Route | Body | Reply |
|---|---|---|
| `GET /api/plugins?dataset=` | | `{plugins: [manifest + installed_at, source, mode, language, gpu, has_preview, available, reason], registry_url}` |
| `GET /api/plugins/system` | | `{gpu, gpu_name, pixi, pixi_version, shared_available, shared_reason, platform}` |
| `GET /api/plugins/store` | `?fresh=1` reads the index now, past its five-minute cache | `{status, registry_url, tools: [index entry + installed_version], placeholders}` |
| `GET /api/plugins/store/readme?id=` | | `{status, readme}` (at most 200 kB) |
| `GET /api/plugins/store/preview?id=` | | a store tool's `preview.svg`, fetched and cached by the host, under the same CSP and limits as an installed tool's |
| `GET /api/plugins/source?id=` | | `{status, manifest, files: [{name, code, truncated}]}` of an installed tool |
| `GET /api/plugins/preview?id=` | | an installed tool's `preview.svg`, under a locked-down CSP |
| `POST /api/plugins/install/check` | `{source: {id} \| {bundle_b64, filename}, mode: "shared"}` | `{status, consistent, changes: [{name, before, after}], error}` |
| `POST /api/plugins/install` | `{source: {id} \| {bundle_b64, filename}, mode: "own" \| "shared"}` | `{status, job}` |
| `GET /api/plugins/jobs?id=` | | `{id, status: "running" \| "done" \| "error", stage: "download" \| "environment" \| "gates" \| "done", log, manifest?, report?, mode?, error?: {code, message}}`; `mode`, once done, is where the tool runs |
| `POST /api/plugins/uninstall` | `{id}` | `{status}` |
| `POST /api/plugins/run` | `{dataset, plugin_id, params, subset?, section_filter?, atlas_composition?, selection_geometry?, sweep?, device?: "cpu" \| "gpu", run_id?}` | `{status, result, logs, seconds, tool_seconds, composition?, subset_size?}` |
| `POST /api/plugins/cancel` | `{run_id}` | `{status, cancelled}` |
| `POST /api/plugins/validate` | `{id}` | `{status, report}`: the gates again, where the tool runs |

`mode` defaults to `"own"` and `device` to `"cpu"`; a tool without a
`pixi.toml` is installed in mode `app` whatever was asked. A run's `run_id`
is chosen by the caller, and is what `cancel` stops it by. The viewer leaves
out of `params` the parameters its form hides (`show_when`, in the registry's
CONTRIBUTING.md), and the host gives `run()` their default, or `None`. A
cancelled run answers with the code `cancelled`. The Assistant runs tools
through the same driver, on the CPU; Stop and the end of its session cancel
the runs it started.

On an atlas, `subset` and `section_filter` are positions in
`atlas_composition`, the sections the viewer shows at its level of detail. The
tool reads every row of those sections: the subset moves to the same cells, and
`selection_geometry` (the selection's outline in viewer coordinates,
`{kind: "polygon", points}`) adds the cells inside it the viewer did not draw.
The reply's `composition` (`[{section_id, count}]`) is what the tool read, the
index space of its per-cell arrays, and `subset_size` the cells of the subset
there; the viewer shows each drawn cell its own value. In the tool, `ds.n_cells`
and `ds.sections[i]["n_cells"]` count the rows read, and `ds.knn`'s cache file is
named by them.

## Configuration

| Variable | Meaning |
|---|---|
| `POINTILLVIZ_REGISTRY_URL` | The store's index: an http(s) URL or a local path (an `index.json`, or a folder holding one). URLs in the index may be relative to it. Default: `https://raw.githubusercontent.com/lamanno-epfl/pointillviz-registry/main/index.json`. The index is re-read at most every 5 minutes. |
| `POINTILLVIZ_PLUGINS_DIR` | Where installed tools live. Default: `plugins/`. |
| `POINTILLVIZ_PIXI` | The pixi binary. Default: `pixi` on `PATH`, then `~/.pixi/bin/pixi`. |
