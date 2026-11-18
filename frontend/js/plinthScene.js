/* ==========================================================================
   plinthScene.js — the room the home Showcase photographs a specimen in
   --------------------------------------------------------------------------
   One lamp, one bed, one object, one baked shadow (three.js r128, vendored).
   No shadow maps, no render targets, no reflections.

   The object is a glass slide carrying the tissue decal (2D), a free-standing
   point cloud at its real z (3D), or a tray of identical slides (atlas). Data
   marks — decals and points — are UNLIT: their shaders output the recorded
   palette colour and the renderer keeps LinearEncoding output, so a texel of
   #E6194B reaches the screen as #E6194B. The lamp only ever lights chrome
   (bed, glass, tray), each in its own shader.

   A slide stands SLIDE_LIFT above the bed on nothing at all: whatever held it
   up would lie under the section, and under a section that covers its slide
   only in part — a spot array, a ring of tissue — a support is two grey
   blocks showing through the specimen.

   Every object turns on a slow turntable, so the camera fit reserves the
   cylinder it sweeps rather than its box: the specimen never breathes as it
   turns, and its widest moment fills the surface.

   Built objects are cached (at most MAX_OBJECTS; the least recently shown is
   disposed, textures included) so stepping back to a specimen is instant
   without letting GPU memory grow with every dataset a visitor passes.
   ========================================================================== */
(function () {
  "use strict";

  const MM = 1 / 80;                    // scene unit = 80 mm of "museum" space
  const DEG = Math.PI / 180;
  const SLIDE_LIFT = 6 * MM, GLASS_T = 0.012, TRAY_GLASS_T = 0.007, TRAY_LIFT = 3 * MM;
  const SLIDE_MARGIN = .020;            // glass border around a 2D section
  const CAM_AZ = 16 * DEG;              // three-quarter
  const LIGHT_AZ = CAM_AZ + 205 * DEG;  // above-left, behind: shadows fall down-right
  const LIGHT_EL = 50 * DEG, LIGHT_DIST = 3.4;
  const MAX_OBJECTS = 6;
  const MISSING_RGB = [140, 148, 158];  // backend.thumbnail MISSING_RGBA

  /* The two looks. The room colours (far/clear) must equal the surface's CSS
     background in home.css, so the frame before the first render is seamless.
     far = the bed outside the pool, near = the bed at the centre of the pool
     (bed albedo × the lamp); spread/pow shape the pool's falloff. */
  const LOOKS = {
    dark: { far: '#07080b', near: '#574e41', spread: 1.12, pow: 1.35, plateLift: -.28,
            spot: '#FFF1DC', spotI: 2.2, angle: .42, pen: .6, shadow: '#000000', shadowA: .68,
            glass: '#D8E4EC', glassA: .034, edge: '#9FDCC3', edgeA: .40, clear: '#07080b', ink: '#EFE6D2', inkA: .62 },
    light: { far: '#c6bead', near: '#e6e0d3', spread: 1.6, pow: 1.1, plateLift: -.02,
             spot: '#FFFFFF', spotI: 1.1, angle: .62, pen: .9, shadow: '#2A2417', shadowA: .30,
             glass: '#FFFFFF', glassA: .13, edge: '#4F9F82', edgeA: .34, clear: '#c6bead', ink: '#2A2417', inkA: .62 }
  };
  const C = (h) => new THREE.Color(h);
  const lerpC = (a, b, t) => C(a).lerp(C(b), t);
  const lerp = (a, b, t) => a + (b - a) * t;

  const PREMUL = { transparent: true, depthWrite: false, blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor };

  const S = {
    ok: false, renderer: null, scene: null, camera: null, bed: null, spot: null,
    look: null, mix: 0, cache: new Map(), live: new Set(), fitState: null, W: 1, H: 1, maxAniso: 1,
    raycaster: null, pool: null, cssVars: null,
    // THE PORTAL (at rest: specimen.js keeps view.portal at 0). Raised, it makes the bed keep only its lamplight —
    // the dark floor beyond the pool turns transparent (premultiplied over the surface's own room
    // colour, which equals `far`, so nothing changes but what stands behind the canvas) and the clear
    // colour's alpha goes with it; the object's cells scatter (st.scatter on the object).
    bedAlpha: { value: 0 }, clearAlpha: 1,
  };

  function init(canvas) {
    if (typeof THREE === 'undefined') return false;
    try {
      const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
      if (!gl) return false;
      S.renderer = new THREE.WebGLRenderer({ canvas, context: gl, alpha: true, antialias: true, premultipliedAlpha: true });
    } catch (e) { return false; }
    const r = S.renderer;
    // Headless test browsers render on the CPU; one device pixel keeps them fast.
    r.setPixelRatio(navigator.webdriver ? 1 : Math.min(window.devicePixelRatio || 1, 2));
    r.outputEncoding = THREE.LinearEncoding;
    r.sortObjects = true;
    S.maxAniso = navigator.webdriver ? 2 : Math.min(8, r.capabilities.getMaxAnisotropy());
    S.scene = new THREE.Scene();
    S.camera = new THREE.PerspectiveCamera(24, 1, 0.02, 400);
    S.raycaster = new THREE.Raycaster();

    S.pool = { uFar: { value: new THREE.Color() }, uNear: { value: new THREE.Color() }, uCenter: { value: new THREE.Vector2(0, 0) },
      uRadius: { value: new THREE.Vector2(.9, .72) }, uSpread: { value: 1 }, uPow: { value: 1.55 }, uLight: { value: 1 } };
    // 160 units wide so that, from this low camera, its far edge is never in frame.
    S.bed = new THREE.Mesh(new THREE.PlaneGeometry(160, 160), matteMaterial(0, 1, true, true));
    S.bed.rotation.x = -Math.PI / 2; S.bed.renderOrder = 0;
    S.scene.add(S.bed);

    // The spotlight object only drives the glass shading; the bed is lit by
    // an analytic pool (see MATTE_FS) because r128's non-physical spot cone
    // washes the whole frame to a flat grey.
    S.spot = new THREE.SpotLight(0xFFF1DC, 2.2, 0, .42, .6, 2);
    S.spot.position.set(Math.sin(LIGHT_AZ) * Math.cos(LIGHT_EL) * LIGHT_DIST, Math.sin(LIGHT_EL) * LIGHT_DIST, Math.cos(LIGHT_AZ) * Math.cos(LIGHT_EL) * LIGHT_DIST);
    S.spot.target.position.set(0.05, 0, 0.08);
    S.scene.add(S.spot, S.spot.target);
    S.ok = true;
    applyLook(0, 1);
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault(); S.ok = false;
      document.dispatchEvent(new CustomEvent('plinth:contextlost'));
    });
    return true;
  }

  /* ---------- look (theme) ---------- */
  function applyLook(mix, light) {
    S.mix = mix;
    const d = LOOKS.dark, l = LOOKS.light, t = mix;
    const L = S.look = {};
    for (const k of Object.keys(d)) L[k] = typeof d[k] === 'number' ? lerp(d[k], l[k], t) : lerpC(d[k], l[k], t);
    if (!S.ok) return;
    S.renderer.setClearColor(L.clear, S.clearAlpha);
    S.pool.uFar.value.copy(L.far); S.pool.uNear.value.copy(L.near); S.pool.uSpread.value = L.spread; S.pool.uPow.value = L.pow;
    if (light != null) S.pool.uLight.value = light;
    S.spot.color.copy(L.spot); S.spot.angle = L.angle; S.spot.penumbra = L.pen;
    S.spot.intensity = L.spotI * (light == null ? 1 : light);
    for (const o of S.cache.values()) o.syncLook(L);
  }

  /* ---------- shaders ---------- */
  const GLASS_VS = `
    attribute float aIndex; attribute float aEdge;
    uniform float uLiftIndex; uniform float uLift;
    varying vec3 vN; varying vec3 vW; varying float vEdge;
    void main(){
      vec3 p = position; if (abs(aIndex - uLiftIndex) < .5) p.y += uLift;
      vec4 w = modelMatrix * vec4(p, 1.); vW = w.xyz; vN = normalize(mat3(modelMatrix) * normal); vEdge = aEdge;
      gl_Position = projectionMatrix * viewMatrix * w;
    }`;
  const GLASS_FS = `
    uniform vec3 uFace; uniform vec3 uEdge; uniform vec3 uSpot; uniform vec3 uSpotPos; uniform vec3 uSpotDir;
    uniform float uFaceA; uniform float uEdgeA; uniform float uOpacity; uniform float uCosO; uniform float uCosI; uniform float uLight;
    varying vec3 vN; varying vec3 vW; varying float vEdge;
    void main(){
      vec3 N = normalize(vN); vec3 L = normalize(uSpotPos - vW); vec3 V = normalize(cameraPosition - vW);
      float cone = smoothstep(uCosO, uCosI, dot(-L, normalize(uSpotDir))) * uLight;
      float lit = .22 + .78 * cone;
      vec3 H = normalize(L + V);
      float spec = pow(max(dot(N, H), 0.), 600.) * cone;
      float fres = pow(1. - abs(dot(N, V)), 4.);
      vec3 col; float a;
      if (vEdge > .5) {
        float facing = max(dot(N, L), 0.);
        col = uEdge * (.62 + .9 * lit * (.35 + .65 * facing)) + uSpot * spec * .6;
        a = uEdgeA * (1.1 + 1.1 * lit);
      } else {
        /* The face is a window, not a backing card: a thin tint, a tight glint
           and a fresnel rim. A broad face wash or a wide specular lobe greys the
           tissue decal drawn on top of it — which is the whole specimen. */
        col = uFace * (.5 + .5 * lit) + uSpot * spec;
        a = uFaceA * (.4 + .6 * lit) + spec * .34 + fres * .24;
      }
      a = clamp(a, 0., 1.) * uOpacity;
      gl_FragColor = vec4(min(col, vec3(1.)) * a, a);
    }`;
  const DECAL_VS = `
    attribute float aIndex; uniform float uLiftIndex; uniform float uLift; varying vec2 vUv;
    void main(){ vec3 p = position; if (abs(aIndex - uLiftIndex) < .5) p.y += uLift; vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.); }`;
  /* uScatter (the portal's, at rest at 0): the tissue disperses grain by grain — each cell of a fine
     grid goes at its own threshold, so the decal does not fade but breaks up. */
  const DECAL_FS = `
    uniform sampler2D uMap; uniform float uOpacity; uniform float uScatter; varying vec2 vUv;
    void main(){
      if (uScatter > 0.) { float n = fract(sin(dot(floor(vUv * vec2(420., 300.)), vec2(12.9898, 78.233))) * 43758.5453); if (n < uScatter * 1.04) discard; }
      vec4 t = texture2D(uMap, vUv); gl_FragColor = vec4(t.rgb, t.a) * uOpacity; }`;
  const SHADOW_VS = `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }`;
  const SHADOW_FS = `
    uniform sampler2D uSoft; uniform sampler2D uCrisp; uniform float uMix; uniform float uOpacity; uniform float uUseA; uniform vec3 uColor; varying vec2 vUv;
    void main(){
      vec4 s = texture2D(uSoft, vUv), c = texture2D(uCrisp, vUv);
      float a = mix(mix(s.r, s.a, uUseA), mix(c.r, c.a, uUseA), uMix) * uOpacity;
      gl_FragColor = vec4(uColor * a, a); }`;
  /* uScatter (the portal's, at rest at 0): the cloud comes apart — every cell leaves along its own
     ray from the object's centre, jittered, at its own speed, rising a little as it goes, and fades
     once it is well on its way; the object's turn carries the whole drifting cloud. In reverse the
     cells come home. */
  const POINTS_VS = `
    attribute vec3 aColor; attribute float aZ;
    uniform float uSize; uniform float uRef; uniform float uReveal; uniform float uScatter; uniform vec3 uCentre; uniform float uRadius;
    varying vec3 vColor; varying float vReveal;
    void main(){
      vec3 p = position;
      float fade = 1.;
      if (uScatter > 0.) {
        float h = fract(sin(dot(position, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
        float h2 = fract(h * 91.7 + .37), h3 = fract(h * 7.31 + .11);
        vec3 dir = normalize(position - uCentre + (vec3(h2, h3, h) - .5) * .35 * uRadius);
        float s = uScatter * (.55 + .9 * h);
        p += dir * s * uRadius + vec3(0., s * s * uRadius * .35, 0.);
        fade = 1. - smoothstep(.3, .85, uScatter * (.8 + .4 * h));
      }
      vec4 mv = modelViewMatrix * vec4(p, 1.);
      gl_Position = projectionMatrix * mv;
      gl_PointSize = uSize * clamp(uRef / -mv.z, .9, 1.15) * (1. - .45 * uScatter);
      vColor = aColor; vReveal = smoothstep(aZ - .06, aZ + .002, uReveal * 1.06) * fade;
    }`;
  const POINTS_FS = `
    uniform float uOpacity; varying vec3 vColor; varying float vReveal;
    void main(){
      vec2 c = gl_PointCoord - .5; float r = length(c);
      float shape = 1. - smoothstep(.30, .5, r);
      if (shape < .3 || vReveal < .02) discard;
      gl_FragColor = vec4(vColor, min(1., shape * 1.25) * vReveal * uOpacity);
    }`;

  /* The bed and the matte surface on it (the tray plate) share one
     elliptical pool of lamplight, computed in world xz. It is chrome: data marks
     never pass through this shader. */
  const MATTE_VS = `
    varying vec3 vW; varying vec3 vN;
    void main(){ vec4 w = modelMatrix * vec4(position, 1.); vW = w.xyz; vN = normalize(mat3(modelMatrix) * normal);
      gl_Position = projectionMatrix * viewMatrix * w; }`;
  /* Premultiplied output. uBedAlpha (the bed only; the portal's, at rest at 0): the surface keeps
     exactly its lamplight — alpha = the pool — and what the canvas no longer covers is the room
     colour `far` the surface itself is painted in, so composited over the surface the bed looks as
     it always did (c − far·(1 − a) over far = c), while anything standing behind the canvas shows
     through the dark. */
  const MATTE_FS = `
    uniform vec3 uFar; uniform vec3 uNear; uniform vec2 uCenter; uniform vec2 uRadius; uniform float uSpread; uniform float uPow; uniform float uLight;
    uniform float uLift; uniform float uSide; uniform float uOpacity; uniform float uBedAlpha;
    varying vec3 vW; varying vec3 vN;
    void main(){
      float r = length((vW.xz - uCenter) / (uRadius * uSpread));
      float pool = pow(1. - smoothstep(0., 1., r), uPow) * uLight;
      vec3 c = mix(uFar, uNear, pool);
      c = c * (1. + uLift) + uLift * .03 * (.4 + pool);
      c *= mix(uSide, 1., max(vN.y, 0.));
      c += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - .5) / 255.;
      float a = mix(1., clamp(pool, 0., 1.), uBedAlpha);
      vec3 pc = max(clamp(c, 0., 1.) - uFar * (1. - a), 0.);
      gl_FragColor = vec4(pc, a) * uOpacity;
    }`;
  function matteMaterial(lift, side, opaque, bed) {
    const u = Object.assign({}, S.pool, { uLift: { value: lift }, uSide: { value: side }, uOpacity: { value: 1 }, uBedAlpha: bed ? S.bedAlpha : { value: 0 } });
    return new THREE.ShaderMaterial({ uniforms: u, vertexShader: MATTE_VS, fragmentShader: MATTE_FS, transparent: true, depthWrite: true,
      blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor });
  }

  function spotUniforms() {
    return { uSpot: { value: new THREE.Color() }, uSpotPos: { value: S.spot.position.clone() },
      uSpotDir: { value: S.spot.target.position.clone().sub(S.spot.position).normalize() },
      uCosO: { value: Math.cos(.42) }, uCosI: { value: Math.cos(.42 * .4) }, uLight: { value: 1 } };
  }
  function syncSpotUniforms(u, light) {
    u.uSpot.value.copy(S.look.spot);
    u.uCosO.value = Math.cos(S.look.angle); u.uCosI.value = Math.cos(S.look.angle * (1 - S.look.pen));
    u.uLight.value = light;
  }

  /* One merged glass geometry: slides = [{x, z, w, d, y, t, i}] (centre x/z, bottom y). */
  function glassGeometry(slides) {
    const pos = [], nor = [], idx = [], edge = [];
    const quad = (a, b, c, d, n, i, e) => {
      for (const v of [a, b, c, a, c, d]) { pos.push(v[0], v[1], v[2]); nor.push(n[0], n[1], n[2]); idx.push(i); edge.push(e); }
    };
    for (const s of slides) {
      const x0 = s.x - s.w / 2, x1 = s.x + s.w / 2, z0 = s.z - s.d / 2, z1 = s.z + s.d / 2, y0 = s.y, y1 = s.y + s.t;
      quad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0], s.i, 0);     // top
      quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0], s.i, 0);    // bottom
      quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1], s.i, 1);     // front edge
      quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1], s.i, 1);    // back edge
      quad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0], s.i, 1);     // right edge
      quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0], s.i, 1);    // left edge
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    g.setAttribute('aIndex', new THREE.Float32BufferAttribute(idx, 1));
    g.setAttribute('aEdge', new THREE.Float32BufferAttribute(edge, 1));
    return g;
  }
  function glassMesh(slides) {
    const u = Object.assign(spotUniforms(), { uFace: { value: new THREE.Color() }, uEdge: { value: new THREE.Color() },
      uFaceA: { value: .12 }, uEdgeA: { value: .3 }, uOpacity: { value: 1 }, uLiftIndex: { value: -1 }, uLift: { value: 0 } });
    const m = new THREE.Mesh(glassGeometry(slides), new THREE.ShaderMaterial(Object.assign({ uniforms: u, vertexShader: GLASS_VS, fragmentShader: GLASS_FS, side: THREE.DoubleSide }, PREMUL)));
    m.renderOrder = 3;
    return m;
  }
  /* Merged quads: quads = [{x0, z0, x1, z1, y, uv:[u0,v0,u1,v1] (image space, top-left origin), i}] */
  function quadGeometry(quads) {
    const pos = [], uv = [], idx = [];
    for (const q of quads) {
      const a = [q.x0, q.y, q.z0], b = [q.x1, q.y, q.z0], c = [q.x1, q.y, q.z1], d = [q.x0, q.y, q.z1];
      const ua = [q.uv[0], 1 - q.uv[1]], ub = [q.uv[2], 1 - q.uv[1]], uc = [q.uv[2], 1 - q.uv[3]], ud = [q.uv[0], 1 - q.uv[3]];
      const V = [a, d, c, a, c, b], U = [ua, ud, uc, ua, uc, ub];
      for (let k = 0; k < 6; k++) { pos.push(...V[k]); uv.push(...U[k]); idx.push(q.i); }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setAttribute('aIndex', new THREE.Float32BufferAttribute(idx, 1));
    return g;
  }
  function decalMesh(tex, quads) {
    const u = { uMap: { value: tex }, uOpacity: { value: 1 }, uLiftIndex: { value: -1 }, uLift: { value: 0 }, uScatter: { value: 0 } };
    const m = new THREE.Mesh(quadGeometry(quads), new THREE.ShaderMaterial(Object.assign({ uniforms: u, vertexShader: DECAL_VS, fragmentShader: DECAL_FS, side: THREE.DoubleSide }, PREMUL)));
    m.renderOrder = 4;
    return m;
  }
  function shadowUniforms(soft, crisp, useAlpha) {
    return { uSoft: { value: soft }, uCrisp: { value: crisp || soft }, uMix: { value: 1 }, uOpacity: { value: .68 },
      uUseA: { value: useAlpha ? 1 : 0 }, uColor: { value: new THREE.Color(0, 0, 0) } };
  }
  function shadowMesh(soft, crisp, w, d) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.ShaderMaterial(Object.assign({ uniforms: shadowUniforms(soft, crisp), vertexShader: SHADOW_VS, fragmentShader: SHADOW_FS }, PREMUL)));
    m.rotation.x = -Math.PI / 2; m.renderOrder = 1;
    return m;
  }
  /* One shadow sheet for many quads (the tray's slides), lying flat on y = 0. */
  function shadowQuadMesh(tex, quads, useAlpha) {
    const m = new THREE.Mesh(quadGeometry(quads), new THREE.ShaderMaterial(Object.assign({ uniforms: shadowUniforms(tex, tex, useAlpha), vertexShader: SHADOW_VS, fragmentShader: SHADOW_FS }, PREMUL)));
    m.renderOrder = 1;
    return m;
  }
  function softRectTexture(aspect) {
    // analytic soft box (canvas filter:blur is not reliable everywhere and stair-stepped)
    const W = 128, H = Math.max(24, Math.round(128 * aspect)), data = new Uint8Array(W * H * 4);
    const ss = (e0, e1, x) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
      const u = Math.min(i + .5, W - i - .5) / W, v = Math.min(j + .5, H - j - .5) / H;
      const a = ss(0, .16, u) * ss(0, .16, v), k = (j * W + i) * 4;
      data[k] = data[k + 1] = data[k + 2] = Math.round(a * 255); data[k + 3] = 255;
    }
    const t = new THREE.DataTexture(data, W, H, THREE.RGBAFormat); t.minFilter = t.magFilter = THREE.LinearFilter; t.needsUpdate = true; return t;
  }
  function captionTexture(text) {
    const c = document.createElement('canvas'); c.width = 768; c.height = 64;
    const t = new THREE.CanvasTexture(c); t.minFilter = THREE.LinearMipmapLinearFilter; t.anisotropy = S.maxAniso;
    t.premultiplyAlpha = true;
    const draw = () => {
      const g = c.getContext('2d'); g.clearRect(0, 0, c.width, c.height); g.fillStyle = '#fff';
      g.font = "500 40px 'JetBrains Mono', ui-monospace, monospace"; g.textBaseline = 'middle';
      g.fillText(text.split('').join(String.fromCharCode(8202)), 4, 34); t.needsUpdate = true;
    };
    draw();
    if (document.fonts) document.fonts.ready.then(() => { draw(); document.dispatchEvent(new CustomEvent('plinth:dirty')); });
    return t;
  }
  function inkMaterial(map) {
    const u = { uMap: { value: map || null }, uColor: { value: new THREE.Color() }, uOpacity: { value: 1 }, uUseMap: { value: map ? 1 : 0 } };
    return new THREE.ShaderMaterial(Object.assign({ uniforms: u,
      vertexShader: SHADOW_VS,
      fragmentShader: `uniform sampler2D uMap; uniform vec3 uColor; uniform float uOpacity; uniform float uUseMap; varying vec2 vUv;
        void main(){ float a = (uUseMap > .5 ? texture2D(uMap, vUv).a : 1.) * uOpacity; gl_FragColor = vec4(uColor * a, a); }` }, PREMUL));
  }

  function lightOffset(h) {   // shadow displacement on the bed for an object h above it
    const dir = new THREE.Vector3(-S.spot.position.x, 0, -S.spot.position.z).normalize();
    return dir.multiplyScalar(h * Math.tan(40 * DEG));
  }

  /* ---------- objects ---------- */
  function base(kind, desc) {
    const root = new THREE.Group(), lift = new THREE.Group(), spin = new THREE.Group();
    root.add(lift); lift.add(spin);
    return { kind, name: desc.name, key: desc.key, desc, root, lift, spin, fitPoints: [], objectPoints: [], n_drawn: 0,
      shadows: [], inks: [], spinHolders: [], shared: [], own: [],
      st: { op: 1, y: 0, p: 1, reveal: 1, hoverLift: 0, scatter: 0 }, angle: 0, hover: -1, used: 0,
      apply() {}, syncLook() {} };
  }
  /* A group that turns with the object about the object's centre while sitting at
     a fixed world offset (the light's throw): world = offset + R(angle) * local,
     so a baked silhouette turns in place instead of orbiting the offset point. */
  function spinHolder(o, x, y, z) {
    const g = new THREE.Group(); g.position.set(x, y, z); o.spinHolders.push(g); return g;
  }
  /* Every object turns, so the fit is the cylinder it sweeps, not its box. */
  function ringPoints(o, R, ys) {
    for (let k = 0; k < 24; k++) { const a = k / 24 * Math.PI * 2, x = Math.cos(a) * R, z = Math.sin(a) * R;
      for (const y of ys) o.fitPoints.push(new THREE.Vector3(x, y, z)); }
  }
  function turn(o) { o.spin.rotation.y = o.angle; for (const h of o.spinHolders) h.rotation.y = o.angle; }

  function applyShadows(o, st) {
    const p = st.p;
    const scale = 1.22 - .22 * p;
    for (const s of o.shadows) {
      const u = s.mesh.material.uniforms;
      u.uMix.value = p * (s.mix == null ? 1 : s.mix);
      u.uOpacity.value = (.18 + (S.look.shadowA - .18) * p) * s.k * Math.max(st.op, .35) * (st.shadowFade == null ? 1 : st.shadowFade);
      u.uColor.value.copy(S.look.shadow);
      if (!s.noScale) s.mesh.scale.set(scale, scale, 1);
    }
  }

  async function build2d(desc) {
    const A = window.PLINTH_ASSETS, st = desc.status, s = desc.side, fr = s.frame;
    const [tex, soft, crisp] = await Promise.all([
      A.decal(st, 'composite', S.maxAniso), A.shadow(st, 'shadow_soft'), A.shadow(st, 'shadow_crisp')]);
    const o = base('2d', desc);
    o.shared.push(tex, soft, crisp);
    const long = Math.max(fr.width, fr.height);
    const w = fr.width / long, d = fr.height / long, m = SLIDE_MARGIN;
    const gw = w + 2 * m, gd = d + 2 * m;
    const top = SLIDE_LIFT + GLASS_T;
    const glass = glassMesh([{ x: 0, z: 0, w: gw, d: gd, y: SLIDE_LIFT, t: GLASS_T, i: 0 }]);
    const decal = decalMesh(tex, [{ x0: -w / 2, z0: -d / 2, x1: w / 2, z1: d / 2, y: top + .0006, uv: [0, 0, 1, 1], i: 0 }]);
    // The slide is its glass and its decal, nothing else (see the header).
    o.spin.add(glass, decal);
    // Baked shadows (tissue silhouette + the faint glass rectangle): each sits
    // at its own fixed offset along the light and turns in place with the
    // slide, so the throw stays down-right at every angle of the turntable.
    const sf = s.shadow_frame, iw = sf.inner[2], ih = sf.inner[3];
    const off = lightOffset(top);
    const sh = shadowMesh(soft, crisp, w * sf.width / iw, d * sf.height / ih);
    // rest mix .6 (not fully crisp) and k .8: seen through the glass, a fully
    // crisp copy of thin tissue reads as a doubled ghost
    sh.position.y = .0012;
    o.root.add(spinHolder(o, off.x, 0, off.z).add(sh)); o.shadows.push({ mesh: sh, k: .8, mix: .6 });
    const gtex = softRectTexture(gd / gw);
    o.own.push(gtex);
    const gsh = shadowMesh(gtex, gtex, gw * 1.12, gd * 1.12);
    gsh.position.y = .0008;
    o.root.add(spinHolder(o, off.x * .9, 0, off.z * .9).add(gsh)); o.shadows.push({ mesh: gsh, k: .28 });
    // The sidecar carries `scale_bar` / `um_per_unit` (backend/plinth.py),
    // but the Plinth draws no ruler: a bar lying on a turntable either turns
    // with the slide or is swept over it, and neither reads as a measurement.
    // The label's dimension line is where a section's real size is stated.
    ringPoints(o, Math.hypot(gw, gd) / 2, [0, top]);
    for (const x of [-gw / 2, gw / 2]) for (const z of [-gd / 2, gd / 2]) for (const y of [0, top])
      o.objectPoints.push(new THREE.Vector3(x, y, z));
    o.widthFrac = 'object';
    o.n_drawn = s.n_drawn;
    o.apply = (st, light) => {
      o.lift.position.y = st.y;
      turn(o);
      const sc = st.scatter || 0, chrome = st.op * (1 - sc);
      glass.material.uniforms.uOpacity.value = chrome; decal.material.uniforms.uOpacity.value = st.op; decal.material.uniforms.uScatter.value = sc;
      syncSpotUniforms(glass.material.uniforms, light);
      applyShadows(o, sc ? Object.assign({}, st, { shadowFade: 1 - sc }) : st);
    };
    o.syncLook = (L) => {
      const u = glass.material.uniforms; u.uFace.value.copy(L.glass); u.uEdge.value.copy(L.edge); u.uFaceA.value = L.glassA; u.uEdgeA.value = L.edgeA;
    };
    return o;
  }

  async function build3d(desc) {
    const A = window.PLINTH_ASSETS, st = desc.status, s = desc.side;
    const [pts, foot] = await Promise.all([A.points(st), A.shadow(st, 'footprint')]);
    const o = base('3d', desc);
    o.shared.push(foot);
    const [dx, dy, dz] = s.dims, sc = 1 / Math.max(dx, dy, dz);
    const n = pts.n, pos = new Float32Array(n * 3), col = new Float32Array(n * 3), az = new Float32Array(n);
    const pal = s.palette || [];
    for (let i = 0; i < n; i++) {
      pos[i * 3] = (pts.x[i] - .5) * dx * sc; pos[i * 3 + 1] = pts.z[i] * dz * sc; pos[i * 3 + 2] = (pts.y[i] - .5) * dy * sc;
      const c = pal[pts.t[i]] || MISSING_RGB;
      col[i * 3] = c[0] / 255; col[i * 3 + 1] = c[1] / 255; col[i * 3 + 2] = c[2] / 255; az[i] = pts.z[i];
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
    g.setAttribute('aZ', new THREE.BufferAttribute(az, 1));
    const size = Math.max(1.7, Math.min(3.4, 340 / Math.sqrt(Math.max(1, n))));
    const R3 = Math.hypot(dx, dy) * sc / 2;
    const mat = new THREE.ShaderMaterial({ uniforms: { uSize: { value: size }, uRef: { value: 4 }, uReveal: { value: 1 }, uOpacity: { value: 1 },
        uScatter: { value: 0 }, uCentre: { value: new THREE.Vector3(0, dz * sc / 2, 0) }, uRadius: { value: Math.max(R3, dz * sc / 2) * 1.6 } },
      vertexShader: POINTS_VS, fragmentShader: POINTS_FS, transparent: true, depthWrite: true, depthTest: true });
    const points = new THREE.Points(g, mat); points.renderOrder = 5; points.frustumCulled = false;
    o.spin.add(points);
    const sf = s.footprint_frame.shadow_frame, iw = sf.inner[2], ih = sf.inner[3];
    const sh = shadowMesh(foot, foot, dx * sc * sf.width / iw, dy * sc * sf.height / ih);
    sh.position.y = .0012;
    o.root.add(spinHolder(o, 0, 0, 0).add(sh));
    o.shadows.push({ mesh: sh, k: .9 });
    const R = Math.hypot(dx, dy) * sc / 2, top = dz * sc;
    for (let k = 0; k < 16; k++) { const a = k / 16 * Math.PI * 2; for (const y of [0, top]) o.fitPoints.push(new THREE.Vector3(Math.cos(a) * R, y, Math.sin(a) * R)); }
    for (const x of [-dx * sc / 2, dx * sc / 2]) for (const z of [-dy * sc / 2, dy * sc / 2]) for (const y of [0, top]) o.objectPoints.push(new THREE.Vector3(x, y, z));
    o.widthFrac = 'object';
    o.n_drawn = n;
    o.apply = (st, light) => {
      o.lift.position.y = st.y;
      turn(o);
      mat.uniforms.uOpacity.value = st.op; mat.uniforms.uReveal.value = st.reveal; mat.uniforms.uScatter.value = st.scatter || 0;
      mat.uniforms.uSize.value = size * S.renderer.getPixelRatio() * Math.max(.7, Math.min(1.25, S.W / 886));
      if (S.fitState) mat.uniforms.uRef.value = S.fitState.d;
      applyShadows(o, Object.assign({}, st, { shadowFade: (.35 + .65 * st.reveal) * (1 - (st.scatter || 0)) }));
    };
    return o;
  }

  /* Columns for a tray of n identical slides: near-square, and a nearly full
     last row, because the tray turns and a square tray wastes the least room. */
  function chooseCols(n, slideAspect) {
    let best = { c: Math.max(1, Math.ceil(Math.sqrt(n))), score: 1e9 };
    for (let c = 3; c <= Math.min(12, n); c++) {
      const r = Math.ceil(n / c);
      const score = Math.abs(Math.log((c * slideAspect) / r / 1.18)) + (c * r - n) * .035;
      if (score < best.score) best = { c, score };
    }
    return best.c;
  }

  async function buildAtlas(desc) {
    const A = window.PLINTH_ASSETS, st = desc.status, s = desc.side;
    const src = (s.cells || []).slice().sort((a, b) => a.i - b.i), n = src.length;
    if (!n) throw new Error('an atlas sidecar with no sections');
    const tex = await A.decal(st, 'tray', S.maxAniso);
    const o = base('atlas', desc);
    o.shared.push(tex);
    /* Every section is shown in an identical slide at an identical frame size,
       each one scaled to fill it (the sheet gives every section an identical
       cell too, so the smallest one is as sharp as the largest). Relative
       section size is therefore NOT readable from this tray; the dimension
       line still names the real section when one is hovered. */
    const asp = src.map((c) => (c.w > 0 && c.h > 0 ? c.w / c.h : 1)).sort((a, b) => a - b);
    const SW = 1, SD = Math.min(1.3, Math.max(.77, 1 / asp[n >> 1])), INNER = .88, GAP = .08;
    const cols = chooseCols(n, SW / SD), rows = Math.ceil(n / cols);
    const pitchX = SW + GAP, pitchZ = SD + GAP;
    const uW = cols * pitchX - GAP, uD = rows * pitchZ - GAP, sc = 1 / Math.max(uW, uD);
    const TW = uW * sc, TD = uD * sc, pad = .045, plateT = .02;
    const plateMat = matteMaterial(.3, .55, false);
    const plate = new THREE.Mesh(new THREE.BoxGeometry(TW + 2 * pad, plateT, TD + 2 * pad), plateMat);
    plate.position.y = plateT / 2; plate.renderOrder = 2;
    o.spin.add(plate);
    const y0 = plateT + TRAY_LIFT, sw = SW * sc, sd = SD * sc;
    const slides = [], quads = [], rectQuads = [], inkQuads = [];
    o.cells = src.map((c, k) => {
      const col = k % cols, row = (k / cols) | 0;
      const inRow = Math.min(cols, n - row * cols);
      const x = ((cols - inRow) / 2 * pitchX + col * pitchX + SW / 2) * sc - TW / 2;   // partial last row centred
      const z = (row * pitchZ + SD / 2) * sc - TD / 2;
      slides.push({ x, z, w: sw, d: sd, y: y0, t: TRAY_GLASS_T, i: c.i });
      const aspect = c.w > 0 && c.h > 0 ? c.w / c.h : 1;
      let qw = SW * INNER, qd = qw / aspect;
      if (qd > SD * INNER) { qd = SD * INNER; qw = qd * aspect; }
      qw *= sc; qd *= sc;
      const q = { x0: x - qw / 2, x1: x + qw / 2, z0: z - qd / 2, z1: z + qd / 2, y: y0 + TRAY_GLASS_T + .0005, uv: c.uv, i: c.i };
      quads.push(q);
      inkQuads.push(Object.assign({}, q, { y: 0 }));
      rectQuads.push({ x0: x - sw * .56, x1: x + sw * .56, z0: z - sd * .56, z1: z + sd * .56, y: 0, uv: [0, 0, 1, 1], i: c.i });
      return Object.assign({}, c, { box: [x - sw / 2, z - sd / 2, x + sw / 2, z + sd / 2] });
    });
    const glass = glassMesh(slides), decal = decalMesh(tex, quads);
    o.spin.add(glass, decal);
    /* Shadows are drawn, not baked: each slide drops a soft rectangle on the
       plate, and the sheet's own alpha drops the tissue silhouette inside it.
       Both turn with the tray. */
    const off = lightOffset(y0 - plateT);
    const rectTex = softRectTexture(1);
    const rect = shadowQuadMesh(rectTex, rectQuads, false);
    const ink = shadowQuadMesh(tex, inkQuads, true);
    const trayShH = spinHolder(o, off.x, plateT + .0012, off.z);
    trayShH.add(rect, ink); o.lift.add(trayShH);
    o.shadows.push({ mesh: rect, k: .5, noScale: true }, { mesh: ink, k: .42, noScale: true });
    const plateTex = softRectTexture((TD + 2 * pad) / (TW + 2 * pad));
    o.own.push(rectTex, plateTex);
    const psh = shadowMesh(plateTex, null, (TW + 2 * pad) * 1.07, (TD + 2 * pad) * 1.07);
    const poff = lightOffset(plateT);
    psh.position.y = .0008;
    o.root.add(spinHolder(o, poff.x, 0, poff.z).add(psh)); o.shadows.push({ mesh: psh, k: .55 });
    ringPoints(o, Math.hypot(TW + 2 * pad, TD + 2 * pad) / 2, [0, y0 + TRAY_GLASS_T]);
    for (const x of [-TW / 2 - pad, TW / 2 + pad]) for (const z of [-TD / 2 - pad, TD / 2 + pad]) for (const y of [0, y0])
      o.objectPoints.push(new THREE.Vector3(x, y, z));
    o.widthFrac = 'atlas';
    o.n_drawn = s.n_drawn;
    o.hoverTop = y0 + TRAY_GLASS_T;
    o.apply = (st, light) => {
      o.lift.position.y = st.y;
      turn(o);
      const sc = st.scatter || 0, chrome = st.op * (1 - sc);
      for (const mesh of [glass, decal]) { mesh.material.uniforms.uOpacity.value = mesh === decal ? st.op : chrome; mesh.material.uniforms.uLiftIndex.value = o.hover; mesh.material.uniforms.uLift.value = st.hoverLift || 0; }
      decal.material.uniforms.uScatter.value = sc;
      plateMat.uniforms.uOpacity.value = chrome;
      syncSpotUniforms(glass.material.uniforms, light);
      applyShadows(o, sc ? Object.assign({}, st, { shadowFade: 1 - sc }) : st);
    };
    o.syncLook = (L) => {
      const u = glass.material.uniforms; u.uFace.value.copy(L.glass); u.uEdge.value.copy(L.edge); u.uFaceA.value = L.glassA * .42; u.uEdgeA.value = L.edgeA * .52;
      plateMat.uniforms.uLift.value = L.plateLift;
    };
    return o;
  }

  /* A quiet caption lying on the lit bed, for a dataset with nothing to stand there. */
  function buildCaption(desc) {
    const o = base('none', desc);
    const cap = captionTexture(desc.caption || 'NO SPATIAL PREVIEW');
    o.own.push(cap);
    const mat = inkMaterial(cap);
    const cw = .84;
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(cw, cw / 12), mat);
    plane.rotation.x = -Math.PI / 2; plane.position.set(.03, .0016, 0); plane.renderOrder = 2;
    o.root.add(plane); o.inks.push({ mat, k: .55 });
    for (const x of [-.5, .5]) for (const z of [-.3, .3]) o.fitPoints.push(new THREE.Vector3(x, 0, z));
    o.widthFrac = 'object';
    o.apply = (st) => { for (const i of o.inks) i.mat.uniforms.uOpacity.value = st.op * i.k * S.look.inkA; };
    o.syncLook = (L) => { for (const i of o.inks) i.mat.uniforms.uColor.value.copy(L.ink); };
    return o;
  }

  /**
   * The object for a descriptor {name, key, kind, status, side, caption}.
   * Cached by `key` (name + asset version), so a rebuilt dataset gets a new
   * object and the old one ages out of the cache.
   */
  function build(desc) {
    const hit = S.cache.get(desc.key);
    if (hit) { hit.used = performance.now(); return Promise.resolve(hit); }
    const fn = desc.kind === '2d' ? build2d : desc.kind === '3d' ? build3d : desc.kind === 'atlas' ? buildAtlas : null;
    const made = fn ? fn(desc) : Promise.resolve(buildCaption(desc));
    return made.catch((e) => {
      console.warn('plinth: could not build ' + desc.name + ' — ' + (e && e.message || e));
      return buildCaption(Object.assign({}, desc, { caption: 'PREVIEW UNAVAILABLE', key: desc.key + '#failed' }));
    }).then((o) => {
      // a concurrent build of the same key may have landed first
      const again = S.cache.get(o.key);
      if (again && again !== o) { dispose(o); again.used = performance.now(); return again; }
      o.syncLook(S.look);
      o.used = performance.now();
      S.cache.set(o.key, o);
      evict();
      return o;
    });
  }

  function evict() {
    if (S.cache.size <= MAX_OBJECTS) return;
    const idle = [...S.cache.values()].filter((o) => !S.live.has(o)).sort((a, b) => a.used - b.used);
    while (S.cache.size > MAX_OBJECTS && idle.length) dispose(idle.shift());
  }

  /** Free an object's geometry, materials and textures (shared ones by reference). */
  function dispose(o) {
    if (!o) return;
    hide(o);
    if (S.cache.get(o.key) === o) S.cache.delete(o.key);
    const seen = new Set();
    o.root.traverse((m) => {
      if (m.geometry && !seen.has(m.geometry)) { seen.add(m.geometry); m.geometry.dispose(); }
      if (m.material && !seen.has(m.material)) { seen.add(m.material); m.material.dispose(); }
    });
    for (const t of o.shared) window.PLINTH_ASSETS.release(t);
    for (const t of o.own) t.dispose();
    o.shared = []; o.own = [];
  }

  /* Upload an object's textures to the GPU ahead of its first selection. */
  function warm(o) {
    if (!S.ok || !o) return;
    const seen = new Set();
    o.root.traverse((m) => {
      const u = m.material && m.material.uniforms; if (!u) return;
      for (const k in u) { const t = u[k].value; if (t && t.isTexture && !seen.has(t)) { seen.add(t); S.renderer.initTexture(t); } }
    });
  }
  function show(o) { if (!S.live.has(o)) { S.live.add(o); S.scene.add(o.root); } o.used = performance.now(); }
  function hide(o) { if (S.live.has(o)) { S.live.delete(o); S.scene.remove(o.root); } }

  /* ---------- camera fit ---------- */
  function placeCamera(target, d, az, el) {
    const c = S.camera;
    c.position.set(target.x + Math.sin(az) * Math.cos(el) * d, target.y + Math.sin(el) * d, target.z + Math.cos(az) * Math.cos(el) * d);
    c.lookAt(target); c.updateMatrixWorld(true);
  }
  function elevation() {
    const cs = S.cssVars || { tilt: 20, elev: 8 };
    return (cs.tilt + cs.elev) * DEG;
  }
  function projectExtents(pts) {
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9; const v = new THREE.Vector3();
    for (const p of pts) { v.copy(p).project(S.camera); x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x); y0 = Math.min(y0, v.y); y1 = Math.max(y1, v.y); }
    return { x0, x1, y0, y1 };
  }
  function fit(o, W, H, region, scales) {
    S.W = W; S.H = H;
    const c = S.camera;
    c.fov = W < 720 ? 30 : 24; c.aspect = W / H; c.clearViewOffset(); c.updateProjectionMatrix();
    const box = new THREE.Box3().setFromPoints(o.fitPoints);
    const target = box.getCenter(new THREE.Vector3());
    const el = elevation();
    /* fitPoints are the cylinder the object sweeps, so the fit holds at every
       angle of the turntable: the widest the object ever gets fills `wf` of the
       surface, the tallest it ever gets fills the region between the top edge
       and the museum label. */
    const wf = Math.min(.985, o.widthFrac === 'atlas' ? scales.atlas : scales.object);
    const regionH = Math.max(40, region.bottom - region.top);
    let d = 6;
    for (let it = 0; it < 4; it++) {
      placeCamera(target, d, CAM_AZ, el);
      const e = projectExtents(o.fitPoints);
      const wpx = (e.x1 - e.x0) / 2 * W, hpx = (e.y1 - e.y0) / 2 * H;
      const k = Math.min(wf * W / wpx, .985 * regionH / hpx);
      d = d / k;
    }
    placeCamera(target, d, CAM_AZ, el);
    const e = projectExtents(o.fitPoints);
    const cx = ((e.x0 + e.x1) / 2 + 1) / 2 * W, cy = (1 - (e.y0 + e.y1) / 2) / 2 * H;
    S.fitState = { d, target, offX: cx - W / 2, offY: cy - (region.top + region.bottom) / 2, W, H, el };
    // the pool: centred on the object, nudged toward the lamp (up-left) so the
    // shadow side of the object falls toward the darker bed
    const size = box.getSize(new THREE.Vector3()), toLight = lightOffset(1).normalize().multiplyScalar(-.07);
    S.pool.uCenter.value.set(target.x + toLight.x, target.z + toLight.z);
    S.pool.uRadius.value.set(size.x * .5 + .42, size.z * .5 + .36);
  }
  /* The room before any object has stood in it (the first specimen's assets
     are still being built): fit to a notional slide, so the pool of light is
     already where the object will land. */
  const EMPTY = { fitPoints: [], widthFrac: 'object' };
  function fitEmpty(W, H, region, scales) {
    if (!EMPTY.fitPoints.length) ringPoints(EMPTY, .72, [0, SLIDE_LIFT + GLASS_T]);
    fit(EMPTY, W, H, region, scales);
  }
  function render(view) {
    if (!S.ok || !S.fitState) return;
    const f = S.fitState, c = S.camera;
    // view.shiftX (the portal's drift, at rest at 0): the camera and its aim move together along
    // the camera's right — a lateral travel, not a turn, so what is nearer slides more than what is far
    const az = CAM_AZ + (view.yaw || 0);
    const tgt = view.shiftX ? f.target.clone().add(new THREE.Vector3(Math.cos(az), 0, -Math.sin(az)).multiplyScalar(view.shiftX)) : f.target;
    placeCamera(tgt, f.d * (view.dolly || 1), az, f.el + (view.pitch || 0));
    c.setViewOffset(f.W, f.H, f.offX, f.offY, f.W, f.H);
    c.updateProjectionMatrix();
    S.spot.intensity = S.look.spotI * view.light;
    S.pool.uLight.value = view.light;
    // the portal (at rest at 0): the dark beyond the lamplight lets the DOM behind the canvas through
    const portal = Math.min(1, Math.max(0, view.portal || 0));
    S.bedAlpha.value = portal;
    if (S.clearAlpha !== 1 - portal) { S.clearAlpha = 1 - portal; S.renderer.setClearColor(S.look.clear, S.clearAlpha); }
    for (const o of S.live) o.apply(o.st, view.light);
    S.renderer.render(S.scene, c);
  }
  /* The camera as a CSS perspective: focal length in px and the principal point on the canvas (the
     view offset moves it off the canvas centre), and the REST camera's world matrix (no lean, no
     dolly). */
  function cssCamera() {
    if (!S.fitState) return null;
    const f = S.fitState, fpx = (f.H / 2) / Math.tan(S.camera.fov / 2 * DEG);
    return { f: fpx, cx: f.W / 2 - f.offX, cy: f.H / 2 - f.offY, W: f.W, H: f.H, d: f.d, el: f.el, target: f.target.clone() };
  }
  function restCameraMatrix() {
    if (!S.fitState) return null;
    const f = S.fitState, cam = new THREE.PerspectiveCamera(S.camera.fov, S.camera.aspect, S.camera.near, S.camera.far);
    cam.position.set(f.target.x + Math.sin(CAM_AZ) * Math.cos(f.el) * f.d, f.target.y + Math.sin(f.el) * f.d, f.target.z + Math.cos(CAM_AZ) * Math.cos(f.el) * f.d);
    cam.lookAt(f.target); cam.updateMatrixWorld(true);
    return cam.matrixWorld.clone();
  }
  /* Only on a real change: resizing a WebGL canvas, even to the size it
     already has, throws its drawing buffer away and allocates a new one. */
  let sized = '';
  function setSize(W, H) {
    if (!S.ok) return;
    const key = W + 'x' + H + '@' + S.renderer.getPixelRatio();
    if (key === sized) return;
    sized = key;
    S.renderer.setSize(W, H, false);
  }

  /* Object bounds on screen (surface px), for the label-overlap check. */
  const YAXIS = new THREE.Vector3(0, 1, 0);
  function toScreen(pts) {
    return pts.map((p) => { const v = p.clone().project(S.camera); return { x: (v.x + 1) / 2 * S.W, y: (1 - v.y) / 2 * S.H }; });
  }
  function projectedBounds(o) {
    if (!o || !o.objectPoints.length || !S.fitState) return null;
    const pts = toScreen(o.objectPoints.map((p) => { const q = p.clone().applyAxisAngle(YAXIS, o.angle); q.y += o.lift.position.y; return q; }));
    const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
    return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
  }
  /* The silhouette the object can ever occupy (its swept cylinder), as a convex
     polygon in surface px. The label must stay outside THIS, not outside its
     bounding box: the box's lower corners are empty room the label lives in. */
  function projectedHull(o) {
    if (!o || !o.fitPoints.length || !S.fitState) return null;
    const pts = toScreen(o.fitPoints.map((p) => { const q = p.clone(); q.y += o.lift.position.y; return q; }));
    pts.sort((a, b) => a.x - b.x || a.y - b.y);
    const cross = (o1, a, b) => (a.x - o1.x) * (b.y - o1.y) - (a.y - o1.y) * (b.x - o1.x);
    const half = (src) => { const h = []; for (const p of src) { while (h.length >= 2 && cross(h[h.length - 2], h[h.length - 1], p) <= 0) h.pop(); h.push(p); } h.pop(); return h; };
    return half(pts).concat(half(pts.slice().reverse()));
  }
  /* Atlas hover: which section's slide is under the pointer (surface px). */
  function pickSection(o, px, py) {
    if (!o || o.kind !== 'atlas' || !S.fitState) return -1;
    S.raycaster.setFromCamera({ x: px / S.W * 2 - 1, y: -(py / S.H * 2 - 1) }, S.camera);
    const plane = new THREE.Plane(YAXIS, -(o.hoverTop + o.lift.position.y)), hit = new THREE.Vector3();
    if (!S.raycaster.ray.intersectPlane(plane, hit)) return -1;
    hit.y = 0; hit.applyAxisAngle(YAXIS, -o.angle);        // into the tray's own frame
    for (const c of o.cells) if (hit.x >= c.box[0] && hit.x <= c.box[2] && hit.z >= c.box[1] && hit.z <= c.box[3]) return c.i;
    return -1;
  }

  window.PLINTH_SCENE = { S, LOOKS, MM, CAM_AZ, init, applyLook, build, dispose, warm, show, hide, fit, fitEmpty, render, setSize,
    projectedBounds, projectedHull, pickSection, cssCamera, restCameraMatrix };
})();
