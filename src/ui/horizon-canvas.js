"use strict";

/**
 * doppo — Multi-pass WebGL2 HDR Atmospheric Horizon Renderer (v4)
 * Renders an original, cinema-grade nocturnal dusk vista (deep obsidian zenith,
 * moody blue-hour petrol-teal sky with slow-drifting clouds, low-exposure
 * burnt-amber afterglow, out-of-focus coastal headland bay silhouette & faint
 * shoreline reflection dissolving into velvet pitch black) through a 3-stage
 * anisotropic Kawase optical bokeh pipeline + ACES Filmic tone mapping +
 * tight workspace-centered midnight-indigo bloom beneath the composer.
 *
 * Zero external dependencies. Automatically pauses in hidden tabs, non-horizon
 * themes, custom wallpapers, and `prefers-reduced-motion: reduce`.
 */
(() => {
  const VERT_SRC = `#version 300 es
    precision highp float;
    const vec2 POS[3] = vec2[3](
      vec2(-1.0, -1.0),
      vec2( 3.0, -1.0),
      vec2(-1.0,  3.0)
    );
    out vec2 vUv;
    void main() {
      vec2 p = POS[gl_VertexID];
      vUv = p * 0.5 + 0.5;
      gl_Position = vec4(p, 0.0, 1.0);
    }
  `;

  // Pass 1: Linear HDR moody blue-hour sky + drifting dusk clouds + coastal headland bay + whisper water glint
  const SCENE_FRAG_SRC = `#version 300 es
    precision highp float;
    in vec2 vUv;
    out vec4 outColor;

    uniform float uTime;
    uniform vec2 uResolution;
    uniform float uCenterX;

    float sq(float x) { return x * x; }

    float hash11(float p) {
      p = fract(p * 0.1031);
      p *= p + 33.33;
      p *= p + p;
      return fract(p);
    }

    float hash21(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * 0.1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }

    float noise1D(float x) {
      float i = floor(x);
      float f = fract(x);
      float u = f * f * (3.0 - 2.0 * f);
      return mix(hash11(i), hash11(i + 1.0), u);
    }

    float noise2D(vec2 p) {
      vec2 i = floor(p);
      vec2 f = fract(p);
      vec2 u = f * f * (3.0 - 2.0 * f);
      float a = hash21(i);
      float b = hash21(i + vec2(1.0, 0.0));
      float c = hash21(i + vec2(0.0, 1.0));
      float d = hash21(i + vec2(1.0, 1.0));
      return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
    }

    float fbm2(vec2 p) {
      float v = 0.0;
      float a = 0.5;
      mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
      for (int i = 0; i < 4; i++) {
        v += a * noise2D(p);
        p = rot * p * 2.04 + vec2(17.1, 31.7);
        a *= 0.5;
      }
      return v;
    }

    // Gentle asymmetric coastal headland sloping into an open twilight bay near workspace center
    float ridgeProfile(float x, float centerX) {
      float rel = x - centerX;
      float bayOpening = 1.0 - 0.88 * exp(-sq((rel + 0.02) / 0.34));
      float farMass =
        0.016 * noise1D(x * 3.4 + 1.8) +
        0.008 * noise1D(x * 7.8 + 4.5) +
        0.003 * noise1D(x * 16.0 + 9.2);
      float leftHeadland = 0.024 * smoothstep(-0.08, -0.54, rel);
      float rightCape = 0.019 * smoothstep(0.18, 0.56, rel);
      return (farMass * bayOpening + leftHeadland + rightCape) * 0.85;
    }

    vec3 evalSky(vec2 uv, float dy, float centerX, float t) {
      float relX = uv.x - centerX;
      // Natural horizontal light envelope: cradles the workspace vista and dissolves softly into dark flanks
      float vistaEnv = 0.24 + 0.76 * exp(-sq((relX + 0.03) / 0.44));
      float sunX = centerX - 0.08;
      float dxSun = uv.x - sunX;

      // Deep velvety obsidian zenith
      vec3 col = vec3(0.0008, 0.0009, 0.0010);

      // 1. Moody nocturnal blue-hour petrol-teal sky (peak ~#103d5a, fades to obsidian by dy=0.25)
      float blueBand = exp(-sq((dy - 0.112) / 0.078)) * smoothstep(0.010, 0.078, dy) * vistaEnv;
      float tealMist = exp(-sq((dy - 0.064) / 0.042)) * smoothstep(0.015, 0.055, dy) * vistaEnv;
      float upperTail = exp(-dy * 12.5) * smoothstep(0.04, 0.14, dy) * (0.35 + 0.65 * vistaEnv);

      col += vec3(0.0009, 0.038, 0.072) * blueBand;
      col += vec3(0.006,  0.025, 0.033) * tealMist;
      col += vec3(0.0005, 0.0065, 0.0145) * upperTail;

      // 2. Low-exposure photographic burnt-amber sunset band (peak ~#8f4f1b, zero neon, zero mud)
      float sunAz = 0.24 + 0.76 * exp(-sq(dxSun / 0.36));
      float sunCoreAz = exp(-sq(dxSun / 0.22));

      float warmMain = exp(-sq((dy - 0.013) / 0.027)) * sunAz;
      float warmCore = exp(-sq((dy - 0.007) / 0.012)) * (0.28 + 0.72 * sunCoreAz);
      float warmHaze = exp(-sq((dy - 0.035) / 0.025)) * sunAz;

      col += vec3(0.185, 0.054, 0.0015) * warmMain;
      col += vec3(0.220, 0.072, 0.0020) * warmCore;
      col += vec3(0.035, 0.024, 0.0070) * warmHaze;

      // 3. Organic drifting dusk cloud wisps (subtle dark texture + soft amber under-rim)
      float cloudBand = smoothstep(0.018, 0.072, dy) * smoothstep(0.24, 0.092, dy);
      if (cloudBand > 0.001) {
        vec2 cUv = vec2(uv.x * 2.8 - t * 0.004, dy * 14.5 + t * 0.001);
        float c1 = fbm2(cUv);
        float c2 = fbm2(vec2(uv.x * 5.6 + 3.7 - t * 0.007, dy * 24.0 - 1.1));
        float cloud = smoothstep(0.42, 0.76, c1 * 0.62 + c2 * 0.38) * cloudBand * vistaEnv;
        float underLit = exp(-dy * 18.0) * (0.35 + 0.65 * sunCoreAz);
        col = mix(col, col * vec3(0.50, 0.58, 0.66) + vec3(0.0015, 0.0040, 0.0075), cloud * 0.46);
        col += vec3(0.078, 0.025, 0.003) * underLit * cloud;
      }

      return col;
    }

    void main() {
      vec2 uv = vUv;
      float t = uTime;
      float horizonY = 0.505;
      float dy = uv.y - horizonY;

      float ridge = ridgeProfile(uv.x, uCenterX);
      float farRidge = horizonY + ridge;
      vec3 col = vec3(0.0007, 0.0008, 0.0008);

      if (uv.y >= horizonY) {
        col = evalSky(uv, dy, uCenterX, t);
        float ridgeMask = smoothstep(farRidge + 0.005, farRidge - 0.003, uv.y);
        col = mix(col, vec3(0.0008, 0.0008, 0.0008), ridgeMask);
      } else {
        // Dark nocturnal sea with whisper-soft amber shoreline reflection right under the open bay
        float depth = max(0.0015, -dy);
        float persp = 1.0 / (depth + 0.036);
        float r1 = noise2D(vec2(uv.x * 16.0, persp * 1.4 - t * 0.16));
        float r2 = noise2D(vec2(uv.x * 34.0 + 3.1, persp * 2.6 + t * 0.11));
        float wave = (r1 * 0.65 + r2 * 0.35) - 0.5;
        float refDy = clamp(depth * 0.55 + wave * 0.010, 0.002, 0.10);
        vec3 reflected = evalSky(vec2(uv.x + wave * 0.016, horizonY + refDy), refDy, uCenterX, t);

        float bayCorridor = smoothstep(0.020, 0.003, ridge);
        float streak = smoothstep(0.36, 0.78, r1 * 0.55 + r2 * 0.45);
        float waterFade = exp(-depth * 42.0) * smoothstep(0.0, 0.006, depth);
        float k = bayCorridor * waterFade * (0.20 + 0.58 * streak);
        col += reflected * vec3(0.24, 0.20, 0.14) * k;
      }

      outColor = vec4(max(col, 0.0), 1.0);
    }
  `;

  // Pass 2..4: Anisotropic 9-tap circular bokeh kernel (wide horizontal creaminess, controlled vertical bleed)
  const BLUR_FRAG_SRC = `#version 300 es
    precision highp float;
    in vec2 vUv;
    out vec4 outColor;

    uniform sampler2D uTex;
    uniform vec2 uTexel;
    uniform vec2 uRadius;

    void main() {
      vec2 o = uTexel * uRadius;
      vec3 sum = texture(uTex, vUv).rgb * 0.20;
      sum += texture(uTex, vUv + vec2( o.x,  o.y)).rgb * 0.11;
      sum += texture(uTex, vUv + vec2(-o.x,  o.y)).rgb * 0.11;
      sum += texture(uTex, vUv + vec2( o.x, -o.y)).rgb * 0.11;
      sum += texture(uTex, vUv + vec2(-o.x, -o.y)).rgb * 0.11;
      sum += texture(uTex, vUv + vec2( o.x * 1.65, 0.0)).rgb * 0.09;
      sum += texture(uTex, vUv + vec2(-o.x * 1.65, 0.0)).rgb * 0.09;
      sum += texture(uTex, vUv + vec2(0.0,  o.y * 1.45)).rgb * 0.09;
      sum += texture(uTex, vUv + vec2(0.0, -o.y * 1.45)).rgb * 0.09;
      outColor = vec4(sum, 1.0);
    }
  `;

  // Pass 5: Full-res ACES Filmic composite + foreground silhouette grounding + tight centered indigo bloom + IGN dither
  const COMPOSITE_FRAG_SRC = `#version 300 es
    precision highp float;
    in vec2 vUv;
    out vec4 outColor;

    uniform sampler2D uBokehTex;
    uniform sampler2D uSharpTex;
    uniform vec2 uResolution;
    uniform float uCenterX;
    uniform float uTime;

    float sq(float x) { return x * x; }

    float hash11(float p) {
      p = fract(p * 0.1031);
      p *= p + 33.33;
      p *= p + p;
      return fract(p);
    }

    float noise1D(float x) {
      float i = floor(x);
      float f = fract(x);
      float u = f * f * (3.0 - 2.0 * f);
      return mix(hash11(i), hash11(i + 1.0), u);
    }

    float ridgeProfile(float x, float centerX) {
      float rel = x - centerX;
      float bayOpening = 1.0 - 0.88 * exp(-sq((rel + 0.02) / 0.34));
      float farMass =
        0.016 * noise1D(x * 3.4 + 1.8) +
        0.008 * noise1D(x * 7.8 + 4.5) +
        0.003 * noise1D(x * 16.0 + 9.2);
      float leftHeadland = 0.024 * smoothstep(-0.08, -0.54, rel);
      float rightCape = 0.019 * smoothstep(0.18, 0.56, rel);
      return (farMass * bayOpening + leftHeadland + rightCape) * 0.85;
    }

    vec3 acesFilm(vec3 x) {
      const float a = 2.51;
      const float b = 0.03;
      const float c = 2.43;
      const float d = 0.59;
      const float e = 0.14;
      return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
    }

    float ign(vec2 fragCoord) {
      vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
      return fract(magic.z * fract(dot(fragCoord, magic.xy)));
    }

    void main() {
      vec2 uv = vUv;
      float horizonY = 0.505;
      vec3 bokeh = texture(uBokehTex, uv).rgb;
      vec3 sharp = texture(uSharpTex, uv).rgb;

      // Creamy prime-lens optical bokeh blend
      vec3 hdr = mix(bokeh, sharp, 0.14);

      // Soft foreground silhouette grounding below horizon so y=0.55..0.76 stays velvety pitch black
      float ridge = ridgeProfile(uv.x, uCenterX);
      float groundCut = smoothstep(horizonY + ridge * 0.45 - 0.055, horizonY + ridge * 0.45 + 0.008, uv.y);
      float bayAllow = smoothstep(0.018, 0.003, ridge) * 0.36;
      float darkFloor = mix(0.08 + bayAllow * smoothstep(horizonY - 0.08, horizonY - 0.01, uv.y), 1.0, groundCut);
      hdr *= darkFloor;

      // Velvety obsidian floor
      hdr = max(hdr, vec3(0.0009, 0.0010, 0.0010));

      // Tight, velvety workspace-centered midnight-indigo bloom hugging the bottom composer
      float aspect = uResolution.x / max(uResolution.y, 1.0);
      vec2 bPos = vec2((uv.x - uCenterX) * min(aspect * 0.62, 1.25), uv.y - 0.035);
      float breath = 1.0 + 0.025 * sin(uTime * 0.35);

      float heart = exp(-(sq(bPos.x / 0.24) + sq(bPos.y / 0.085)));
      float body  = exp(-(sq(bPos.x / 0.39) + sq(bPos.y / 0.135)));
      float halo  = exp(-(sq(bPos.x / 0.56) + sq(bPos.y / 0.185)));

      vec3 indigo =
        vec3(0.0052, 0.0145, 0.0780) * heart +
        vec3(0.0030, 0.0085, 0.0460) * body +
        vec3(0.0013, 0.0038, 0.0210) * halo;
      hdr += indigo * breath;

      // Natural optical lens vignette
      vec2 vPos = (uv - vec2(uCenterX * 0.45 + 0.275, 0.48)) * vec2(1.20, 1.15);
      float vig = 1.0 - smoothstep(0.42, 1.22, dot(vPos, vPos)) * 0.45;
      hdr *= vig;

      // ACES Filmic tone mapping
      vec3 mapped = acesFilm(hdr * 1.08);
      vec3 srgb = pow(max(mapped, vec3(1e-6)), vec3(1.0 / 2.2));

      // Per-pixel triangular IGN dithering to eliminate 8-bit banding completely
      float n1 = ign(gl_FragCoord.xy);
      float n2 = ign(gl_FragCoord.xy + vec2(37.0, 17.0));
      srgb += ((n1 + n2) - 1.0) * (1.25 / 255.0);

      outColor = vec4(clamp(srgb, 0.0, 1.0), 1.0);
    }
  `;

  function compileShader(gl, type, src) {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function linkProgram(gl, vertSrc, fragSrc) {
    const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      return null;
    }
    const prog = gl.createProgram();
    if (!prog) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return null;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    return { prog, vs, fs };
  }

  function finalizeProgram(gl, linked) {
    if (!linked) return null;
    const { prog, vs, fs } = linked;
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return null;
    }
    return prog;
  }

  function createFbo(gl, width, height, useFloat) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const internalFormat = useFloat ? gl.RGBA16F : gl.RGBA8;
    const type = useFloat ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, gl.RGBA, type, null);

    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);

    if (!ok) {
      gl.deleteFramebuffer(fb);
      gl.deleteTexture(tex);
      return null;
    }
    return { fb, tex, width, height };
  }

  function destroyFbo(gl, target) {
    if (!target) return;
    gl.deleteFramebuffer(target.fb);
    gl.deleteTexture(target.tex);
  }

  function whenIdle(fn) {
    const afterLoad = () => {
      const run = () => {
        if (typeof requestIdleCallback === "function") {
          requestIdleCallback(() => fn(), { timeout: 1200 });
        } else {
          setTimeout(fn, 180);
        }
      };
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => requestAnimationFrame(run));
      } else {
        setTimeout(run, 0);
      }
    };
    if (document.readyState === "complete") afterLoad();
    else window.addEventListener("load", afterLoad, { once: true });
  }

  // The single active teardown for the currently-running horizon instance.
  // `webglcontextrestored` must run it BEFORE re-initializing so listeners,
  // observers and animation frames never stack up across context cycles.
  let activeCleanup = null;

  function runActiveCleanup() {
    const cleanup = activeCleanup;
    activeCleanup = null;
    if (typeof cleanup === "function") cleanup();
  }

  async function initHorizonCanvas() {
    const canvas = document.getElementById("horizonCanvas");
    if (!canvas) return;

    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "low-power",
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      document.documentElement.dataset.horizonGl = "fallback";
      return;
    }
    // Set by the `webglcontextlost` handler; while true neither `tick` nor
    // `syncAndDraw` may re-schedule a RAF on the dead context.
    let contextLost = false;

    // Link shader programs without freezing the UI thread when the driver
    // supports asynchronous program completion (Chrome/ANGLE do on D3D11).
    const parallelExt = gl.getExtension("KHR_parallel_shader_compile");
    const linked = [
      linkProgram(gl, VERT_SRC, SCENE_FRAG_SRC),
      linkProgram(gl, VERT_SRC, BLUR_FRAG_SRC),
      linkProgram(gl, VERT_SRC, COMPOSITE_FRAG_SRC),
    ];
    if (linked.some((p) => !p)) {
      for (const p of linked) {
        if (p) {
          gl.deleteShader(p.vs);
          gl.deleteShader(p.fs);
          gl.deleteProgram(p.prog);
        }
      }
      document.documentElement.dataset.horizonGl = "fallback";
      return;
    }
    if (parallelExt) {
      const done = (p) =>
        gl.getProgramParameter(p.prog, parallelExt.COMPLETION_STATUS_KHR) === true;
      while (!gl.isContextLost() && !linked.every(done)) {
        await new Promise((resolve) => setTimeout(resolve, 24));
      }
      if (gl.isContextLost()) {
        // The context died mid-compile: fall back to the CSS horizon cleanly
        // instead of finalizing programs on a dead GL context.
        document.documentElement.dataset.horizonGl = "fallback";
        return;
      }
    }
    const [sceneProg, blurProg, compProg] = linked.map((p) => finalizeProgram(gl, p));
    if (!sceneProg || !blurProg || !compProg) {
      for (const prog of [sceneProg, blurProg, compProg]) {
        if (prog) gl.deleteProgram(prog);
      }
      document.documentElement.dataset.horizonGl = "fallback";
      return;
    }

    const hasFloatFbo = Boolean(
      gl.getExtension("EXT_color_buffer_float") ||
        gl.getExtension("EXT_color_buffer_half_float"),
    );
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);

    const uScene = {
      time: gl.getUniformLocation(sceneProg, "uTime"),
      res: gl.getUniformLocation(sceneProg, "uResolution"),
      centerX: gl.getUniformLocation(sceneProg, "uCenterX"),
    };
    const uBlur = {
      tex: gl.getUniformLocation(blurProg, "uTex"),
      texel: gl.getUniformLocation(blurProg, "uTexel"),
      radius: gl.getUniformLocation(blurProg, "uRadius"),
    };
    const uComp = {
      bokehTex: gl.getUniformLocation(compProg, "uBokehTex"),
      sharpTex: gl.getUniformLocation(compProg, "uSharpTex"),
      res: gl.getUniformLocation(compProg, "uResolution"),
      centerX: gl.getUniformLocation(compProg, "uCenterX"),
      time: gl.getUniformLocation(compProg, "uTime"),
    };

    let fboSharp = null;
    let fboPing = null;
    let fboPong = null;
    let width = 1;
    let height = 1;
    let halfW = 1;
    let halfH = 1;
    let useFloat = hasFloatFbo;

    function rebuildTargets() {
      // The background is heavily defocused, so 1x resolution is visually
      // indistinguishable from 1.5x while cutting fill-rate by >2x on HiDPI.
      const dpr = Math.min(window.devicePixelRatio || 1, 1);
      const nextW = Math.max(2, Math.round(window.innerWidth * dpr));
      const nextH = Math.max(2, Math.round(window.innerHeight * dpr));
      if (nextW === width && nextH === height && fboSharp && fboPing && fboPong) {
        return;
      }
      width = nextW;
      height = nextH;
      canvas.width = width;
      canvas.height = height;

      // The scene is defocused and bokeh-blurred, so a 0.4x render target is
      // visually equivalent while saving ~36% fill-rate vs half-res.
      halfW = Math.max(2, Math.round(width * 0.4));
      halfH = Math.max(2, Math.round(height * 0.4));

      destroyFbo(gl, fboSharp);
      destroyFbo(gl, fboPing);
      destroyFbo(gl, fboPong);

      fboSharp = createFbo(gl, halfW, halfH, useFloat);
      fboPing = createFbo(gl, halfW, halfH, useFloat);
      fboPong = createFbo(gl, halfW, halfH, useFloat);

      if ((!fboSharp || !fboPing || !fboPong) && useFloat) {
        useFloat = false;
        destroyFbo(gl, fboSharp);
        destroyFbo(gl, fboPing);
        destroyFbo(gl, fboPong);
        fboSharp = createFbo(gl, halfW, halfH, false);
        fboPing = createFbo(gl, halfW, halfH, false);
        fboPong = createFbo(gl, halfW, halfH, false);
      }
    }

    const reducedMotionMq = window.matchMedia("(prefers-reduced-motion: reduce)");
    let targetCenterX = 0.5;
    let currentCenterX = 0.5;

    function measureWorkspaceCenter() {
      const ws = document.querySelector(".workspace");
      const vw = Math.max(1, window.innerWidth);
      if (!ws) {
        targetCenterX = 0.5;
        return;
      }
      const rect = ws.getBoundingClientRect();
      targetCenterX = Math.max(0.15, Math.min(0.85, (rect.left + rect.width * 0.5) / vw));
    }

    function detectCustomWallpaper() {
      try {
        const v = getComputedStyle(document.documentElement)
          .getPropertyValue("--app-bg-image")
          .trim();
        return Boolean(v && v !== "none");
      } catch {
        return false;
      }
    }

    // Cached environment state: reading getComputedStyle every animation frame
    // forced a full style recalculation and made the idle UI surface sluggish.
    let customWallpaper = false;
    let windowFocused = typeof document.hasFocus === "function" ? document.hasFocus() : true;

    function isHorizonTheme() {
      const t = document.documentElement.dataset.theme;
      if (t && t !== "horizon-night") return false;
      return !customWallpaper;
    }

    function renderFrame(timeSec) {
      if (!fboSharp || !fboPing || !fboPong) return;
      gl.bindVertexArray(vao);

      // Pass 1: HDR twilight scene into fboSharp (half-res)
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboSharp.fb);
      gl.viewport(0, 0, halfW, halfH);
      gl.useProgram(sceneProg);
      gl.uniform1f(uScene.time, timeSec);
      gl.uniform2f(uScene.res, halfW, halfH);
      gl.uniform1f(uScene.centerX, currentCenterX);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // Pass 2..4: Anisotropic 3-stage Kawase optical bokeh (wide horizontal creaminess, tight vertical bleed)
      gl.useProgram(blurProg);
      gl.uniform2f(uBlur.texel, 1.0 / halfW, 1.0 / halfH);
      gl.uniform1i(uBlur.tex, 0);
      gl.activeTexture(gl.TEXTURE0);

      // Scale blur radii proportionally to half-res height so visual softness is consistent on 1080p/1440p/4K
      const scale = Math.max(0.75, halfH / 360.0);

      gl.bindFramebuffer(gl.FRAMEBUFFER, fboPing.fb);
      gl.bindTexture(gl.TEXTURE_2D, fboSharp.tex);
      gl.uniform2f(uBlur.radius, 2.6 * scale, 1.45 * scale);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, fboPong.fb);
      gl.bindTexture(gl.TEXTURE_2D, fboPing.tex);
      gl.uniform2f(uBlur.radius, 5.6 * scale, 2.9 * scale);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, fboPing.fb);
      gl.bindTexture(gl.TEXTURE_2D, fboPong.tex);
      gl.uniform2f(uBlur.radius, 9.6 * scale, 4.4 * scale);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // Pass 5: Full-res ACES Filmic composite + foreground grounding + tight centered indigo bloom
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, width, height);
      gl.useProgram(compProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, fboPing.tex);
      gl.uniform1i(uComp.bokehTex, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, fboSharp.tex);
      gl.uniform1i(uComp.sharpTex, 1);
      gl.uniform2f(uComp.res, width, height);
      gl.uniform1f(uComp.centerX, currentCenterX);
      gl.uniform1f(uComp.time, timeSec);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    let rafId = 0;
    let lastDrawMs = 0;
    let syncRafId = 0;
    const startMs = performance.now();
    // Clouds/waves drift imperceptibly slowly; 10fps cuts GPU fill-rate and
    // compositor cost to a third of the original 30fps with no visible change.
    const FRAME_INTERVAL_MS = 100;

    function stopLoop() {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    }

    function canAnimate() {
      return !document.hidden && windowFocused && !reducedMotionMq.matches && isHorizonTheme();
    }

    function tick(nowMs) {
      rafId = 0;
      if (contextLost) return;
      if (document.hidden || !isHorizonTheme() || !windowFocused) return;

      const delta = nowMs - lastDrawMs;
      const centerDiff = Math.abs(targetCenterX - currentCenterX);
      if (delta >= FRAME_INTERVAL_MS || centerDiff > 0.001) {
        lastDrawMs = nowMs;
        currentCenterX += (targetCenterX - currentCenterX) * 0.18;
        if (Math.abs(targetCenterX - currentCenterX) < 0.0005) {
          currentCenterX = targetCenterX;
        }
        renderFrame((nowMs - startMs) * 0.001);
      }

      if (windowFocused && !reducedMotionMq.matches) {
        rafId = requestAnimationFrame(tick);
      }
    }

    function syncAndDraw() {
      if (contextLost) return;
      if (!document.hidden && typeof document.hasFocus === "function") {
        windowFocused = document.hasFocus();
      }
      customWallpaper = detectCustomWallpaper();
      if (!isHorizonTheme()) {
        stopLoop();
        if (customWallpaper) {
          document.documentElement.dataset.horizonGl = "wallpaper";
        }
        return;
      }
      document.documentElement.dataset.horizonGl = "active";
      rebuildTargets();
      measureWorkspaceCenter();
      if (reducedMotionMq.matches) {
        currentCenterX = targetCenterX;
        renderFrame(4.2);
        stopLoop();
        return;
      }
      if (!rafId && canAnimate()) {
        lastDrawMs = 0;
        rafId = requestAnimationFrame(tick);
      } else if (!rafId) {
        // Paused (unfocused/hidden): draw one fresh frame for the new geometry.
        currentCenterX = targetCenterX;
        renderFrame((performance.now() - startMs) * 0.001);
      }
    }

    function requestSync() {
      if (contextLost) return;
      if (syncRafId) return;
      syncRafId = requestAnimationFrame(() => {
        syncRafId = 0;
        syncAndDraw();
      });
    }

    const onWindowResize = () => requestSync();
    const onWindowFocus = () => {
      windowFocused = true;
      requestSync();
    };
    const onWindowBlur = () => {
      windowFocused = false;
      stopLoop();
    };
    const onVisibilityChange = () => {
      if (document.hidden) stopLoop();
      else requestSync();
    };
    const onReducedMotionChange = () => requestSync();

    window.addEventListener("resize", onWindowResize, { passive: true });
    window.addEventListener("focus", onWindowFocus);
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    reducedMotionMq.addEventListener("change", onReducedMotionChange);

    let resizeObs = null;
    const wsEl = document.querySelector(".workspace");
    if (wsEl && typeof ResizeObserver === "function") {
      resizeObs = new ResizeObserver(() => {
        if (contextLost) return;
        measureWorkspaceCenter();
        if (!rafId && canAnimate()) {
          requestSync();
        } else if (!rafId && isHorizonTheme()) {
          renderFrame((performance.now() - startMs) * 0.001);
        }
      });
      resizeObs.observe(wsEl);
    }

    const customCssEl = document.getElementById("user-custom-css");
    const onCustomCssLoad = () => requestSync();
    if (customCssEl) {
      customCssEl.addEventListener("load", onCustomCssLoad);
    }

    const themeObs = new MutationObserver(() => requestSync());
    themeObs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });

    function cancelSyncRaf() {
      if (syncRafId) {
        cancelAnimationFrame(syncRafId);
        syncRafId = 0;
      }
    }

    const onContextLost = (e) => {
      e.preventDefault();
      contextLost = true;
      // Cancel BOTH loops so neither tick nor syncAndDraw can re-schedule a
      // RAF while the context is lost.
      stopLoop();
      cancelSyncRaf();
      document.documentElement.dataset.horizonGl = "fallback";
    };
    const onContextRestored = () => {
      delete document.documentElement.dataset.horizonGl;
      // Tear down the previous instance's listeners/observers/RAF ids BEFORE
      // re-initializing, otherwise every restore cycle stacks duplicates.
      runActiveCleanup();
      void initHorizonCanvas();
    };
    canvas.addEventListener("webglcontextlost", onContextLost);
    canvas.addEventListener("webglcontextrestored", onContextRestored);

    // Single teardown for this instance: cancels both RAF ids, disconnects
    // every observer, removes every listener registered above, and frees the
    // GL resources while the context is still usable.
    function cleanupHorizonCanvas() {
      contextLost = true;
      stopLoop();
      cancelSyncRaf();
      try {
        themeObs.disconnect();
      } catch {
        // observer already disconnected
      }
      if (resizeObs) {
        try {
          resizeObs.disconnect();
        } catch {
          // observer already disconnected
        }
      }
      window.removeEventListener("resize", onWindowResize);
      window.removeEventListener("focus", onWindowFocus);
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      try {
        reducedMotionMq.removeEventListener("change", onReducedMotionChange);
      } catch {
        // matchMedia listener removal is best-effort
      }
      if (customCssEl) customCssEl.removeEventListener("load", onCustomCssLoad);
      canvas.removeEventListener("webglcontextlost", onContextLost);
      canvas.removeEventListener("webglcontextrestored", onContextRestored);
      if (!gl.isContextLost()) {
        try {
          destroyFbo(gl, fboSharp);
          destroyFbo(gl, fboPing);
          destroyFbo(gl, fboPong);
          if (vao) gl.deleteVertexArray(vao);
          gl.deleteProgram(sceneProg);
          gl.deleteProgram(blurProg);
          gl.deleteProgram(compProg);
        } catch {
          // GL teardown is best-effort; the context may be mid-loss.
        }
      }
    }

    activeCleanup = cleanupHorizonCanvas;

    customWallpaper = detectCustomWallpaper();
    if (isHorizonTheme()) {
      document.documentElement.dataset.horizonGl = "active";
      measureWorkspaceCenter();
      currentCenterX = targetCenterX;
      rebuildTargets();
      renderFrame(4.2);
      if (canAnimate()) {
        lastDrawMs = performance.now();
        rafId = requestAnimationFrame(tick);
      }
    } else if (customWallpaper) {
      document.documentElement.dataset.horizonGl = "wallpaper";
    }
  }

  // Defer WebGL startup until after first paint/idle so the fallback CSS
  // horizon is interactive immediately and shader compilation never blocks
  // initial page load.
  whenIdle(() => {
    void initHorizonCanvas();
  });
})();
