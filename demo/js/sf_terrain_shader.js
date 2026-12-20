// sf_terrain_shader.js — terrain + water materials and the burn map (heat + scorch) for the original-map terrain.
// The burn map and the idea of mixing grass / rock / lava by slope and heat come from antigravity/src/shaders.js
// (TERRAIN_FS / WATER_FS); the polish run rewrote the shading: GPU material layers (sf_matgen.js), world fields
// (sf_fields.js: smooth shore, terrain shadow planes, sky visibility, lava glow), strata on carved walls, beaches,
// roads and pad markings, lava that cools back into its cracks, and water with a planar reflection.
// Every world-space UV / wave frequency is k / 2048, so the pattern is identical in every wrap tile (no pop at the
// seam). All of it is invented look; nothing here writes simulation state.
(function (root) {
  'use strict';
  const SF = root.SF;

  // ---------------------------------------------------------------------------------------------------------
  // Burn map (docs/ART_DIRECTION.md): one texel per height cell. R = heat (molten glow), G = scorch (char).
  // dent_ground (M2) calls SF.burn.addHeat(cell, amount) for every dug cell; heat cools every 25 Hz tick and
  // turns into scorch, which stays (the original overwrites S_MAP with burn sprites, SF_ARMBurn.s).
  // invented: the heat scale and cooling rates.
  const HEAT_PER_STEP = 0.075;   // heat added per height step dug (laser 1..7, missile 12, bomb/mine 20 -> 1.0)
  const COOL_MUL = 0.986, COOL_SUB = 0.0015, SCORCH_GAIN = 0.85;
  const burn = SF.burn = {
    heat: new Float32Array(65536), scorch: new Float32Array(65536),
    data: new Uint8Array(65536 * 4), active: new Set(), dirty: false, tex: null,
    cell(x, y) { return ((y & 255) << 8) | (x & 255); },
    // cell: (y << 8) | x like the original's height_map index, or [x, y]
    addHeat(cell, amount) {
      if (Array.isArray(cell)) cell = burn.cell(cell[0], cell[1]);
      burn.heat[cell] = Math.min(1, burn.heat[cell] + amount * HEAT_PER_STEP);
      burn.active.add(cell); burn._write(cell);
    },
    addScorch(cell, amount) {
      if (Array.isArray(cell)) cell = burn.cell(cell[0], cell[1]);
      burn.scorch[cell] = Math.min(1, burn.scorch[cell] + amount); burn._write(cell);
    },
    _write(c) {
      const i = c * 4;
      burn.data[i] = Math.round(burn.heat[c] * 255); burn.data[i + 1] = Math.round(burn.scorch[c] * 255);
      burn.dirty = true;
    },
    // one 25 Hz tick: cool, char, upload
    tick() {
      for (const c of burn.active) {
        const h0 = burn.heat[c];
        let h = h0 * COOL_MUL - COOL_SUB;
        if (h <= 0) { h = 0; burn.active.delete(c); }
        burn.heat[c] = h;
        burn.scorch[c] = Math.min(1, burn.scorch[c] + (h0 - h) * SCORCH_GAIN);
        burn._write(c);
      }
      if (burn.dirty && burn.tex) { burn.tex.needsUpdate = true; burn.dirty = false; }
    },
    reset() {
      burn.heat.fill(0); burn.scorch.fill(0); burn.data.fill(0); burn.active.clear();
      for (let i = 3; i < burn.data.length; i += 4) burn.data[i] = 255;
      if (burn.tex) burn.tex.needsUpdate = true;
    },
  };
  burn.tex = new THREE.DataTexture(burn.data, 256, 256, THREE.RGBAFormat, THREE.UnsignedByteType);
  burn.tex.wrapS = burn.tex.wrapT = THREE.RepeatWrapping;
  burn.tex.magFilter = burn.tex.minFilter = THREE.LinearFilter;
  burn.reset();

  const GLSL_K = /* glsl */`
    const float KU = 1.0 / 2048.0;            // periodic UV unit: k * KU repeats exactly once per wrap tile
    const float KW = 6.28318530718 / 2048.0;  // periodic angular frequency unit for sin()/cos() of a world coordinate
    const float WATER_Y = ${SF.WATER_Y === undefined ? '-0.42' : SF.WATER_Y.toFixed(2)};
    vec2 rotI(vec2 p, float a, float b) { return vec2(a * p.x + b * p.y, a * p.y - b * p.x) * KU; }   // integer a, b: still periodic
    // the drawn shore: smooth profile + a little noise, so the water line wanders inside a cell (terrain and water share it)
    float shoreLine(vec4 sh, sampler2D mac, vec2 xz) { return sh.a + (texture(mac, rotI(xz, 31.0, 12.0)).a - 0.5) * 0.95 + (texture(mac, rotI(xz, 14.0, -9.0)).g - 0.5) * 0.9; }
    float hash12(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
  `;

  // ---------------------------------------------------------------------------------------------------------
  const TERRAIN_VS = /* glsl */`
    attribute vec3 aMask;     // (pad, rock, sea)
    attribute float aOrig;    // original Y (before digging)
    varying vec3 vWorldPos, vNormal, vMask;
    varying float vOrig;
    void main() {
      vec4 wp = modelMatrix * vec4(position, 1.0);
      vWorldPos = wp.xyz; vNormal = normal; vMask = aMask; vOrig = aOrig;
      gl_Position = projectionMatrix * viewMatrix * wp;
    }`;
  // Close-up patch: a fine grid round the camera on exactly the same surface (the two triangles of every cell), pushed in
  // and out by the height of the rock / soil / crust layer: ledges, crater rims and cracked lava get real relief and
  // silhouettes. No push on pads, beaches and at the patch border, so it joins the coarse mesh without a crack.
  const PATCH_VS = /* glsl */`
    attribute vec2 aIdx; uniform vec2 uPatchC; uniform float uPatchR, uPatchS, uRockAt; uniform sampler2D uShoreTex, uBurn, uMacro; uniform highp sampler2DArray uMatAlb;
    varying vec3 vWorldPos, vNormal, vMask; varying float vOrig;
    const float KV = 1.0 / 2048.0;
    vec4 corner(ivec2 c, out float dug) {                           // normal of sf_terrain.js fillRect, y; steps dug
      vec4 q = cellAt(c); float k = floor(q.b * 40.0 + 0.5); dug = k > 2.5 && k < 3.5 ? 0.0 : q.a * 255.0;
      float dx = cellY(cellAt(c + ivec2(1, 0))) - cellY(cellAt(c - ivec2(1, 0))), dz = cellY(cellAt(c + ivec2(0, 1))) - cellY(cellAt(c - ivec2(0, 1)));
      return vec4(normalize(vec3(dx / 16.0, 1.0, -dz / 16.0)), cellY(q));
    }
    float lay(vec3 u, float lod) { return textureLod(uMatAlb, u, lod).a; }
    void main() {
      vec2 xz = uPatchC - uPatchR + aIdx * uPatchS, cp = vec2(-xz.x, xz.y) / 8.0, i = floor(cp), f = cp - i; ivec2 c = ivec2(i);
      float da, db, dd, de; vec4 a = corner(c, da), b = corner(c + ivec2(1, 0), db), d = corner(c + ivec2(0, 1), dd), e = corner(c + ivec2(1, 1), de), v; float dug;
      if (f.x + f.y <= 1.0) { v = a + (b - a) * f.x + (d - a) * f.y; dug = da + (db - da) * f.x + (dd - da) * f.y; }
      else { v = e + (d - e) * (1.0 - f.x) + (b - e) * (1.0 - f.y); dug = de + (dd - de) * (1.0 - f.x) + (db - de) * (1.0 - f.y); }
      vec3 N = normalize(v.xyz), p = vec3(xz.x, v.w, xz.y); vec2 wuv = (cp + 0.5) / 256.0; vec4 sh = textureLod(uShoreTex, wuv, 0.0); float heat = textureLod(uBurn, wuv, 0.0).r;
      float slope = 1.0 - N.y, rock = max(smoothstep(0.12, 0.30, slope - uRockAt), smoothstep(0.3, 1.2, dug) * 0.75), lod = 3.0 + log2(uPatchS); vec3 w = pow(abs(N), vec3(5.0)); w /= w.x + w.y + w.z;
      float F1 = 44.0 * KV, F2 = 171.0 * KV, F3 = 58.0 * KV, h = lay(vec3(p.zy * F1, 2.0), lod) * w.x + lay(vec3(p.xz * F1, 2.0), lod) * w.y + lay(vec3(p.xy * F1, 2.0), lod) * w.z;
      h = h * 0.72 + 0.28 * (lay(vec3(p.zy * F2, 2.0), lod + 2.0) * w.x + lay(vec3(p.xz * F2, 2.0), lod + 2.0) * w.y + lay(vec3(p.xy * F2, 2.0), lod + 2.0) * w.z);
      float s = textureLod(uMacro, xz * (60.0 * KV), 2.0).g - 0.5, push = (h - 0.47) * 2.5 * rock + s * 0.45 * (1.0 - rock);
      if (heat > 0.02) push = mix(push, (lay(vec3(p.xz * F3, 5.0), lod) * w.y + lay(vec3(p.zy * F3, 5.0), lod) * w.x + lay(vec3(p.xy * F3, 5.0), lod) * w.z - 0.6) * 1.5, smoothstep(0.02, 0.2, heat));
      vec2 q = abs(xz - uPatchC) / uPatchR; push *= (1.0 - smoothstep(0.72, 0.96, max(q.x, q.y))) * smoothstep(0.5, 2.0, sh.r) * (1.0 - smoothstep(0.0, 0.05, sh.b)) * smoothstep(0.0, 0.5, v.w);
      p += N * clamp(push, -1.1, 0.75);
      vWorldPos = p; vNormal = N; vMask = vec3(0.0); vOrig = v.w + dug; gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
    }`;
  const XBOX_TERRAIN_FS = /* glsl */`
    varying vec3 vWorldPos, vNormal, vMask;
    varying float vOrig;
    uniform sampler2D uBurn;
    uniform vec3 uGrassT, uSoilT, uRockT, uDeep, uShallow;
    uniform vec3 uBed0, uBed1, uBed2, uHot0, uHot2;
    void main() {
      vec3 wp = vWorldPos, N = normalize(vNormal), V = normalize(uCamPos - wp);
      vec2 wuv = cellUv(wp);
      vec4 li = texture(uLightTex, wuv), burn = texture(uBurn, wuv);
      vec3 base;
      float slope = 1.0 - clamp(N.y, 0.0, 1.0), rock = smoothstep(0.12, 0.42, slope + vMask.y * 0.05);
      vec3 grass = uGrassT * vec3(0.20, 0.34, 0.12);
      vec3 bed = mix(uBed0, mix(uBed1, uBed2, 0.35), 0.35 + 0.65 * sin(wp.y * 0.12) * 0.5 + 0.325);
      base = mix(grass, bed * uRockT, max(rock, smoothstep(0.3, 1.4, max(vOrig - wp.y, 0.0))));
      base = mix(base, uSoilT * vec3(0.32, 0.27, 0.20), smoothstep(0.48, 0.70, slope) * (1.0 - rock));
      float grain = hash12(floor(wp.xz * 8.0 + wp.y * 0.13)), grain2 = hash12(floor(wp.xz * 27.0 - wp.y * 0.09));
      float strata = 0.82 + 0.18 * sin(wp.y * 0.48 + grain * 1.7);
      base *= mix(0.82 + grain * 0.26 + grain2 * 0.10, strata * (0.80 + grain2 * 0.30), rock);
      float pad = vMask.x, sea = vMask.z;
      base = mix(base, vec3(0.27, 0.28, 0.27) * (0.86 + grain2 * 0.20), pad);
      base = mix(base, mix(uDeep, uShallow, 0.15) * 0.45, sea);
      float scorch = burn.g;
      base = mix(base, vec3(0.035, 0.025, 0.02), scorch * 0.7);
      float ao = mix(0.68, 1.0, max(li.b, 0.0));
      N = normalize(N + vec3(grain - 0.5, 0.0, grain2 - 0.5) * rock * 0.20);
      vec3 col = shade(toLin(base), 0.86, 0.0, N, N, V, wp, ao);
      col += mix(uHot0, uHot2, burn.r) * burn.r * 0.75;
      gl_FragColor = vec4(applyAtmosphereFog(col, wp), 1.0);
    }`;
  const TERRAIN_FS = /* glsl */`
    varying vec3 vWorldPos, vNormal, vMask;
    varying float vOrig;
    uniform vec2 uPatchC; uniform float uPatchR;
    uniform highp sampler2DArray uMatAlb;
    uniform highp sampler2DArray uMatNrm;
    uniform sampler2D uMacro, uBurn, uWaves;
    uniform vec3 uGrassT, uSoilT, uRockT, uDeep, uShallow, uBed0, uBed1, uBed2, uBed3, uDry0, uDry1;
    uniform float uLush, uMono, uRockAt, uGlint, uFarRough, uDeckLit;
    uniform vec3 uHot0, uHot1, uHot2, uNeon;      // per planet (look 3, second pass): the heat ramp of fresh digs, glowing pad markings
    struct Mat { vec3 c; float h; vec3 n; float r; float ao; };     // n = world-space offset added to the mesh normal
    Mat flatMat(vec2 uv, float L) {
      vec4 a = texture(uMatAlb, vec3(uv, L)), b = texture(uMatNrm, vec3(uv, L)); vec2 n = b.xy * 2.0 - 1.0;
      return Mat(toLin(a.rgb), a.a, vec3(n.x, 0.0, n.y), b.z, b.w);
    }
    Mat blendMat(Mat a, Mat b, float k) { return Mat(mix(a.c, b.c, k), mix(a.h, b.h, k), mix(a.n, b.n, k), mix(a.r, b.r, k), mix(a.ao, b.ao, k)); }
    Mat triMat(vec3 p, vec3 N, float f, float L) {
      vec3 w = pow(abs(N), vec3(5.0)); w /= w.x + w.y + w.z;
      Mat m = Mat(vec3(0.0), 0.0, vec3(0.0), 0.0, 0.0);
      if (w.x > 0.02) { vec3 u = vec3(p.zy * f, L); vec4 a = texture(uMatAlb, u), b = texture(uMatNrm, u); vec2 n = b.xy * 2.0 - 1.0; m.c += toLin(a.rgb) * w.x; m.h += a.a * w.x; m.n += vec3(0.0, n.y, n.x) * w.x; m.r += b.z * w.x; m.ao += b.w * w.x; }
      if (w.y > 0.02) { vec3 u = vec3(p.xz * f, L); vec4 a = texture(uMatAlb, u), b = texture(uMatNrm, u); vec2 n = b.xy * 2.0 - 1.0; m.c += toLin(a.rgb) * w.y; m.h += a.a * w.y; m.n += vec3(n.x, 0.0, n.y) * w.y; m.r += b.z * w.y; m.ao += b.w * w.y; }
      if (w.z > 0.02) { vec3 u = vec3(p.xy * f, L); vec4 a = texture(uMatAlb, u), b = texture(uMatNrm, u); vec2 n = b.xy * 2.0 - 1.0; m.c += toLin(a.rgb) * w.z; m.h += a.a * w.z; m.n += vec3(n.x, n.y, 0.0) * w.z; m.r += b.z * w.z; m.ao += b.w * w.z; }
      return m;
    }
    // rock layers: brown, tan, red and grey beds by height, bent a little by the macro noise
    vec3 strata(float y, vec4 mac) {
      float q = y + (mac.r - 0.5) * 22.0 + (mac.b - 0.5) * 9.0;
      float a = texture(uMacro, vec2(0.37, q * 0.00115)).a, b = texture(uMacro, vec2(0.71, q * 0.0052)).a, c = texture(uMacro, vec2(0.13, q * 0.0019)).g;
      vec3 k = mix(uBed0, uBed1, smoothstep(0.30, 0.68, a));                          // the planet's beds (PLANET_GROUND)
      k = mix(k, uBed2, smoothstep(0.50, 0.66, c) * 0.85);
      k = mix(k, uBed3, smoothstep(0.56, 0.72, texture(uMacro, vec2(0.53, q * 0.0014)).a) * 0.7);
      return toLin(k) * (0.66 + 0.68 * smoothstep(0.30, 0.64, b));
    }
    void main() {
      vec3 wp = vWorldPos, gN = normalize(vNormal), V = normalize(uCamPos - wp);
      #ifndef PATCH
        // the close-up patch draws this. The two overlap by a pixel and a half: with MSAA a pixel on the patch's edge
        // whose centre lies inside was dropped here whole, the patch covered only part of it, and the sky showed through
        // as a dashed line along the edge (look 3)
        vec2 pq = abs(wp.xz - uPatchC); float pe = max(pq.x, pq.y); if (pe < uPatchR - min(fwidth(pe) * 1.5, 4.0)) discard;
      #endif
      float dist = length(uCamPos - wp);
      vec2 wuv = cellUv(wp), cp = wuv * 256.0 - 0.5;
      vec4 sh = texture(uShoreTex, wuv), li = texture(uLightTex, wuv), mac = texture(uMacro, wuv);
      vec2 burn = texture(uBurn, wuv).rg; float heat = burn.r, scorch = burn.g;
      float fine = texture(uMacro, rotI(wp.xz, 11.0, 6.0)).a, fine2 = texture(uMacro, rotI(wp.xz, 37.0, -23.0)).g;
      float shoreY = shoreLine(sh, uMacro, wp.xz), slope = 1.0 - clamp(gN.y, 0.0, 1.0), near = 1.0 - smoothstep(60.0, 420.0, dist);

      // ---- grass: two scales, dry / lush / wooded patches over the whole world
      Mat m = flatMat(wp.xz * (92.0 * KU), 0.0);
      vec3 g2 = toLin(texture(uMatAlb, vec3(rotI(wp.xz, 21.0, 13.0), 0.0)).rgb), g3 = toLin(texture(uMatAlb, vec3(rotI(wp.xz, 5.0, -4.0), 0.0)).rgb);
      m.c = mix(m.c, g2, mix(0.35, 0.75, 1.0 - near)) * (0.62 + g3 * 3.4);
      float dry = smoothstep(0.40, 0.68, mac.r + (fine - 0.5) * 0.22), wood = smoothstep(0.53, 0.66, mac.g + (fine2 - 0.5) * 0.16) * uLush;
      m.c *= mix(uDry0, uDry1, dry);
      m.c = mix(m.c, m.c * vec3(0.34, 0.50, 0.36), wood * 0.85);
      m.c = mix(m.c, vec3(dot(m.c, vec3(0.30, 0.60, 0.10))), uMono) * uGrassT * (0.86 + 0.5 * clamp(li.a, -0.5, 0.5));

      // ---- the planet's second ground (cell kind 5, Chemical's sludge): sand layer, edges cut like the pads
      {
        ivec2 i0 = ivec2(floor(cp)); vec2 f0 = cp - vec2(i0);
        vec4 k4 = vec4(cellAt(i0).b, cellAt(i0 + ivec2(1, 0)).b, cellAt(i0 + ivec2(0, 1)).b, cellAt(i0 + ivec2(1, 1)).b);
        vec4 am = 1.0 - step(0.5, abs(k4 * 40.0 - 5.0));
        if (am.x + am.y + am.z + am.w > 0.0) {
          vec2 sf2 = smoothstep(0.0, 1.0, f0); float alt = mix(mix(am.x, am.y, sf2.x), mix(am.z, am.w, sf2.x), sf2.y);
          Mat al = flatMat(wp.xz * (64.0 * KU), 3.0); alt = smoothstep(0.30, 0.70, alt + (al.h - m.h) * 0.3 + (fine - 0.5) * 0.25);
          m = blendMat(m, al, alt);
        }
      }

      // ---- bare soil: worn patches, the fringe under cliffs
      float soilW = smoothstep(0.605, 0.690, mac.b + (fine - 0.5) * 0.20 + slope * 0.55 - wood * 0.1);
      Mat soil = flatMat(wp.xz * (118.0 * KU), 1.0); soil.c = mix(soil.c, m.c * 0.9, 0.30) * uSoilT * (0.7 + 0.7 * fine2);
      float hb = smoothstep(0.0, 0.22, soilW * 1.25 + soil.h * 0.35 - m.h * 0.35 - 0.2); m = blendMat(m, soil, hb * 0.92);

      // ---- cliffs
      float depthDelta = max(0.0, vOrig - wp.y), dug = smoothstep(0.12, 0.85, depthDelta + (fine - 0.5) * 0.5);
      float rockW = smoothstep(0.145, 0.30, slope - uRockAt + (fine - 0.5) * 0.14 + (mac.b - 0.5) * 0.10 + vMask.y * 0.035 + smoothstep(90.0, 190.0, wp.y) * 0.14);   // uRockAt: snow lies on steeper ground than grass
      if (rockW > 0.0 || dug > 0.0) {
        Mat rk = triMat(wp, gN, 44.0 * KU, 2.0);
        if (dist < 260.0 && uDetail > 0.5) { Mat rd = triMat(wp, gN, 171.0 * KU, 2.0); float k = 1.0 - smoothstep(120.0, 260.0, dist); rk.n += rd.n * 0.8 * k; rk.c *= mix(1.0, 0.55 + rd.h * 0.9, k * 0.8); rk.ao *= mix(1.0, rd.ao, k); }
        vec3 bed = strata(wp.y, mac) * uRockT;
        float lum = dot(rk.c, vec3(0.30, 0.59, 0.11));
        rk.c = mix(rk.c * uRockT * vec3(1.02, 0.94, 0.86), bed * (0.30 + lum * 2.9), mix(0.42, 0.90, dug));
        // moss and grass keep the ledges
        float ledge = smoothstep(0.80, 0.93, gN.y + rk.n.y * 0.25 + (fine - 0.5) * 0.2) * (1.0 - dug) * uLush; rk.c = mix(rk.c, m.c, ledge * 0.7);
        m = blendMat(m, rk, rockW * (1.0 - dug));
        // ---- carved ground: soil and rubble on the floor, strata on the walls (never black basalt)
        if (dug > 0.0) {
          Mat fl = flatMat(wp.xz * (71.0 * KU), 1.0), rb = flatMat(rotI(wp.xz, 47.0, 22.0), 2.0);
          fl.c *= uSoilT * vec3(1.12, 1.0, 0.9); rb.c = rb.c * mix(vec3(1.0), bed * 4.0, 0.6); fl = blendMat(fl, rb, smoothstep(0.50, 0.62, fine2 + rb.h * 0.25 - 0.1));
          fl = blendMat(fl, rk, smoothstep(0.10, 0.24, slope + (fine - 0.5) * 0.12)); m = blendMat(m, fl, dug);
        }
      }
      // scorched ring round fresh hits, ash in the hollows; keeps the soil readable
      float ash = scorch * (0.45 + 0.75 * fine2); m.c = mix(m.c, m.c * vec3(0.30, 0.26, 0.25) + 0.002, clamp(ash, 0.0, 0.80) * mix(1.0, 0.38, dug));

      // ---- beaches: coast tiles and everything just under the water line
      float beach = (1.0 - smoothstep(0.05, 0.42, shoreY)) * (1.0 - smoothstep(0.6, 2.6, wp.y + (fine2 - 0.5) * 1.6));
      float bed2 = smoothstep(WATER_Y + 0.10, WATER_Y - 0.5, shoreY), sandW = max(beach, bed2 * (1.0 - smoothstep(0.45, 0.55, sh.b)));
      if (sandW > 0.0) {
        Mat sd = flatMat(wp.xz * (230.0 * KU), 3.0); sd.c *= mix(vec3(1.0), uSoilT, 0.6) * (0.75 + 0.4 * mac.r); sd.c = mix(sd.c, soil.c * 0.9, smoothstep(0.55, 0.75, fine2) * 0.5);
        m = blendMat(m, sd, smoothstep(0.1, 0.6, sandW + (sd.h - m.h) * 0.25));
      }

      // ---- pads, quays and roads (kind 3 cells; A of the cell texture: 1 = road along x, 2 = along y + offset)
      float pad = smoothstep(0.46, 0.54, sh.b); vec3 lamps = vec3(0.0);
      if (pad > 0.0) {
        Mat pd = flatMat(wp.xz * (96.0 * KU), 4.0); ivec2 ci = ivec2(floor(cp + 0.5)); vec4 ce = cellAt(ci); float code = floor(ce.a * 255.0 + 0.5);
        pd.c = mix(vec3(dot(pd.c, vec3(0.33))), pd.c, 0.8); pd.c = mix(pd.c, vec3(0.215, 0.21, 0.195), 0.25 + 0.45 * smoothstep(80.0, 600.0, dist)); pd.c *= 0.80 + 0.45 * mac.r; pd.c = mix(pd.c, pd.c * (0.75 + 0.5 * hash12(vec2((ci / 2) & 127))), 0.35);
        vec3 paint = vec3(0.0); float pk = 0.0, aa = clamp(fwidth(cp.x) + fwidth(cp.y), 0.002, 0.5);
        if (code > 0.5 && code < 250.0) {                                         // road: asphalt, dashed centre line, edge lines
          bool alongX = code < 100.0; float w = floor(mod(code, 100.0) / 20.0), off = mod(mod(code, 100.0), 20.0) * 0.5 - 4.5;   // w cells wide, off = cell - centre
          float lat = (alongX ? cp.y - float(ci.y) : cp.x - float(ci.x)) + off, lon = alongX ? cp.x : cp.y, hw = w * 0.5;
          pd.c = mix(pd.c, vec3(0.052, 0.052, 0.056) * (0.6 + 0.9 * fine2) * (0.7 + pd.h * 0.5), smoothstep(hw - 0.12, hw - 0.18, abs(lat)));
          float c1 = (1.0 - smoothstep(0.025, 0.025 + aa, abs(lat))) * step(fract(lon * 0.5), 0.55), e1 = 1.0 - smoothstep(0.018, 0.018 + aa, abs(abs(lat) - (hw - 0.28)));
          paint = mix(vec3(0.55, 0.55, 0.50), vec3(0.62, 0.40, 0.06), step(e1, c1)); pk = max(c1, e1) * 0.75;
        } else {                                                                  // open pad: landing circles, hatched boxes, taxi lines
          vec2 bl = floor(cp / 8.0), f = cp - (bl + 0.5) * 8.0; float r = hash12(mod(bl, 32.0) + 3.0), d = length(f);
          float line = 0.0;
          if (r > 0.62) { line = 1.0 - smoothstep(0.035, 0.035 + aa, abs(d - 2.3)); line = max(line, (1.0 - smoothstep(0.03, 0.03 + aa, abs(abs(f.x) - 0.45))) * step(abs(f.y), 0.9)); line = max(line, (1.0 - smoothstep(0.03, 0.03 + aa, abs(f.y))) * step(abs(f.x), 0.45)); }
          else if (r > 0.34) { vec2 q = abs(f); float b = max(q.x, q.y); line = 1.0 - smoothstep(0.03, 0.03 + aa, abs(b - 2.6)); line = max(line, step(b, 2.6) * step(2.2, b) * smoothstep(0.4, 0.5, abs(fract((f.x + f.y) * 1.6) - 0.5) * 2.0 - 0.1) * 0.7); }
          else line = (1.0 - smoothstep(0.03, 0.03 + aa, abs(f.x))) * step(fract(cp.y), 0.6);
          paint = r > 0.62 ? vec3(0.60, 0.40, 0.06) : vec3(0.50, 0.36, 0.08); pk = line * 0.6;
        }
        pk *= smoothstep(0.30, 0.55, fine2 + pd.h * 0.3) * smoothstep(0.96, 0.99, sh.b) * (1.0 - smoothstep(350.0, 900.0, dist));
        pd.c = mix(pd.c, paint, pk);
        float lip = smoothstep(0.56, 0.60, sh.b) * (1.0 - smoothstep(0.80, 0.86, sh.b)); pd.c *= 1.0 + lip * 0.55;   // kerb
        float wall = smoothstep(-0.08, -0.22, wp.y); pd.c = mix(pd.c, pd.c * vec3(0.30, 0.36, 0.28), wall * 0.85);      // quay wall, weed at the water
        // blasted pads: broken slabs over soil
        float broken = smoothstep(0.30, 0.75, scorch + (fine2 - 0.5) * 0.5); pd = blendMat(pd, soil, broken * 0.75); pd.c *= 1.0 - 0.72 * clamp(ash * 1.2, 0.0, 1.0);
        lamps = (paint.b < paint.r * 0.5 ? uNeon.zyx : uNeon) * (pk * pad * (1.0 - broken) * 3.2);      // uNeon: the markings are light strips (Death Star, Plastic); amber lines take the mirrored colour
        m = blendMat(m, pd, pad);
      }

      // close range: two finer octaves of the same stuff, so nothing near the ship is a magnified texture
      if (dist < 70.0 && uDetail > 0.5) {
        float L = max(rockW, dug * smoothstep(0.08, 0.2, slope)) > 0.4 ? 2.0 : pad > 0.5 ? 4.0 : sandW > 0.5 ? 3.0 : 1.0, q1 = 1.0 - smoothstep(34.0, 70.0, dist), q2 = 1.0 - smoothstep(9.0, 24.0, dist);
        Mat d1 = triMat(wp.yzx, gN.yzx, 521.0 * KU, L), d2 = triMat(wp, gN, 1697.0 * KU, L); float l1 = dot(d1.c, vec3(0.33)) / 0.16, l2 = dot(d2.c, vec3(0.33)) / 0.16; if (L > 3.5) { l1 /= 1.5; l2 /= 1.5; } if (L > 2.5 && L < 3.5) { l1 /= 2.4; l2 /= 2.4; } if (L < 1.5) { l1 *= 1.9; l2 *= 1.9; }
        m.c *= mix(1.0, clamp(0.22 + 0.80 * l1, 0.35, 1.9), q1 * 0.75) * mix(1.0, clamp(0.25 + 0.78 * l2, 0.4, 1.8), q2 * 0.7); m.n += (d1.n.zxy * q1 * 0.75 + d2.n * q2 * 0.6); m.ao *= mix(1.0, d1.ao, q1 * 0.8);
      }

      // wet sand and rock at the water line
      float wet = smoothstep(WATER_Y + 0.34, WATER_Y - 0.02, shoreY) * (1.0 - pad) * (1.0 - smoothstep(0.02, 0.15, depthDelta));
      m.c *= 1.0 - 0.52 * wet; m.r = mix(m.r, 0.22, wet * 0.8);

      vec3 N = normalize(gN + m.n * mix(0.35, 1.0, near)); float ao = pow(max(li.b, 0.12), mix(0.80, 0.42, dug)) * mix(1.0, m.ao, 0.35 + 0.45 * near) * (1.0 + 0.25 * dug);   // carved walls keep some sky light

      // ---- lava: the crust layer's cracks stay hot longest; cell-sized blocks of temperature suit the grid
      vec3 emis = vec3(0.0);
      if (heat > 0.012) {
        Mat cr = triMat(wp + vec3(uTime * 0.05, 0.0, uTime * 0.035) * heat, gN, 58.0 * KU, 5.0);
        if (dist < 240.0) { Mat c2 = triMat(wp, gN, 203.0 * KU, 5.0); float q = 1.0 - smoothstep(110.0, 240.0, dist); cr.h = mix(cr.h, clamp(cr.h * 0.66 + c2.h * 0.50, 0.0, 1.0), q); cr.n += c2.n * 0.7 * q; cr.c *= mix(1.0, 0.6 + c2.h * 0.7, q); }
        vec3 bc = floor(wp * 0.62 + 0.37); float block = hash12(mod(bc.xz, 1270.0) + bc.y * 17.0);
        float hot = heat * 0.90 + (block - 0.5) * 0.20 * smoothstep(0.02, 0.2, heat) - cr.h * (1.10 - 0.06 * heat);
        float k = smoothstep(0.02, 0.16, heat); m.c = mix(m.c, cr.c * 0.75, k); N = normalize(mix(N, gN + cr.n, k)); m.r = mix(m.r, 0.8, k);
        float t = clamp(hot * 1.75 + 0.10 * sin(uTime * 2.3 + wp.x * (90.0 * KW) + wp.z * (70.0 * KW)) * heat, 0.0, 1.0);
        emis = mix(uHot0, uHot1, smoothstep(0.10, 0.55, t)); emis = mix(emis, uHot2, smoothstep(0.60, 1.05, t));      // Earth: red, orange, white-yellow
        emis = emis * smoothstep(0.0, 0.20, t) + uHot0 * 0.2 * heat * k;
      }

      // deck lights (uDeckLit, the Death Star): a small lamp on some corners of the deck plates (368 plates across the
      // world), cyan, amber or magenta, with a pool of light on the plate. Far away a lamp is wider than it is, and as
      // much dimmer, so it fades instead of flickering.
      if (uDeckLit > 0.0 && dist < 1000.0) {
        float gw = (1.0 - pad) * (1.0 - max(rockW, dug)) * (1.0 - hb * 0.92);
        if (gw > 0.05) {
          vec2 lp = wp.xz * (368.0 * KU), lc = floor(lp + 0.5); float lr = hash12(mod(lc, 368.0) + 5.0);
          if (lr > 0.80) {
            float du = length(lp - lc) * (2048.0 / 368.0), rad = max(0.20, length(fwidth(wp.xz)) * 1.1);
            vec3 lcol = lr > 0.965 ? vec3(1.3, 0.25, 0.9) : lr > 0.92 ? vec3(1.3, 0.8, 0.25) : vec3(0.25, 1.0, 1.35);
            lamps += lcol * (uDeckLit * gw * (1.0 - smoothstep(450.0, 1000.0, dist))) * ((1.0 - smoothstep(rad * 0.5, rad, du)) * 10.0 * min(1.0, pow(0.20 / rad, 1.5)) + m.c * exp(-du * du * 0.9) * 1.6);
          }
        }
      }
      // gloss seen from afar is spread by the bumps the eye no longer resolves: a wide sheen, not a lost pin-point (uFarRough)
      float rr = clamp(m.r, 0.05, 1.0); rr = min(1.0, sqrt(rr * rr + uFarRough * (1.0 - near)));
      vec3 col = shade(m.c, rr, 0.0, N, gN, V, wp, ao) + emis + lamps * (1.0 - smoothstep(0.02, 0.2, heat));
      // snow and frost sparkle (uGlint, per planet): grains that catch the sun, each for a narrow range of eye directions
      if (uGlint > 0.0 && dist < 150.0) {
        vec2 gq = wp.xz * (18432.0 * KU) + 3.0 * wp.y, gi = mod(floor(gq), 18432.0); float gr = hash12(gi)     /* 9 grains a unit, the same in every wrap tile */, gd = length(fract(gq) - 0.5 - (vec2(hash12(gi + 17.0), hash12(gi + 41.0)) - 0.5) * 0.6);
        float flash = pow(max(1.0 - abs(fract(gr * 13.0 + dot(V, vec3(3.1, 1.7, 2.3)) * 2.2) - 0.5) * 2.0, 0.0), 9.0);
        col += uSunCol * (uGlint * 0.55 * flash * step(0.80, gr) * (1.0 - smoothstep(0.05, 0.16, gd)) * (1.0 - smoothstep(50.0, 150.0, dist)) * (1.0 - dug) * (1.0 - pad)
          * smoothstep(-3.4, -0.75, wp.y - li.r) * max(dot(gN, uSun1Dir), 0.0) * (1.0 - smoothstep(0.02, 0.2, heat)));
      }

      // ---- under water: caustics, then absorption along the way down and up (red goes first)
      float wd = min(mix(WATER_Y - wp.y, WATER_Y - sh.r, smoothstep(0.4, 2.0, WATER_Y - wp.y)), mix(WATER_Y - shoreY, 9.0, smoothstep(0.02, 0.4, sh.b)));
      if (wd > 0.0) {
        vec2 c1 = rotI(wp.xz, 150.0, 41.0) + uTime * 0.021, c2 = rotI(wp.xz, 121.0, -77.0) - uTime * 0.017;
        float ca = min(texture(uWaves, c1).b, texture(uWaves, c2).b); col *= 0.72 + 1.9 * smoothstep(0.42, 0.95, ca) * exp(-wd * 0.55) * near;
        float path = wd * (1.0 + 1.0 / max(V.y, 0.22)); vec3 T = exp(-path * vec3(0.52, 0.135, 0.105));
        float lit = 0.75;
        vec3 body = mix(uShallow, uDeep, 1.0 - exp(-wd * 0.24)) * lit; col = col * T + body * (1.0 - T);
      }
      gl_FragColor = vec4(applyAtmosphereFog(col, wp), 1.0);
    }`;

  // One material each for the whole session (a map change only updates the planet's colours): no shader recompiles
  let terrainMat = null, waterMat = null, patchMat = null;
  const PATCH = { uPatchC: { value: new THREE.Vector2() }, uPatchR: { value: 0 }, uPatchS: { value: 1 } };
  function setLook(m, L) {
    const u = m.uniforms, set = (k, a) => { if (u[k]) u[k].value.fromArray(a); };
    set('uGrassT', L.grass); set('uSoilT', L.soil); set('uRockT', L.rock); set('uDeep', L.water); set('uShallow', L.shallow);
    set('uBed0', L.bed0); set('uBed1', L.bed1); set('uBed2', L.bed2); set('uBed3', L.bed3); set('uDry0', L.dry0); set('uDry1', L.dry1);
    if (u.uLush) { u.uLush.value = L.lush; u.uMono.value = L.mono; u.uRockAt.value = L.rockAt || 0; u.uGlint.value = L.glint || 0; u.uFarRough.value = L.farRough || 0; u.uDeckLit.value = L.deckLit || 0; }
    set('uHot0', L.hot0); set('uHot1', L.hot1); set('uHot2', L.hot2); set('uNeon', L.neon);
    return m;
  }
  SF.terrainMaterial = function () {
    const T = SF.gfx.tex, L = SF.gfx.look || SF.PLANET_LOOK.EARTH, v = (a) => ({ value: new THREE.Vector3().fromArray(a) });
    if (terrainMat) return setLook(terrainMat, L);
    const xbox = !!root.__STARFIGHTER_XBOX__;
    return terrainMat = new THREE.ShaderMaterial({
      uniforms: SF.gfx.sharedUniforms({
        uMatAlb: { value: T.albedo }, uMatNrm: { value: T.normal }, uMacro: { value: T.macro }, uWaves: { value: T.waves },
        uBurn: { value: burn.tex }, uCellTex: { value: SF.gfx.fields.cellTex }, uPatchC: PATCH.uPatchC, uPatchR: PATCH.uPatchR, uPatchS: PATCH.uPatchS,
        uGrassT: v(L.grass), uSoilT: v(L.soil), uRockT: v(L.rock), uDeep: v(L.water), uShallow: v(L.shallow), uLush: { value: L.lush }, uMono: { value: L.mono }, uRockAt: { value: L.rockAt || 0 }, uGlint: { value: L.glint || 0 },
        uFarRough: { value: L.farRough || 0 }, uDeckLit: { value: L.deckLit || 0 }, uHot0: v(L.hot0), uHot1: v(L.hot1), uHot2: v(L.hot2), uNeon: v(L.neon),
        uBed0: v(L.bed0), uBed1: v(L.bed1), uBed2: v(L.bed2), uBed3: v(L.bed3), uDry0: v(L.dry0), uDry1: v(L.dry1),
      }),
      vertexShader: TERRAIN_VS,
      fragmentShader: SF.gfx.GLSL_COMMON + SF.GLSL_CELL + GLSL_K + (xbox ? XBOX_TERRAIN_FS : TERRAIN_FS),
    });
  };

  // the close-up patch: one mesh for the session, shares the terrain's uniforms. step: units between vertices
  class TerrainPatch {
    constructor(scene) {
      const base = SF.terrainMaterial(); patchMat = patchMat || new THREE.ShaderMaterial({ uniforms: base.uniforms, defines: { PATCH: 1 }, vertexShader: SF.GLSL_CELL + PATCH_VS, fragmentShader: base.fragmentShader });
      this.mesh = new THREE.Mesh(new THREE.BufferGeometry(), patchMat); this.mesh.frustumCulled = false; this.mesh.name = 'patch'; scene.add(this.mesh); SF.gfx.patchR = PATCH.uPatchR; SF.gfx.noReflect.push(this.mesh); this.on = true; this.step = 0; this.setStep(1);
    }
    setStep(step) {                                          // 0 = off (Low)
      if (this.step === step) return; this.step = step; if (!step) { this.mesh.visible = false; PATCH.uPatchR.value = 0; return; }
      const R = this.R = 112, n = Math.round(2 * R / step), a = new Float32Array((n + 1) * (n + 1) * 2), I = new Uint32Array(n * n * 6); let k = 0;
      for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) { a[k++] = i; a[k++] = j; } k = 0;
      for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const p = j * (n + 1) + i, q = p + 1, r = p + n + 1, s = r + 1; I[k++] = p; I[k++] = r; I[k++] = s; I[k++] = p; I[k++] = s; I[k++] = q; }   // split like the cells (p-s)
      const g = new THREE.BufferGeometry(); g.setAttribute('aIdx', new THREE.BufferAttribute(a, 2)); g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(a.length / 2 * 3), 3)); g.setIndex(new THREE.BufferAttribute(I, 1)); this.mesh.geometry.dispose(); this.mesh.geometry = g; PATCH.uPatchS.value = step;
    }
    update(cam, show) {
      const on = !!this.step && show && cam.y < 190; this.mesh.visible = on; PATCH.uPatchR.value = on ? this.R : 0;
      if (on) PATCH.uPatchC.value.set(Math.round(cam.x / 8) * 8, Math.round(cam.z / 8) * 8);
    }
  }
  SF.TerrainPatch = TerrainPatch;

  // ---------------------------------------------------------------------------------------------------------
  // Water: one plane at SF.WATER_Y. The shore is where the smooth ground (B-spline of the cells) and the drawn mesh
  // both lie under it, so there is no cell staircase and no rim: everything fades in with depth. The sea bed below is
  // already tinted by the terrain shader; this pass adds the mirror, the sun's glitter and foam (premultiplied).
  const WATER_VS = /* glsl */`
    varying vec3 vWorldPos; varying vec4 vRefl; uniform mat4 uReflMat;
    void main() {
      vec4 wp = modelMatrix * vec4(position, 1.0); vWorldPos = wp.xyz; vRefl = uReflMat * wp;
      gl_Position = projectionMatrix * viewMatrix * wp;
    }`;
  const WATER_FS = /* glsl */`
    varying vec3 vWorldPos; varying vec4 vRefl;
    uniform sampler2D uRefl, uWaves, uMacro; uniform float uReflOn; uniform vec3 uDeep, uShallow; uniform vec4 uWake[28]; uniform int uWakeN;
    void main() {
      vec3 wp = vWorldPos; vec2 wuv = cellUv(wp); vec4 sh = texture(uShoreTex, wuv);
      float depth = min(WATER_Y - meshY(wuv * 256.0 - 0.5), mix(WATER_Y - shoreLine(sh, uMacro, wp.xz), 9.0, smoothstep(0.02, 0.4, sh.b)));
      if (depth <= 0.0) discard;
      vec3 to = uCamPos - wp; float dist = length(to); vec3 V = to / dist;
      float open = smoothstep(0.02, 0.45, sh.g), calm = mix(0.34, 1.0, open);          // rivers and bays are calmer
      // three drifting layers; the mips flatten what is too far to resolve, the glitter gets wider instead
      vec2 a = texture(uWaves, rotI(wp.xz, 17.0, 6.0) + uTime * vec2(0.0075, 0.0045)).xy * 2.0 - 1.0;
      vec2 b = texture(uWaves, rotI(wp.xz, 41.0, -27.0) + uTime * vec2(-0.011, 0.016)).xy * 2.0 - 1.0;
      vec4 hi = texture(uWaves, rotI(wp.xz, 163.0, 88.0) + uTime * vec2(0.038, -0.027)); vec2 c = hi.xy * 2.0 - 1.0;
      vec2 d4 = texture(uWaves, rotI(wp.xz, 421.0, -190.0) + uTime * vec2(-0.06, 0.07)).xy * 2.0 - 1.0;
      vec2 sl = (a * 0.115 + b * 0.085 + c * 0.075 + d4 * 0.055) * calm;
      // swell on the open sea (look 3): three long trains, whole numbers of waves per world (33, 48 and 66 units long),
      // gone in bays and far away where they would shimmer
      { float o = open * open * (1.0 - smoothstep(380.0, 950.0, dist)); vec2 k1 = vec2(29.0, 11.0), k2 = vec2(-13.0, 41.0), k3 = vec2(53.0, -31.0);
        sl += (normalize(k1) * cos(dot(wp.xz, k1) * KW + uTime * 0.55) * 0.036 + normalize(k2) * cos(dot(wp.xz, k2) * KW - uTime * 0.71) * 0.027 + normalize(k3) * cos(dot(wp.xz, k3) * KW + uTime * 0.93) * 0.018) * o; }
      vec3 N = normalize(vec3(sl.x, 1.0, sl.y));
      float far = smoothstep(30.0, 900.0, dist), nv = max(dot(N, V), 0.0);
      float F = 0.02 + 0.98 * pow(1.0 - nv, 5.0) / (1.0 + (0.45 + 1.5 * far) * calm);

      // mirror: the reflection image, pushed around by the ripples and smeared downwards like real water
      vec3 R = reflect(-V, N); R.y = abs(R.y) + 0.02; vec3 refl;
      if (uReflOn > 0.5) {
        vec2 uv = vRefl.xy / vRefl.w, k = vec2(0.34, 0.85) * clamp(26.0 / (dist + 12.0), 0.035, 1.0); uv += sl * k * vec2(1.0, 1.0);
        float st = (0.006 + 0.030 * calm) * mix(0.55, 1.0, far), lod = 0.4 + 2.0 * calm * smoothstep(0.0, 500.0, dist); refl = vec3(0.0); float wt = 0.0;
        for (int i = 0; i < 5; i++) { float q = float(i) / 4.0, w = 1.0 - 0.62 * q; vec2 u2 = uv - vec2((c.x + d4.x) * 0.010 * q * calm, st * q * q * 1.8); refl += textureLod(uRefl, clamp(u2, 0.002, 0.998), lod).rgb * w; wt += w; }
        refl = min(refl / wt, vec3(9.0));
      } else refl = skyRefl(R);

      vec2 vis = sunVis(vec3(wp.x, wp.y + 0.2, wp.z), vec3(0.0, 1.0, 0.0));
      // sun glitter: GGX on the ripples; sharp sparkles near, a wider path far away. The magenta sun adds its own
      float al = mix(0.035, 0.17, far) * mix(0.6, 1.0, calm); vec3 H = normalize(uSun1Dir + V), H2 = normalize(uSun2Dir + V);
      float sp = min(ggx(max(dot(N, H), 0.0), al), 90.0) * (0.02 + 0.98 * pow(1.0 - max(dot(H, V), 0.0), 5.0));
      float spark = mix(smoothstep(0.35, 0.95, hi.b + (c.x + d4.y) * 0.35) * 2.2, 1.0, smoothstep(60.0, 420.0, dist));
      vec3 glit = uSunCol * vis.x * min(sp * spark * 0.55, 7.0) + uSun2Col * vis.y * min(ggx(max(dot(N, H2), 0.0), al * 1.2), 30.0) * 0.09;

      // body: light scattered back out of the water, brighter through the crests toward the sun
      float crest = clamp(0.5 + dot(sl, normalize(uSun1Dir.xz)) * 3.0, 0.0, 1.0), thru = pow(max(dot(-V.xz, normalize(uSun1Dir.xz)), 0.0), 2.0);
      vec3 body = mix(uShallow, uDeep, 1.0 - exp(-depth * 0.24)) * (0.30 + 0.45 * vis.x + crest * (0.35 + 1.1 * thru) * vis.x) + uShallow * pointLights(wp, N) * 0.5;
      float bodyA = (1.0 - exp(-depth * 0.42)) * 0.97;

      // foam: a torn lace on the shore, two slow lines rolling in, sparse whitecaps on the open sea
      float n1 = texture(uWaves, rotI(wp.xz, 73.0, 31.0) + uTime * 0.004).a, n2 = texture(uWaves, rotI(wp.xz, 233.0, -97.0) - uTime * 0.009).a, wide = texture(uMacro, rotI(wp.xz, 9.0, 4.0)).g;
      float lace = mix(0.35, 1.0, open) * smoothstep(0.34, 0.06, depth * 0.9 + (0.5 - n1) * 0.9 + (0.5 - n2) * 0.8) * 0.9;
      float ph = depth * 0.80 - uTime * 0.14 + n1 * 1.2, roll = pow(0.5 + 0.5 * sin(ph * 6.28318), 14.0) * smoothstep(1.9, 0.4, depth) * smoothstep(0.50, 0.72, n2 + n1 * 0.25) * 0.65 * mix(0.2, 1.0, open);
      float cap = smoothstep(0.70, 0.86, texture(uWaves, rotI(wp.xz, 23.0, -11.0) + uTime * vec2(0.010, 0.013)).b + (n2 - 0.5) * 0.45) * smoothstep(0.52, 0.66, wide) * open * smoothstep(0.35, 0.65, n2);
      // the fighter's wake: two spreading arms and a churned middle along its last two seconds over the water (xy = place, z = age, w = strength)
      float wake = 0.0;
      if (uWakeN > 1) for (int i = 0; i < 27; i++) {
        if (i + 1 >= uWakeN) break; vec4 A = uWake[i], B = uWake[i + 1]; if (A.w <= 0.0 || B.w <= 0.0) continue; vec2 ab = B.xy - A.xy, ap = wp.xz - A.xy; float h = clamp(dot(ap, ab) / max(dot(ab, ab), 1e-4), 0.0, 1.0), dw = length(ap - ab * h), age = mix(A.z, B.z, h), wd2 = 0.7 + age * 5.5, life = max(0.0, 1.0 - age / 2.1) * mix(A.w, B.w, h);
        wake = max(wake, life * (exp(-pow((dw - wd2) / (0.22 * wd2 + 0.12), 2.0)) + 0.75 * exp(-pow(dw / (0.45 + age * 1.3), 2.0))));
      }
      wake = clamp(wake * 1.7, 0.0, 1.0) * (0.45 + 0.75 * smoothstep(0.35, 0.62, n2 * 0.6 + n1 * 0.5));
      float foam = clamp((max(lace, roll) * smoothstep(0.0, 0.05, depth) + cap * 0.75) * (1.0 - 0.75 * smoothstep(250.0, 900.0, dist)) + wake, 0.0, 1.0);
      vec3 fc = (uSunCol * 0.22 * vis.x + ambient(vec3(0.0, 1.0, 0.0)) * 1.0 + pointLights(wp, N)) * 0.80;

      float edge = smoothstep(0.0, 0.10, depth);
      float alpha = 1.0 - (1.0 - F) * (1.0 - bodyA); vec3 col = refl * F + body * bodyA * (1.0 - F) + glit;
      col = mix(col, fc, foam * 0.85); alpha = mix(alpha, 1.0, foam * 0.85); col *= edge; alpha = clamp(alpha * edge, 0.0, 1.0);
      if (alpha < 0.003) discard;
      gl_FragColor = vec4(applyAtmosphereFog(col / alpha, wp) * alpha, alpha);
    }`;

  SF.waterMaterial = function () {
    const T = SF.gfx.tex, L = SF.gfx.look || SF.PLANET_LOOK.EARTH, v = (a) => ({ value: new THREE.Vector3().fromArray(a) });
    if (waterMat) return setLook(waterMat, L);
    return waterMat = new THREE.ShaderMaterial({
      uniforms: SF.gfx.sharedUniforms({ uCellTex: { value: SF.gfx.fields.cellTex }, uWaves: { value: T.waves }, uMacro: { value: T.macro },
        uRefl: { value: null }, uReflOn: { value: 0 }, uWake: { value: new Float32Array(28 * 4) }, uWakeN: { value: 0 }, uReflMat: { value: new THREE.Matrix4() }, uDeep: v(L.water), uShallow: v(L.shallow) }),
      vertexShader: WATER_VS,
      fragmentShader: SF.gfx.GLSL_COMMON + SF.GLSL_CELL + GLSL_K + WATER_FS,
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
      blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    });
  };
})(window);
