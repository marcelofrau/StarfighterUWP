// xbox-bridge.js — runs inside the page before the game's scripts (the host injects it on document creation).
//
// WebView2 on Xbox does not hand the controller to the page: navigator.getGamepads() stays empty, so the game's own
// pad code never runs. The host reads the pad with Windows.Gaming.Input and posts a standard-mapping state here; this
// script turns it back into a Gamepad, so sf_controls.js and the menu's pad loop work untouched.
// It also maps Start to Escape (the game pauses on Esc and has no pad binding for it), starts a first run on the Low
// preset, and sends the page's errors and frame rate to the host log.
(function () {
  'use strict';
  var host = window.chrome && window.chrome.webview;
  if (!host) return;                                   // a plain browser: leave everything alone

  // The game uses this early, stable signal to select a WebGL2 path that also works on Xbox WebView2/D3D11.
  // Keep the browser build unchanged: this bridge only exists in the UWP package.
  window.__STARFIGHTER_XBOX__ = true;

  var state = null, connected = false;

  host.addEventListener('message', function (e) {
    var d = e.data;
    if (!d || d.t !== 'pad') return;
    state = d; connected = !!d.connected;
  });

  // First run on the console: start on Low, the player raises it with O. Later runs keep what they chose.
  try { if (!localStorage.getItem('idleStarF.quality')) localStorage.setItem('idleStarF.quality', 'low'); } catch (e) { /* storage may be off */ }

  var real = null;
  try { real = Navigator.prototype.getGamepads; } catch (e) { real = null; }

  var pad = null, padAt = 0;
  function synth() {
    var now = performance.now();
    if (pad && now - padAt < 8) return pad;            // the game polls at 25 Hz and per frame; do not rebuild per call
    padAt = now;
    var src = (state && state.buttons) || [], buttons = new Array(16), i;
    for (i = 0; i < 16; i++) {
      var v = src[i] || 0;
      buttons[i] = { pressed: v > 0.5, touched: v > 0, value: v };
    }
    pad = {
      id: 'Xbox controller (UWP host)', index: 0, connected: true, mapping: 'standard', timestamp: now,
      axes: (state && state.axes && state.axes.length === 4) ? state.axes.slice() : [0, 0, 0, 0],
      buttons: buttons
    };
    return pad;
  }

  if (real) {
    try {
      Object.defineProperty(navigator, 'getGamepads', {
        configurable: true,
        value: function () {
          var list = real.apply(navigator, arguments) || [], i;
          for (i = 0; i < list.length; i++) if (list[i] && list[i].connected) return list;  // a real pad wins
          return connected ? [synth()] : [null];
        }
      });
    } catch (e) { /* frozen navigator: the game still plays with the pointer */ }
  }

  // Start -> Escape, once per press
  var wasStart = false;
  function key(type) {
    window.dispatchEvent(new KeyboardEvent(type, {
      code: 'Escape', key: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true
    }));
  }
  function pump() {
    var now = connected && state.buttons && (state.buttons[9] || 0) > 0.5;
    if (now && !wasStart) { key('keydown'); key('keyup'); }
    wasStart = now;
    requestAnimationFrame(pump);
  }
  requestAnimationFrame(pump);

  // Diagnostics: every failure, shader error and the frame rate reach the host's log file.
  var report = function (prefix, args) {
    try { host.postMessage({ t: 'log', m: prefix + Array.prototype.map.call(args, function (x) { return String(x); }).join(' ') }); } catch (e) { }
  };
  ['error', 'warn'].forEach(function (name) {
    var old = console[name];
    console[name] = function () {
      if (old) old.apply(console, arguments);
      var text = Array.prototype.map.call(arguments, String).join(' ');
      if (name === 'error' || /THREE|WebGL|shader|framebuffer|texture/i.test(text)) report('console ' + name + ': ', arguments);
    };
  });
  window.addEventListener('error', function (e) {
    host.postMessage({ t: 'log', m: 'js error: ' + (e.message || '') + ' @ ' + (e.filename || '') + ':' + (e.lineno || 0) });
  });
  window.addEventListener('unhandledrejection', function (e) {
    host.postMessage({ t: 'log', m: 'js rejection: ' + String((e.reason && e.reason.message) || e.reason) });
  });
  var gpuReported = false;
  function gpuReport() {
    if (gpuReported) return;
    var canvas = document.getElementById('view');
    if (!canvas || !window.SF || !window.SF.debug) return;
    var gl = canvas.getContext && canvas.getContext('webgl2');
    if (!gl) return;
    gpuReported = true;
    var ext = gl.getExtension('WEBGL_debug_renderer_info');
    host.postMessage({ t: 'log', m: 'gpu ' + (ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) + ' / ' + gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) +
      ' webgl2 maxTexture=' + gl.getParameter(gl.MAX_TEXTURE_SIZE) + ' floatColor=' + !!gl.getExtension('EXT_color_buffer_float') + ' halfFloatColor=' + !!gl.getExtension('EXT_color_buffer_half_float') });
  }
  var frames = 0, t0 = performance.now();
  (function tick() {
    frames++;
    gpuReport();
    var now = performance.now();
    if (now - t0 >= 5000) { host.postMessage({ t: 'fps', v: frames * 1000 / (now - t0) }); frames = 0; t0 = now; }
    requestAnimationFrame(tick);
  })();
})();
