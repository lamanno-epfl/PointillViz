# three.js — vendored copy

- **Version pinned:** r128 (npm `three@0.128.0`)
- **Source:** `build/three.min.js` from the npm tarball `three-0.128.0.tgz`
  (`npm pack three@0.128.0`)
- **Upstream project:** https://threejs.org / https://github.com/mrdoob/three.js
- **License:** MIT (see `LICENSE` in this directory, taken from the same tarball)
- **SHA-256 of `three.min.js`:** `9274bbcec8d96168626c732b5d31c775aa8cfb7eaa0599bec0c175908a2c1ce2`

## Why this is vendored instead of loaded from a CDN

Every other third-party script in this project (deck.gl, GSAP, jsPDF,
html2canvas) is a local file under `frontend/vendor/` with no runtime CDN
dependency; this follows the same convention.

## What it's used for

The home page's Showcase surface (`frontend/js/plinthScene.js`, driven by
`frontend/js/specimen.js`) draws the selected dataset as a lit object: a glass
slide, a point cloud or a tray of slides. Only the UMD global `THREE` is used,
with custom shaders; nothing else in the app depends on it.

r128 is pinned because the scene was designed and verified against it
(`renderer.outputEncoding = THREE.LinearEncoding`, the r128 `SpotLight` and
`WebGLRenderer` behaviour its shaders are tuned around). Upgrading past r151
changes colour management defaults and would need the palette-exactness check
in `tests/plinth_browser_test.cjs` re-run.

To upgrade: replace `three.min.js` with a newer pinned build, update the
version and SHA-256 above, re-check `LICENSE`, and re-run the browser test.
