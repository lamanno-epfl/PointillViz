# KaTeX — vendored copy

- **Version pinned:** 0.19.1
- **Source:** the npm package `katex@0.19.1`
  (https://registry.npmjs.org/katex/-/katex-0.19.1.tgz, integrity
  `sha512-jG8uKntjSEcm2EpQOh0XturpPuuC9r3Sq5HLHdsFdWZT27E672SF19QEi+of0/YeOy15lDgRhKvr5614uRrEfA==`),
  files taken from its `dist/` folder unchanged
- **Upstream project:** https://katex.org / https://github.com/KaTeX/KaTeX
- **License:** MIT (see `LICENSE` in this directory, the package's own copy)
- **SHA-256 of `katex.min.js`:** `fa140498b8cfc8302cbe5e7cb1bdbc1f952bc38b3fa258ede09e73edbf9a74bc`
- **SHA-256 of `katex.min.css`:** `00e0b094171b07f58422075f469b4feac2b2f7bce1aeec943c08da4d697f4dcf`

Only the `.woff2` fonts are kept. `katex.min.css` lists each font as woff2,
then woff, then ttf, and a browser stops at the first format it supports, so
the other two are never requested.

## Why this is vendored instead of loaded from a CDN

PointillViz runs on the user's own machine and loads its third-party scripts
from `frontend/vendor/`, with no runtime CDN dependency; this follows the same
convention.

## What it's used for

`frontend/js/assistant.js` (`asstMath`, called from `asstMd`) renders the
LaTeX in the Assistant's chat and markdown panels: `$…$` and `\(…\)` inline,
`$$…$$` and `\[…\]` displayed. It runs with KaTeX's defaults for trust
(`\href`, `\url` and the HTML extensions stay disabled), so model output cannot
add links or markup through a formula. The notebook export turns each formula
into MathML, which browsers draw without these fonts.

To upgrade: replace `katex.min.js`, `katex.min.css` and `fonts/*.woff2` with
the same files from a newer pinned release, update the version, integrity and
SHA-256 values above, and re-check `LICENSE`.
