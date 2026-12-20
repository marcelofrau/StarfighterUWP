// sf_fields.js — world-sized look-up fields the shaders share, computed on the GPU from the live height map:
//   uCellTex  256² RGBA8, one texel per height cell (nearest): R = H_MAP byte, G = extra render dip of sea cells
//             (1/15 unit), B = cell kind (SF.CELLKIND / 255 * 40), A = steps dug since the map loaded; on pads
//             (never dug) the road code of roadCodes(): 0 = open pad, else axis, width and offset of a road
//   uShoreTex 1024² half float: R = smooth ground height (B-spline, scene Y), G = offshore distance 0..1,
//             B = concrete pad mask, A = smooth shore profile: water is drawn where it
//             lies under SF.WATER_Y, so the shoreline never follows the cell grid
//   uLightTex 1024² half float: R / G = height of the shadow plane of sun 1 / sun 2 over the terrain (a point at
//             height y is shaded when y < R), B = sky visibility (ambient occlusion), A = convexity (ridge / gully)
//   uGlowTex  128²: burn-map heat blurred (R narrow, G wide): light that fresh lava throws on walls and objects
// The shadow planes use doubling: S = max(S(p), S(p + d) - d tan(elevation)) with d = 1, 2, 4 ... texels, so ten small
// passes give exact terrain shadows over the whole world, on ground, objects, water and smoke alike.
// Everything wraps (RepeatWrapping, & 255), so there is no seam. Read-only users of the simulation. invented.
(function (root) {
  'use strict';
  const SF = root.SF;
  SF.WATER_Y = -0.42;                      // invented: the drawn water surface, a little under the floor (pads stand clear)
  // cell kinds (view only). COAST = the planet's grass <-> water transition tiles (Earth S_MAP 15..22, 65..87: they
  // only sit at floor level between sea and land, so the drawn shoreline runs through them). ALT = the planet's second
  // natural ground (Chemical's maroon sludge). Tile letters: SF.TILE_SETS (sf_world.js).
  const KIND = SF.CELLKIND = { SEA: 0, GRASS: 1, ROCK: 2, PAD: 3, COAST: 4, ALT: 5 };
  SF.cellKind = function (h, s) {
    const c = SF.tileCode(s);
    if (h < SF.FLOOR) return KIND.SEA;
    if (h === SF.FLOOR) {
      if (c === 's') return KIND.SEA;
      if (c === 'c') return KIND.COAST;
      if (c === 'p') return KIND.PAD;
    }
    return c === 'r' ? KIND.ROCK : c === 'h' ? KIND.ALT : KIND.GRASS;
  };

  const FSVS = /* glsl */`varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
  // shared by every shader that needs the ground: cell lookups with wrap
  SF.GLSL_CELL = /* glsl */`
    uniform sampler2D uCellTex;
    vec4 cellAt(ivec2 c) { return texelFetch(uCellTex, c & 255, 0); }
    float cellY(vec4 c) { return c.r * 255.0 - 17.0 - c.g * 17.0; }
    // exactly the drawn mesh: two triangles per cell (World.meshHeight), cell coordinates in, scene Y out
    float meshY(vec2 p) {
      vec2 i = floor(p), f = p - i; ivec2 c = ivec2(i);
      float a = cellY(cellAt(c)), b = cellY(cellAt(c + ivec2(1, 0))), d = cellY(cellAt(c + ivec2(0, 1))), e = cellY(cellAt(c + ivec2(1, 1)));
      return f.x + f.y <= 1.0 ? a + (b - a) * f.x + (d - a) * f.y : e + (d - e) * (1.0 - f.x) + (b - e) * (1.0 - f.y);
    }`;

  const SHORE_FS = /* glsl */`
    varying vec2 vUv;
    ${SF.GLSL_CELL}
    vec4 w4(float t) { float t2 = t * t, t3 = t2 * t; return vec4(1.0 - 3.0 * t + 3.0 * t2 - t3, 4.0 - 6.0 * t2 + 3.0 * t3, 1.0 + 3.0 * t + 3.0 * t2 - 3.0 * t3, t3) / 6.0; }
    uniform sampler2D uOff;
    void main() {
      vec2 p = vUv * 256.0 - 0.5; vec2 i = floor(p), f = p - i; vec4 wx = w4(f.x), wy = w4(f.y);
      float y = 0.0, prof = 0.0;
      for (int b = 0; b < 4; b++) for (int a = 0; a < 4; a++) {
        vec4 c = cellAt(ivec2(i) + ivec2(a - 1, b - 1)); float w = wx[a] * wy[b], k = floor(c.b * 40.0 + 0.5);
        y += cellY(c) * w;
        float yy = cellY(c); prof += (k > 3.5 && k < 4.5 ? -0.34 : k < 0.5 ? clamp(yy, -5.0, -1.4) : yy > 0.5 ? 1.0 : 0.62) * w;
      }
      // pads keep straight edges and square corners: plain bilinear of the mask, cut at the middle
      vec4 k4 = vec4(cellAt(ivec2(i)).b, cellAt(ivec2(i) + ivec2(1, 0)).b, cellAt(ivec2(i) + ivec2(0, 1)).b, cellAt(ivec2(i) + ivec2(1, 1)).b);
      vec4 m = 1.0 - step(0.5, abs(k4 * 40.0 - 3.0)); vec2 s = smoothstep(0.38, 0.62, f);
      float pad = mix(mix(m.x, m.y, s.x), mix(m.z, m.w, s.x), s.y);
      gl_FragColor = vec4(y, texture(uOff, vUv).r, pad, prof);
    }`;
  const SHADOW0_FS = /* glsl */`
    varying vec2 vUv;
    ${SF.GLSL_CELL}
    void main() { float y = meshY(vUv * 256.0 - 0.5); gl_FragColor = vec4(y, y, 0.0, 1.0); }`;
  const SHADOWN_FS = /* glsl */`
    varying vec2 vUv; uniform sampler2D uT; uniform vec4 uD; uniform vec2 uDrop;
    void main() {
      vec2 c = texture(uT, vUv).rg;
      gl_FragColor = vec4(max(c.r, texture(uT, vUv + uD.xy).r - uDrop.x), max(c.g, texture(uT, vUv + uD.zw).g - uDrop.y), 0.0, 1.0);
    }`;
  const LIGHT_FS = /* glsl */`
    varying vec2 vUv; uniform sampler2D uT;
    ${SF.GLSL_CELL}
    void main() {
      vec2 p = vUv * 256.0 - 0.5; float y = meshY(p), occ = 0.0, mean = 0.0;
      for (int a = 0; a < 10; a++) {
        float an = (float(a) + 0.5) * 0.62831853; vec2 d = vec2(cos(an), sin(an)); float hz = 0.0;
        for (int s = 0; s < 6; s++) {
          float r = 0.55 * pow(1.75, float(s)), q = meshY(p + d * r);      // 0.55 .. 9 cells
          hz = max(hz, (q - y - 0.15) / (r * 8.0)); if (s < 3) mean += q;
        }
        occ += hz / sqrt(1.0 + hz * hz);                                   // sin of the horizon angle
      }
      gl_FragColor = vec4(texture(uT, vUv).rg, 1.0 - occ * 0.1, clamp((y - mean / 30.0) * 0.16, -1.0, 1.0));
    }`;
  const GLOW_FS = /* glsl */`
    varying vec2 vUv; uniform sampler2D uT;
    void main() {
      float a = 0.0, b = 0.0, wa = 0.0, wb = 0.0;
      for (int y = -6; y <= 6; y++) for (int x = -6; x <= 6; x++) {
        float d = float(x * x + y * y), h = texture(uT, vUv + vec2(float(x), float(y)) / 256.0).r; h *= h;
        float w1 = exp(-d * 0.55), w2 = exp(-d * 0.085); a += h * w1; wa += w1; b += h * w2; wb += w2;
      }
      gl_FragColor = vec4(a / wa, b / wb, 0.0, 1.0);
    }`;

  class Fields {
    constructor(renderer) {
      this.renderer = renderer;
      this.cell = new Uint8Array(65536 * 4);
      this.cellTex = new THREE.DataTexture(this.cell, 256, 256, THREE.RGBAFormat, THREE.UnsignedByteType);
      this.cellTex.wrapS = this.cellTex.wrapT = THREE.RepeatWrapping;
      this.off = new Uint8Array(65536);                          // blurred distance to the shore, 0..255
      this.offTex = new THREE.DataTexture(this.off, 256, 256, THREE.RedFormat, THREE.UnsignedByteType);
      this.offTex.wrapS = this.offTex.wrapT = THREE.RepeatWrapping; this.offTex.magFilter = this.offTex.minFilter = THREE.LinearFilter;
      this.dist = new Float32Array(65536);                       // cells to the nearest non-sea cell (0 on land)
      this.kinds = new Uint8Array(65536).fill(255);
      const rt = (s, type) => new THREE.WebGLRenderTarget(s, s, { type: type || (root.__STARFIGHTER_XBOX__ ? THREE.UnsignedByteType : THREE.HalfFloatType), depthBuffer: false,
        wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
      this.shore = rt(1024); this.a = rt(1024); this.b = rt(1024); this.light = rt(1024); this.glow = rt(128);
      const mk = (fs, u) => new THREE.ShaderMaterial({ vertexShader: FSVS, fragmentShader: fs, uniforms: u, depthTest: false, depthWrite: false });
      const cell = { value: this.cellTex };
      this.mShore = mk(SHORE_FS, { uCellTex: cell, uOff: { value: this.offTex } });
      this.mS0 = mk(SHADOW0_FS, { uCellTex: cell });
      this.mSN = mk(SHADOWN_FS, { uT: { value: null }, uD: { value: new THREE.Vector4() }, uDrop: { value: new THREE.Vector2() } });
      this.mLight = mk(LIGHT_FS, { uCellTex: cell, uT: { value: null } });
      this.mGlow = mk(GLOW_FS, { uT: { value: null } });
      this.scene = new THREE.Scene(); this.cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2)); this.quad.frustumCulled = false; this.scene.add(this.quad);
      this.dirty = true; this.hasSea = true; this.glowOn = true;
    }
    // sea geometry of a freshly loaded map: distance to the shore (chamfer, wrapping), once per map
    setWorld(world) {
      this.world = world;
      const D = this.dist, K = this.kinds, H = world.height, S = world.sprite;
      let sea = 0;
      for (let i = 0; i < 65536; i++) { K[i] = SF.cellKind(H[i], S[i]); const w = K[i] === KIND.SEA; D[i] = w ? 99 : 0; if (w) sea++; }
      this.hasSea = sea > 0;
      if (sea < 65536) for (let pass = 0; pass < 3; pass++) {
        for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) this._relax(x, y, -1);
        for (let y = 255; y >= 0; y--) for (let x = 255; x >= 0; x--) this._relax(x, y, 1);
      }
      let T = new Float32Array(65536), U = new Float32Array(65536);
      for (let i = 0; i < 65536; i++) T[i] = Math.min(1, D[i] / 14);
      for (let n = 0; n < 2; n++) {
        for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
          let s = 0; for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) s += T[(((y + j) & 255) << 8) | ((x + i) & 255)];
          U[(y << 8) | x] = s / 9;
        }
        const t = T; T = U; U = t;
      }
      for (let i = 0; i < 65536; i++) this.off[i] = Math.round(T[i] * 255);
      this.offTex.needsUpdate = true;
      this.roadCodes();
      this.setRect(0, 0, 256, 256);
    }
    // long strips of pad, 2..4 cells wide, are drawn as roads: code = (along y ? 100 : 0) + width * 20 + (cell - centre + 4.5) * 2
    roadCodes() {
      const K = this.kinds, R = this.road = new Uint8Array(65536), pad = (x, y) => K[((y & 255) << 8) | (x & 255)] === KIND.PAD;
      const run = (x, y, dx, dy) => { let a = 0, b = 0; while (a < 40 && pad(x - dx * (a + 1), y - dy * (a + 1))) a++; while (b < 40 && pad(x + dx * (b + 1), y + dy * (b + 1))) b++; return [a, b]; };
      for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
        if (!pad(x, y)) continue;
        const h = run(x, y, 1, 0), v = run(x, y, 0, 1), lh = h[0] + h[1] + 1, lv = v[0] + v[1] + 1;
        if (lh >= 2 && lh <= 4 && lv >= 9) R[(y << 8) | x] = 100 + lh * 20 + (h[0] - (lh - 1) / 2 + 4.5) * 2;
        else if (lv >= 2 && lv <= 4 && lh >= 9) R[(y << 8) | x] = lv * 20 + (v[0] - (lv - 1) / 2 + 4.5) * 2;
      }
    }
    _relax(x, y, s) {
      const D = this.dist, i = (y << 8) | x; if (!D[i]) return;
      const yy = ((y + s) & 255) << 8;
      D[i] = Math.min(D[i], D[(y << 8) | ((x + s) & 255)] + 1, D[yy | x] + 1, D[yy | ((x + 1) & 255)] + 1.414, D[yy | ((x - 1) & 255)] + 1.414);
    }
    // extra depth of the drawn sea bed under its H_MAP height (the original's sea floor is flat at 16..17)
    dip(i) {
      const k = this.kinds[i];
      if (k === KIND.COAST) return 1.2;
      if (k !== KIND.SEA) return 0;
      const want = 2.2 + Math.pow(Math.max(0, this.dist[i] - 1), 0.85) * 1.35, have = 17 - this.world.height[i];
      return Math.min(16.9, Math.max(0, want - have));
    }
    renderY(x, y) { const i = ((y & 255) << 8) | (x & 255); return this.world.height[i] - 17 - Math.round(this.dip(i) * 15) / 15; }
    setRect(x0, y0, w, h) {
      const C = this.cell, H = this.world.height, O = this.world.orig;
      for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
        const k = (((y0 + j) & 255) << 8) | ((x0 + i) & 255), o = k * 4;
        C[o] = H[k]; C[o + 1] = Math.round(this.dip(k) * 15); C[o + 2] = Math.round(this.kinds[k] / 40 * 255);
        C[o + 3] = this.kinds[k] === KIND.PAD ? this.road[k] : Math.max(0, Math.min(255, O[k] - H[k]));
      }
      this.cellTex.needsUpdate = true; this.dirty = true;
    }
    _pass(mat, rt) { this.quad.material = mat; this.renderer.setRenderTarget(rt); this.renderer.render(this.scene, this.cam); }
    // once per rendered frame, before the scene
    update(sun1, sun2, burn) {
      const r = this.renderer, prev = r.getRenderTarget();
      if (this.dirty && this.world) {
        this.dirty = false;
        this._pass(this.mShore, this.shore);
        this._pass(this.mS0, this.a);
        let A = this.a, B = this.b;
        // direction to a sun in uv (cell x = -scene X); one texel = 2 units; d tan(elevation) = the drop per step
        const set = (v, s) => { const l = Math.hypot(s.x, s.z), k = v * 2 / 2048; return [-s.x / l * k, s.z / l * k, v * 2 * s.y / l]; };
        for (let k = 0, v = 1; k < 10; k++, v *= 2) {
          const p = set(v, sun1), q = set(v, sun2), u = this.mSN.uniforms;
          u.uT.value = A.texture; u.uD.value.set(p[0], p[1], q[0], q[1]); u.uDrop.value.set(p[2], q[2]);
          this._pass(this.mSN, B); const t = A; A = B; B = t;
        }
        this.mLight.uniforms.uT.value = A.texture;
        this._pass(this.mLight, this.light);
      }
      const hot = burn.active.size > 0;
      if (hot || this.glowOn) { this.mGlow.uniforms.uT.value = burn.tex; this._pass(this.mGlow, this.glow); this.glowOn = hot; }
      r.setRenderTarget(prev);
    }
  }
  SF.Fields = Fields;
})(typeof window !== 'undefined' ? window : globalThis);
