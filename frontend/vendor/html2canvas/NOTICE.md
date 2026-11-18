# html2canvas — vendored copy

- **Version pinned:** 1.4.1
- **Source:** https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js
- **Upstream project:** https://html2canvas.hertzen.com / https://github.com/niklasvh/html2canvas
- **License:** MIT (see `LICENSE` in this directory, fetched from the
  upstream `v1.4.1` tag: https://raw.githubusercontent.com/niklasvh/html2canvas/v1.4.1/LICENSE)
- **SHA-256 of `html2canvas.min.js`:** `e87e550794322e574a1fda0c1549a3c70dae5a93d9113417a429016838eab8cb`

## Why this is vendored instead of loaded from a CDN

The rest of this project's third-party scripts (deck.gl, gsap, jsPDF, GSAP's
Flip/ScrollTrigger plugins) are already vendored as local files under
`frontend/vendor/` with no runtime CDN dependency — this follows the same
convention.

## What it's used for

`frontend/js/domcapture.js` (the Choose-a-View full-screen preview capture —
see `frontend/js/viewpreview.js`) uses html2canvas to rasterize the plain
DOM/CSS chrome of the Spatial Viewer and Sample Quality Control pages
(headers, sidebars, summary cards, borders, shadows, text). It is
deliberately NOT trusted for either the WebGL deck.gl canvas or the QC
page's 2D chart canvases — those are captured through this project's own
existing, already-validated canvas capture logic
(`VIEWER`/`SCREENSHOT` in `frontend/js/viewer.js` / `frontend/js/screenshot.js`)
and composited over html2canvas's output afterwards. See domcapture.js for
the exact composition order and the reasoning for not relying on
html2canvas's own canvas handling for those two element types.

To upgrade: replace `html2canvas.min.js` with a newer pinned release,
update the version number and SHA-256 above, and re-verify this file's
`LICENSE` still matches (MIT has not changed across releases).
