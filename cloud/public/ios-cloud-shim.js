/**
 * Antigravity Cloud iOS PWA Shim
 *
 * Bridges the Android-targeted React UI (web/) to Safari iOS / Standalone PWA
 * running against a remote Linux ARM64 Cloud Gateway (cloud/server.mjs):
 *  - Points all ConnectRPC / WebSocket traffic at window.location.origin
 *  - Ensures same-origin credentials for session cookie auth
 *  - Implements window.Android / window.AndroidBridge safely for iOS Safari
 *  - Preserves native Safari Web Notifications & microphone permissions
 *  - Handles Google OAuth on headless Cloud VPS via SSE + Callback Relay modal
 *  - Rewrites localhost preview URLs to /proxy/<port>/...
 *  - Applies iPhone safe-area insets, dynamic theme-color, and resume guards
 */
(function () {
  'use strict';

  var boot = window.__AGY_CLOUD_BOOT__ || {};
  var origin = window.location.origin.replace(/\/$/, '');
  var defaultPort = Number(window.location.port) || (window.location.protocol === 'https:' ? 443 : 80);

  // ---- Persistent Web Preferences (Theme, Language, Desktop Mode) -----------
  function lsGet(key, fallback) {
    try {
      var v = window.localStorage.getItem(key);
      return v === null || v === undefined ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }
  function lsSet(key, val) {
    try {
      window.localStorage.setItem(key, String(val));
    } catch (e) {}
  }

  var hostTheme = lsGet('agy_cloud_theme', 'system');
  var appLang = lsGet('agy_cloud_lang', 'auto');
  var desktopMode = lsGet('agy_cloud_desktop_mode', '0') === '1';
  var engineReady = !!boot.coreReady;
  var lastAuthUrl = '';

  function resolveTheme(mode) {
    if (mode === 'dark' || mode === 'light') return mode;
    try {
      if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
        return 'dark';
      }
    } catch (e) {}
    return 'light';
  }

  function resolveLang(mode) {
    if (mode && mode !== 'auto') return mode;
    var nav = (navigator.language || 'en').toLowerCase();
    if (nav.indexOf('zh-tw') === 0 || nav.indexOf('zh-hk') === 0) return 'zh-tw';
    if (nav.indexOf('zh') === 0) return 'zh-cn';
    if (nav.indexOf('es') === 0) return 'es';
    if (nav.indexOf('ru') === 0) return 'ru';
    if (nav.indexOf('ar') === 0) return 'ar';
    return 'en';
  }

  function mapUpstreamLocale(resolved) {
    if (resolved === 'zh-cn') return 'zh-CN';
    if (resolved === 'zh-tw') return 'zh-TW';
    if (resolved === 'es' || resolved === 'ru') return resolved;
    return 'en';
  }

  function syncThemeColorMeta(visual) {
    var dark = visual === 'dark';
    var color = dark ? '#0b0e17' : '#ffffff';
    try {
      var metas = document.querySelectorAll('meta[name="theme-color"]');
      if (metas.length === 0 && document.head) {
        var m = document.createElement('meta');
        m.name = 'theme-color';
        m.content = color;
        document.head.appendChild(m);
      } else {
        for (var i = 0; i < metas.length; i++) {
          metas[i].setAttribute('content', color);
        }
      }
      document.documentElement.classList.toggle('light', !dark);
      document.documentElement.classList.toggle('dark', dark);
    } catch (e) {}
  }

  var resolvedTheme = resolveTheme(hostTheme);
  var resolvedLang = resolveLang(appLang);

  // ---- Boot Config & Endpoints Injection ------------------------------------
  var appConfig = {
    productName: 'antigravity-app',
    appName: 'Antigravity Cloud',
    csrfToken: String(boot.csrfToken || ''),
    appVersion: String(boot.appVersion || '2.42.0'),
    version: String(boot.appVersion || '2.42.0'),
    releaseChannel: 'stable',
    isStandalone: true,
    platform: 'ios-cloud',
    arch: 'arm64',
    devMode: false,
    enginePort: defaultPort,
    engineBaseUrl: origin,
    engineReady: engineReady,
    apiPrefix: origin,
    filesDir: String(boot.dataDir || '/data'),
    runtimeDir: String(boot.runtimeDir || '/data/runtime'),
    home: String(boot.dataDir || '/data'),
    tmpDir: '/tmp',
    appDataDir: String(boot.appDataDir || '/data/.gemini/antigravity'),
    workspaceRoot: String(boot.workspaceRoot || '/data/projects'),
    shizukuAvailable: false,
    theme: resolvedTheme,
    locale: mapUpstreamLocale(resolvedLang)
  };

  window.__APP_CONFIG__ = appConfig;
  window.__AG_ENDPOINTS__ = {
    core: origin,
    core_http: origin,
    core_https: origin,
    enginePort: String(defaultPort)
  };
  window.__AG_CSRF__ = appConfig.csrfToken;
  window.__AG_LANG__ = appLang;
  window.__AG_RESOLVED_LANG__ = resolvedLang;
  window.__AG_HOST_THEME__ = hostTheme;
  window.__AG_RESOLVED_THEME__ = resolvedTheme;

  // ---- URL Classification & Localhost Proxy Rewriting -----------------------
  function isGoogleAuthUrl(url) {
    if (!url) return false;
    try {
      var u = new URL(String(url));
      var h = u.hostname.toLowerCase();
      if (
        h === 'accounts.google.com' ||
        h.endsWith('.accounts.google.com') ||
        h === 'accounts.googleusercontent.com' ||
        h === 'oauth2.googleapis.com'
      ) {
        return true;
      }
      if ((h === 'google.com' || h.endsWith('.google.com')) && u.pathname.indexOf('/o/oauth2') !== -1) {
        return true;
      }
      if ((h === 'antigravity.google' || h.endsWith('.antigravity.google')) && u.pathname.indexOf('/auth') !== -1) {
        return true;
      }
    } catch (e) {}
    return false;
  }

  function rewriteLocalPreviewUrl(url) {
    if (!url) return url;
    try {
      var u = new URL(String(url));
      var h = u.hostname.toLowerCase();
      if ((h === '127.0.0.1' || h === 'localhost') && u.port && Number(u.port) >= 1024) {
        var port = Number(u.port);
        if (port !== Number(boot.corePort || 45157)) {
          return origin + '/proxy/' + port + u.pathname + u.search + u.hash;
        }
      }
    } catch (e) {}
    return url;
  }

  function openExternalUrl(rawUrl) {
    if (!rawUrl) return;
    var url = String(rawUrl).trim();
    if (!url) return;
    if (isGoogleAuthUrl(url)) {
      lastAuthUrl = url;
      showOAuthModal(url);
      return;
    }
    var target = rewriteLocalPreviewUrl(url);
    try {
      var w = window.open(target, '_blank', 'noopener,noreferrer');
      if (!w) {
        showUrlToast(target);
      }
    } catch (e) {
      showUrlToast(target);
    }
  }

  // ---- Save Blob -> Native Safari Download / Share Sheet --------------------
  function saveBlobToDevice(base64Data, filename, mimeType) {
    try {
      var raw = String(base64Data || '');
      var idx = raw.indexOf(',');
      if (raw.indexOf('data:') === 0 && idx !== -1) {
        raw = raw.slice(idx + 1);
      }
      var bin = atob(raw);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      var blob = new Blob([bytes], { type: mimeType || 'application/octet-stream' });
      var blobUrl = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename || 'download';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () {
        URL.revokeObjectURL(blobUrl);
        if (a.parentNode) a.parentNode.removeChild(a);
      }, 2000);
    } catch (e) {
      console.warn('[AGY Cloud] saveBlob failed:', e);
    }
  }

  // ---- Desktop Mode Viewport Toggle -----------------------------------------
  function applyDesktopMode(enabled) {
    desktopMode = !!enabled;
    lsSet('agy_cloud_desktop_mode', desktopMode ? '1' : '0');
    try {
      var vp = document.querySelector('meta[name="viewport"]');
      if (vp) {
        vp.setAttribute(
          'content',
          desktopMode
            ? 'width=1280, initial-scale=0.35, viewport-fit=cover, interactive-widget=resizes-content'
            : 'width=device-width, initial-scale=1.0, viewport-fit=cover, maximum-scale=1.0, interactive-widget=resizes-content'
        );
      }
    } catch (e) {}
  }

  // ---- window.Android & window.AndroidBridge Cloud Implementation -----------
  // Note: deliberately omit postNotification / notificationsEnabled so
  // web/src/core/notification-bridge.js leaves Safari's native Notification API intact.
  var cloudHostApi = Object.freeze({
    onUiReady: function () {
      hideBootOverlay();
    },
    onUiError: function (msg) {
      console.error('[AGY Cloud UI Error]', msg);
    },
    setTheme: function (mode) {
      hostTheme = String(mode || 'system');
      lsSet('agy_cloud_theme', hostTheme);
      resolvedTheme = resolveTheme(hostTheme);
      window.__AG_HOST_THEME__ = hostTheme;
      window.__AG_RESOLVED_THEME__ = resolvedTheme;
      syncThemeColorMeta(resolvedTheme);
      return true;
    },
    setThemeByUser: function (mode) {
      return cloudHostApi.setTheme(mode);
    },
    onVisualThemeChanged: function (visual) {
      if (visual === 'dark' || visual === 'light') {
        resolvedTheme = visual;
        window.__AG_RESOLVED_THEME__ = visual;
        syncThemeColorMeta(visual);
      }
    },
    getTheme: function () {
      return resolvedTheme;
    },
    isDesktopMode: function () {
      return desktopMode;
    },
    setDesktopMode: function (enabled) {
      applyDesktopMode(enabled);
    },
    isEngineReady: function () {
      return engineReady;
    },
    getEnginePort: function () {
      return defaultPort;
    },
    getEngineBaseUrl: function () {
      return origin;
    },
    getCsrfToken: function () {
      return appConfig.csrfToken;
    },
    getConfig: function () {
      return JSON.stringify(appConfig);
    },
    openUrl: function (url) {
      openExternalUrl(url);
    },
    exec: function () {
      return '';
    },
    shizuku: function () {
      return '';
    },
    shizukuAvailable: function () {
      return false;
    },
    saveBlob: function (data, filename, mime) {
      saveBlobToDevice(data, filename, mime);
    },
    getMicAccessStatus: function () {
      return 'prompt';
    },
    requestMicAccess: function (id) {
      if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
        navigator.mediaDevices
          .getUserMedia({ audio: true })
          .then(function (stream) {
            stream.getTracks().forEach(function (t) { t.stop(); });
            if (window.__agResolveMicAccess) window.__agResolveMicAccess(id, 'granted');
          })
          .catch(function () {
            if (window.__agResolveMicAccess) window.__agResolveMicAccess(id, 'denied');
          });
      } else if (window.__agResolveMicAccess) {
        window.__agResolveMicAccess(id, 'denied');
      }
    },
    openAppSettings: function () {},
    getAppVersion: function () {
      return appConfig.appVersion;
    },
    getUpdateStateJson: function () {
      return JSON.stringify({ type: 'idle' });
    },
    checkForAppUpdates: function () {},
    applyAppUpdate: function () {},
    getBackupStateJson: function () {
      return JSON.stringify({ type: 'idle' });
    },
    setBackupOptions: function () {},
    exportBackup: function () {},
    restoreBackup: function () {},
    refreshBackupStats: function () {},
    getAppLanguage: function () {
      return appLang;
    },
    getResolvedAppLanguage: function () {
      return resolvedLang;
    },
    setAppLanguage: function (mode) {
      appLang = String(mode || 'auto');
      lsSet('agy_cloud_lang', appLang);
      resolvedLang = resolveLang(appLang);
      window.__AG_LANG__ = appLang;
      window.__AG_RESOLVED_LANG__ = resolvedLang;
      appConfig.locale = mapUpstreamLocale(resolvedLang);
      return true;
    },
    getPowerSettingsJson: function () {
      return JSON.stringify({ keepAwakeAlways: true, stopOnSwipe: false, idleTimeoutMinutes: 0 });
    },
    setPowerSettings: function () {},
    stopCoreAndExit: function () {},
    relaunchApp: function () {
      window.location.reload();
    },
    reportAgentActivity: function () {}
  });

  try {
    Object.defineProperty(window, 'Android', {
      value: cloudHostApi,
      writable: false,
      configurable: false
    });
  } catch (e) {
    window.Android = cloudHostApi;
  }
  window.AndroidBridge = window.Android;

  // Standard Web Microphone bridge for Live Voice Mode on iOS Safari HTTPS
  window.__agMicCallbacks = {};
  window.__agResolveMicAccess = function (id, st) {
    var fn = window.__agMicCallbacks[id];
    if (fn) {
      delete window.__agMicCallbacks[id];
      fn(st);
    }
  };
  window.desktopMic = {
    getAccessStatus: function () {
      if (navigator.permissions && navigator.permissions.query) {
        return navigator.permissions
          .query({ name: 'microphone' })
          .then(function (res) { return res.state === 'granted' ? 'granted' : res.state; })
          .catch(function () { return 'prompt'; });
      }
      return Promise.resolve('prompt');
    },
    requestAccess: function () {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        return Promise.resolve('denied');
      }
      return navigator.mediaDevices
        .getUserMedia({ audio: true })
        .then(function (stream) {
          stream.getTracks().forEach(function (t) { t.stop(); });
          return 'granted';
        })
        .catch(function () { return 'denied'; });
    },
    openSystemPreferences: function () {
      return Promise.resolve();
    }
  };

  // ---- Same-Origin Fetch Credentials Wrapper --------------------------------
  // Ensures session cookies are always sent even when fetch-rewrite.js sets credentials:'omit'.
  if (typeof window.fetch === 'function' && !window.__AGY_CLOUD_FETCH_PATCHED__) {
    var nativeFetch = window.fetch.bind(window);
    window.fetch = function (resource, init) {
      try {
        var reqUrl = typeof resource === 'string' ? resource : (resource && resource.url) || '';
        var isSameOrigin =
          !reqUrl ||
          reqUrl.charAt(0) === '/' ||
          reqUrl.indexOf('./') === 0 ||
          reqUrl.indexOf(origin) === 0;
        if (isSameOrigin) {
          var nextInit = {};
          if (init) {
            for (var k in init) {
              if (Object.prototype.hasOwnProperty.call(init, k)) nextInit[k] = init[k];
            }
          }
          if (!nextInit.credentials || nextInit.credentials === 'omit') {
            nextInit.credentials = 'same-origin';
          }
          return nativeFetch(resource, nextInit);
        }
      } catch (e) {}
      return nativeFetch(resource, init);
    };
    window.__AGY_CLOUD_FETCH_PATCHED__ = true;
  }

  // Intercept window.open for Google OAuth & local preview URLs
  if (typeof window.open === 'function' && !window.__AGY_CLOUD_OPEN_PATCHED__) {
    var nativeOpen = window.open.bind(window);
    window.open = function (url, target, features) {
      if (url && isGoogleAuthUrl(url)) {
        lastAuthUrl = String(url);
        showOAuthModal(lastAuthUrl);
        return null;
      }
      var rewritten = rewriteLocalPreviewUrl(url);
      return nativeOpen(rewritten, target, features);
    };
    window.__AGY_CLOUD_OPEN_PATCHED__ = true;
  }

  // ---- iOS Safe-Area, Keyboard & Cleanup CSS --------------------------------
  function injectCloudStyles() {
    if (!document.head || document.getElementById('agy-ios-cloud-styles')) return;
    var style = document.createElement('style');
    style.id = 'agy-ios-cloud-styles';
    style.textContent = [
      ':root { --agy-sat: env(safe-area-inset-top, 0px); --agy-sab: env(safe-area-inset-bottom, 0px); --agy-sal: env(safe-area-inset-left, 0px); --agy-sar: env(safe-area-inset-right, 0px); }',
      'html, body { height: 100dvh; height: var(--agy-vvh, 100dvh); overscroll-behavior: none; -webkit-tap-highlight-color: transparent; }',
      '#root { height: 100%; padding-top: var(--agy-sat); padding-bottom: var(--agy-sab); padding-left: var(--agy-sal); padding-right: var(--agy-sar); box-sizing: border-box; }',
      /* Hide Android APK-specific settings sections in Cloud Web mode */
      '#agy-settings-updates-section, #agy-settings-backup-section, #agy-settings-power-section, #agy-mobile-update-pill { display: none !important; }',
      /* iOS Cloud OAuth Helper Sheet & Status Banner */
      '#agy-cloud-status-pill { position: fixed; top: calc(var(--agy-sat) + 10px); left: 50%; transform: translateX(-50%); z-index: 2147483000; display: none; align-items: center; gap: 8px; padding: 8px 14px; border-radius: 999px; background: rgba(15, 23, 42, 0.92); color: #f8fafc; border: 1px solid rgba(56, 189, 248, 0.35); font: 500 13px/1.2 -apple-system, BlinkMacSystemFont, sans-serif; box-shadow: 0 10px 28px rgba(0,0,0,0.35); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); }',
      '#agy-cloud-status-pill.visible { display: inline-flex; }',
      '#agy-cloud-status-dot { width: 8px; height: 8px; border-radius: 50%; background: #38bdf8; animation: agyPulse 1.3s ease-in-out infinite; }',
      '@keyframes agyPulse { 0%,100% { opacity: 0.35; transform: scale(0.9); } 50% { opacity: 1; transform: scale(1.15); } }',
      '#agy-oauth-backdrop { position: fixed; inset: 0; z-index: 2147483500; background: rgba(2, 6, 23, 0.68); display: flex; align-items: flex-end; justify-content: center; padding: 16px 12px calc(var(--agy-sab) + 16px); backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); }',
      '@media (min-width: 640px) { #agy-oauth-backdrop { align-items: center; } }',
      '#agy-oauth-sheet { width: 100%; max-width: 440px; background: #111827; color: #f8fafc; border: 1px solid rgba(148, 163, 184, 0.25); border-radius: 20px; padding: 20px; font-family: -apple-system, BlinkMacSystemFont, sans-serif; box-shadow: 0 24px 64px rgba(0, 0, 0, 0.5); }',
      '#agy-oauth-sheet h3 { margin: 0 0 6px; font-size: 17px; font-weight: 700; }',
      '#agy-oauth-sheet p { margin: 0 0 12px; font-size: 13px; line-height: 1.5; color: #cbd5e1; }',
      '#agy-oauth-sheet .agy-btn { display: inline-flex; align-items: center; justify-content: center; width: 100%; height: 44px; border-radius: 12px; border: 0; font-size: 15px; font-weight: 600; cursor: pointer; text-decoration: none; box-sizing: border-box; touch-action: manipulation; }',
      '#agy-oauth-sheet .agy-btn-primary { background: #38bdf8; color: #082f49; margin-bottom: 14px; }',
      '#agy-oauth-sheet .agy-btn-submit { background: #22c55e; color: #052e16; margin-top: 10px; }',
      '#agy-oauth-sheet .agy-btn-ghost { background: transparent; color: #94a3b8; margin-top: 6px; height: 38px; font-size: 13px; }',
      '#agy-oauth-sheet input { width: 100%; height: 44px; border-radius: 12px; border: 1px solid rgba(148, 163, 184, 0.3); background: rgba(15, 23, 42, 0.8); color: #f8fafc; padding: 0 12px; font-size: 16px; box-sizing: border-box; outline: none; }',
      '#agy-oauth-sheet input:focus { border-color: #38bdf8; }',
      '#agy-oauth-msg { margin-top: 8px; font-size: 12.5px; min-height: 18px; color: #f87171; }',
      /* iOS File & Folder Importer inside Add Folder modal (z-[5100]) */
      '#agy-ios-folder-picker-bar { margin: 8px 12px 10px; padding: 12px; border-radius: 14px; background: rgba(15, 23, 42, 0.94); border: 1px solid rgba(56, 189, 248, 0.32); color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, sans-serif; box-sizing: border-box; }',
      '#agy-ios-folder-picker-bar .agy-fp-title { font-size: 12.5px; font-weight: 700; color: #38bdf8; margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between; }',
      '#agy-ios-folder-picker-bar .agy-fp-name { width: 100%; height: 38px; border-radius: 10px; border: 1px solid rgba(148, 163, 184, 0.28); background: rgba(2, 6, 23, 0.65); color: #f8fafc; padding: 0 10px; font-size: 16px; box-sizing: border-box; outline: none; margin-bottom: 8px; }',
      '#agy-ios-folder-picker-bar .agy-fp-name:focus { border-color: #38bdf8; }',
      '#agy-ios-folder-picker-bar .agy-fp-actions { display: flex; gap: 8px; flex-wrap: wrap; }',
      '#agy-ios-folder-picker-bar .agy-fp-btn { position: relative; flex: 1 1 135px; display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 40px; padding: 8px 10px; border-radius: 10px; font-size: 13px; font-weight: 600; cursor: pointer; touch-action: manipulation; overflow: hidden; user-select: none; -webkit-user-select: none; box-sizing: border-box; }',
      '#agy-ios-folder-picker-bar .agy-fp-btn-primary { background: #38bdf8; color: #082f49; }',
      '#agy-ios-folder-picker-bar .agy-fp-btn-secondary { background: rgba(148, 163, 184, 0.18); color: #e2e8f0; border: 1px solid rgba(148, 163, 184, 0.25); }',
      '#agy-ios-folder-picker-bar .agy-fp-btn input[type="file"] { position: absolute; inset: 0; opacity: 0; width: 100%; height: 100%; cursor: pointer; font-size: 16px; }',
      '#agy-ios-folder-picker-bar .agy-fp-status { margin-top: 8px; font-size: 12px; color: #94a3b8; line-height: 1.4; }',
      '#agy-ios-folder-picker-bar .agy-fp-chips-wrap { margin-top: 8px; padding-top: 8px; border-top: 1px solid rgba(148, 163, 184, 0.16); }',
      '#agy-ios-folder-picker-bar .agy-fp-chips-label { font-size: 11.5px; color: #94a3b8; margin-bottom: 6px; }',
      '#agy-ios-folder-picker-bar .agy-fp-chips { display: flex; flex-wrap: wrap; gap: 6px; max-height: 86px; overflow-y: auto; }',
      '#agy-ios-folder-picker-bar .agy-fp-chip { border: 1px solid rgba(148, 163, 184, 0.28); background: rgba(30, 41, 59, 0.8); color: #e2e8f0; border-radius: 999px; padding: 5px 10px; font-size: 12px; cursor: pointer; touch-action: manipulation; }'
    ].join('\n');
    document.head.appendChild(style);
  }

  // ---- Core Status Pill & Boot Overlay --------------------------------------
  function ensureStatusPill() {
    if (!document.body) return null;
    var el = document.getElementById('agy-cloud-status-pill');
    if (!el) {
      el = document.createElement('div');
      el.id = 'agy-cloud-status-pill';
      el.innerHTML = '<span id="agy-cloud-status-dot"></span><span id="agy-cloud-status-text"></span>';
      document.body.appendChild(el);
    }
    return el;
  }

  function setStatusPill(text, visible) {
    var el = ensureStatusPill();
    if (!el) return;
    var txt = el.querySelector('#agy-cloud-status-text');
    if (txt && text) txt.textContent = text;
    el.classList.toggle('visible', !!visible);
  }

  function hideBootOverlay() {
    var el = document.getElementById('agy-cloud-status-pill');
    if (el && engineReady) {
      el.classList.remove('visible');
    }
  }

  function showUrlToast(url) {
    var el = ensureStatusPill();
    if (!el) return;
    var txt = el.querySelector('#agy-cloud-status-text');
    if (txt) {
      txt.innerHTML = '';
      var a = document.createElement('a');
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.style.color = '#38bdf8';
      a.textContent = 'Mở liên kết: ' + url.slice(0, 40) + (url.length > 40 ? '…' : '');
      txt.appendChild(a);
    }
    el.classList.add('visible');
    setTimeout(function () { el.classList.remove('visible'); }, 9000);
  }

  // ---- iOS Google OAuth Relay Modal -----------------------------------------
  function closeOAuthModal() {
    var existing = document.getElementById('agy-oauth-backdrop');
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
  }

  function showOAuthModal(authUrl) {
    if (!document.body) {
      window.addEventListener('DOMContentLoaded', function () { showOAuthModal(authUrl); }, { once: true });
      return;
    }
    closeOAuthModal();

    var backdrop = document.createElement('div');
    backdrop.id = 'agy-oauth-backdrop';

    var sheet = document.createElement('div');
    sheet.id = 'agy-oauth-sheet';
    sheet.innerHTML = [
      '<h3>Đăng nhập Google Antigravity</h3>',
      '<p><b>Bước 1:</b> Bấm nút bên dưới để đăng nhập Google trên Safari.</p>',
      '<a class="agy-btn agy-btn-primary" id="agy-oauth-open-link" target="_blank" rel="noopener">Mở trang đăng nhập Google</a>',
      '<p><b>Bước 2:</b> Sau khi đăng nhập, Safari sẽ chuyển tới trang <code>http://localhost:...</code> báo không kết nối được (đây là bình thường trên VPS). Hãy <b>copy toàn bộ URL</b> trên thanh địa chỉ Safari rồi dán vào đây:</p>',
      '<input id="agy-oauth-callback-input" type="url" placeholder="http://localhost:xxxxx/oauth-callback?code=..." autocomplete="off" autocapitalize="off" spellcheck="false" />',
      '<button type="button" class="agy-btn agy-btn-submit" id="agy-oauth-submit-btn">Hoàn tất đăng nhập</button>',
      '<div id="agy-oauth-msg"></div>',
      '<button type="button" class="agy-btn agy-btn-ghost" id="agy-oauth-close-btn">Đóng</button>'
    ].join('');

    backdrop.appendChild(sheet);
    document.body.appendChild(backdrop);

    var openLink = sheet.querySelector('#agy-oauth-open-link');
    openLink.href = authUrl;

    var cbInput = sheet.querySelector('#agy-oauth-callback-input');
    var submitBtn = sheet.querySelector('#agy-oauth-submit-btn');
    var closeBtn = sheet.querySelector('#agy-oauth-close-btn');
    var msgEl = sheet.querySelector('#agy-oauth-msg');

    closeBtn.addEventListener('click', closeOAuthModal);
    backdrop.addEventListener('click', function (ev) {
      if (ev.target === backdrop) closeOAuthModal();
    });

    submitBtn.addEventListener('click', function () {
      var val = (cbInput.value || '').trim();
      if (!val) {
        msgEl.style.color = '#f87171';
        msgEl.textContent = 'Vui lòng dán URL http://localhost:... từ thanh địa chỉ Safari.';
        return;
      }
      submitBtn.disabled = true;
      submitBtn.textContent = 'Đang xác thực trên máy chủ...';
      msgEl.textContent = '';

      window.fetch('/api/cloud/oauth-callback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ callbackUrl: val })
      })
        .then(function (r) {
          return r.json().catch(function () { return {}; }).then(function (d) {
            if (!r.ok || !d.ok) throw new Error(d.error || ('HTTP ' + r.status));
            msgEl.style.color = '#4ade80';
            msgEl.textContent = 'Đăng nhập thành công! Đang tải lại giao diện...';
            setTimeout(function () {
              closeOAuthModal();
              window.location.reload();
            }, 900);
          });
        })
        .catch(function (err) {
          msgEl.style.color = '#f87171';
          msgEl.textContent = (err && err.message) || 'Không thể gửi callback tới máy chủ.';
          submitBtn.disabled = false;
          submitBtn.textContent = 'Hoàn tất đăng nhập';
        });
    });
  }

  // Expose helper so user can also reopen the OAuth sheet from console/UI if dismissed
  window.__agyOpenOAuthHelper = function () {
    showOAuthModal(lastAuthUrl || 'https://accounts.google.com');
  };

  // ---- Server-Sent Events (OAuth URLs + Core Lifecycle) ---------------------
  var sse = null;
  var sseRetryTimer = null;

  function connectCloudEvents() {
    if (typeof window.EventSource !== 'function') return;
    if (sse) {
      try { sse.close(); } catch (e) {}
      sse = null;
    }
    try {
      sse = new EventSource('/api/cloud/events', { withCredentials: true });
      sse.addEventListener('core_status', function (ev) {
        try {
          var data = JSON.parse(ev.data || '{}');
          engineReady = !!data.ready;
          appConfig.engineReady = engineReady;
          if (!engineReady) {
            setStatusPill(data.message || 'Đang khởi động Antigravity Core...', true);
          } else {
            setStatusPill('', false);
          }
        } catch (e) {}
      });
      sse.addEventListener('open_url', function (ev) {
        try {
          var data = JSON.parse(ev.data || '{}');
          if (data && data.url) {
            openExternalUrl(data.url);
          }
        } catch (e) {}
      });
      sse.onerror = function () {
        if (sse) {
          try { sse.close(); } catch (e) {}
          sse = null;
        }
        if (!sseRetryTimer) {
          sseRetryTimer = setTimeout(function () {
            sseRetryTimer = null;
            connectCloudEvents();
          }, 4000);
        }
      };
    } catch (e) {}
  }

  // ---- iOS Lifecycle & Resume Guard -----------------------------------------
  function triggerHostResume() {
    try {
      window.dispatchEvent(new CustomEvent('agy:host-resume', { detail: { source: 'ios-cloud-pwa' } }));
    } catch (e) {}
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') {
      triggerHostResume();
      if (!sse) connectCloudEvents();
    }
  });

  window.addEventListener('pageshow', function (ev) {
    if (ev && ev.persisted) {
      triggerHostResume();
    }
  });

  // Keep iOS visualViewport synced and prevent keyboard scroll drift
  if (window.visualViewport) {
    var syncVv = function () {
      var vv = window.visualViewport;
      if (vv && vv.height && document.documentElement) {
        document.documentElement.style.setProperty('--agy-vvh', Math.round(vv.height) + 'px');
      }
      if (window.scrollY !== 0) {
        window.scrollTo(0, 0);
      }
    };
    window.visualViewport.addEventListener('resize', syncVv, { passive: true });
    window.visualViewport.addEventListener('scroll', syncVv, { passive: true });
  }

  // ---- iOS File / ZIP / Cloud Folder Importer for "Add Folder" Modal --------
  function setReactInputValue(inputEl, val) {
    if (!inputEl) return;
    try {
      var desc = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
      if (desc && typeof desc.set === 'function') {
        desc.set.call(inputEl, val);
      } else {
        inputEl.value = val;
      }
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (e) {}
  }

  function findModalConfirmButton(modalRoot, pathInput) {
    var inputRow = pathInput && pathInput.parentElement;
    var candidates = [];
    if (inputRow) {
      candidates = Array.prototype.slice.call(inputRow.querySelectorAll('button'));
      if (candidates.length === 0 && inputRow.parentElement) {
        candidates = Array.prototype.slice.call(inputRow.parentElement.querySelectorAll('button'));
      }
    }
    if (candidates.length === 0) {
      candidates = Array.prototype.slice.call(modalRoot.querySelectorAll('button'));
    }
    for (var i = 0; i < candidates.length; i++) {
      var b = candidates[i];
      if (b.closest('#agy-ios-folder-picker-bar')) continue;
      var txt = (b.textContent || '').trim().toLowerCase();
      if (txt && txt !== 'cancel' && txt !== 'hủy' && txt !== 'x' && !b.disabled) {
        return b;
      }
    }
    return null;
  }

  function selectUploadedFolderInModal(modalRoot, pathInput, folderPath, statusEl) {
    setReactInputValue(pathInput, folderPath);
    if (statusEl) {
      statusEl.style.color = '#4ade80';
      statusEl.textContent = '✓ Đã sẵn sàng: ' + folderPath + ' — đang chọn thư mục...';
    }
    setTimeout(function () {
      var confirmBtn = findModalConfirmButton(modalRoot, pathInput);
      if (confirmBtn && !confirmBtn.disabled) {
        confirmBtn.click();
      } else if (pathInput) {
        pathInput.focus();
        pathInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
      }
    }, 220);
  }

  function sanitizeFolderName(name) {
    return String(name || '')
      .replace(/\.zip$/i, '')
      .replace(/[^\w\-. \u00C0-\u024F\u1E00-\u1EFF]+/g, '_')
      .replace(/^\.+/, '')
      .trim()
      .slice(0, 64);
  }

  function inferProjectName(customName, files) {
    var cleaned = sanitizeFolderName(customName);
    if (cleaned) return cleaned;
    if (files && files.length > 0) {
      var first = files[0];
      if (first.webkitRelativePath && first.webkitRelativePath.indexOf('/') > 0) {
        var topDir = sanitizeFolderName(first.webkitRelativePath.split('/')[0]);
        if (topDir) return topDir;
      }
      if (files.length === 1 && /\.zip$/i.test(first.name)) {
        var zipBase = sanitizeFolderName(first.name);
        if (zipBase) return zipBase;
      }
      var base = sanitizeFolderName(first.name.replace(/\.[^.]+$/, ''));
      if (base) return base;
    }
    var now = new Date();
    var pad = function (n) { return n < 10 ? '0' + n : '' + n; };
    return 'ios-project-' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
  }

  function enhanceInteractiveFolderPicker(modalRoot) {
    if (!modalRoot || modalRoot.getAttribute('data-agy-ios-enhanced') === '1') return;
    var inputs = modalRoot.querySelectorAll('input:not([type="file"]):not([type="checkbox"]):not([type="radio"])');
    if (!inputs || inputs.length === 0) return;

    var pathInput = null;
    for (var i = 0; i < inputs.length; i++) {
      if (!inputs[i].closest('#agy-ios-folder-picker-bar')) {
        pathInput = inputs[i];
        break;
      }
    }
    if (!pathInput) return;

    // Verify this overlay is actually a folder/path picker (value or placeholder looks like path, or has directory list)
    var valStr = String(pathInput.value || '').trim();
    var phStr = String(pathInput.getAttribute('placeholder') || '').toLowerCase();
    var looksLikeFolderPicker =
      valStr.charAt(0) === '/' ||
      phStr.indexOf('path') !== -1 ||
      phStr.indexOf('folder') !== -1 ||
      phStr.indexOf('dir') !== -1 ||
      phStr.indexOf('đường dẫn') !== -1 ||
      phStr.indexOf('thư mục') !== -1;
    if (!looksLikeFolderPicker) return;

    modalRoot.setAttribute('data-agy-ios-enhanced', '1');

    var bar = document.createElement('div');
    bar.id = 'agy-ios-folder-picker-bar';
    bar.innerHTML = [
      '<div class="agy-fp-title"><span>📱 Nhập File / Thư mục từ iPhone lên AWS</span></div>',
      '<input class="agy-fp-name" id="agy-fp-name-input" type="text" placeholder="Tên thư mục project mới (để trống = tự đặt)" autocomplete="off" autocapitalize="off" spellcheck="false" />',
      '<div class="agy-fp-actions">',
      '  <label class="agy-fp-btn agy-fp-btn-primary"><span>📁 Chọn File / .ZIP từ iPhone</span><input id="agy-fp-files-input" type="file" multiple /></label>',
      '  <label class="agy-fp-btn agy-fp-btn-secondary"><span>📂 Chọn Thư mục</span><input id="agy-fp-dir-input" type="file" webkitdirectory multiple /></label>',
      '</div>',
      '<div class="agy-fp-status" id="agy-fp-status">Mẹo iPhone: chọn nhiều tệp cùng lúc, hoặc nén thư mục thành .zip trong ứng dụng Tệp (Files) rồi chọn — server sẽ tự giải nén!</div>',
      '<div class="agy-fp-chips-wrap" id="agy-fp-chips-wrap" style="display:none">',
      '  <div class="agy-fp-chips-label">☁️ Hoặc chọn nhanh thư mục có sẵn trên AWS:</div>',
      '  <div class="agy-fp-chips" id="agy-fp-chips"></div>',
      '</div>'
    ].join('');

    // Stop key events inside our custom folder-name box from triggering parent picker shortcuts
    var nameInput = bar.querySelector('#agy-fp-name-input');
    ['keydown', 'keyup', 'keypress', 'mousedown', 'touchstart', 'click'].forEach(function (evName) {
      nameInput.addEventListener(evName, function (ev) { ev.stopPropagation(); });
    });
    bar.addEventListener('mousedown', function (ev) { ev.stopPropagation(); });
    bar.addEventListener('click', function (ev) { ev.stopPropagation(); });

    var statusEl = bar.querySelector('#agy-fp-status');
    var filesInput = bar.querySelector('#agy-fp-files-input');
    var dirInput = bar.querySelector('#agy-fp-dir-input');

    function handlePickedFiles(fileList) {
      if (!fileList || fileList.length === 0) return;
      var files = Array.prototype.slice.call(fileList);
      var projectName = inferProjectName(nameInput.value, files);
      nameInput.value = projectName;

      var isSingleZip = files.length === 1 && /\.zip$/i.test(files[0].name);
      statusEl.style.color = '#38bdf8';
      statusEl.textContent = isSingleZip
        ? 'Đang tải và giải nén ' + files[0].name + ' vào /data/projects/' + projectName + '...'
        : 'Đang tải 0/' + files.length + ' tệp vào /data/projects/' + projectName + '...';

      var uploaded = 0;
      var lastFolderPath = '/data/projects/' + projectName;

      function uploadNext(idx) {
        if (idx >= files.length) {
          selectUploadedFolderInModal(modalRoot, pathInput, lastFolderPath, statusEl);
          return Promise.resolve();
        }
        var f = files[idx];
        var rel = f.webkitRelativePath || f.name || ('file-' + idx);
        // Strip leading top-level folder when uploading via webkitdirectory if it matches projectName
        if (f.webkitRelativePath && f.webkitRelativePath.indexOf('/') > 0) {
          var parts = f.webkitRelativePath.split('/');
          if (parts.length > 1) rel = parts.slice(1).join('/');
        }
        var qs =
          'project=' + encodeURIComponent(projectName) +
          '&relPath=' + encodeURIComponent(rel) +
          '&extractZip=' + (isSingleZip ? '1' : '0');

        return window.fetch('/api/cloud/projects/upload?' + qs, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: f
        })
          .then(function (r) {
            return r.json().catch(function () { return {}; }).then(function (d) {
              if (!r.ok || !d.ok) throw new Error(d.error || ('HTTP ' + r.status));
              if (d.folderPath) lastFolderPath = d.folderPath;
              uploaded += 1;
              if (isSingleZip) {
                statusEl.textContent = '✓ Đã giải nén ' + (d.extractedCount || 0) + ' tệp vào ' + lastFolderPath;
              } else {
                statusEl.textContent = 'Đang tải ' + uploaded + '/' + files.length + ' tệp...';
              }
              return uploadNext(idx + 1);
            });
          });
      }

      uploadNext(0).catch(function (err) {
        statusEl.style.color = '#f87171';
        statusEl.textContent = 'Lỗi tải tệp: ' + ((err && err.message) || 'Không xác định');
      });
    }

    filesInput.addEventListener('change', function () {
      handlePickedFiles(filesInput.files);
      filesInput.value = '';
    });
    dirInput.addEventListener('change', function () {
      handlePickedFiles(dirInput.files);
      dirInput.value = '';
    });

    // Insert right below the modal's input header row
    var anchor = pathInput.closest('div');
    if (anchor && anchor.parentElement && anchor.parentElement.parentElement) {
      var headerRow = anchor.parentElement;
      if (headerRow.nextSibling) {
        headerRow.parentElement.insertBefore(bar, headerRow.nextSibling);
      } else {
        headerRow.parentElement.appendChild(bar);
      }
    } else {
      modalRoot.appendChild(bar);
    }

    // Load existing AWS folders as 1-tap chips
    window.fetch('/api/cloud/projects/list', { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data || !data.ok || !Array.isArray(data.folders) || data.folders.length === 0) return;
        var wrap = bar.querySelector('#agy-fp-chips-wrap');
        var chips = bar.querySelector('#agy-fp-chips');
        if (!wrap || !chips) return;
        chips.innerHTML = '';
        data.folders.forEach(function (f) {
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'agy-fp-chip';
          btn.textContent = '📁 ' + f.name;
          btn.addEventListener('click', function (ev) {
            ev.preventDefault();
            ev.stopPropagation();
            selectUploadedFolderInModal(modalRoot, pathInput, f.path, statusEl);
          });
          chips.appendChild(btn);
        });
        wrap.style.display = 'block';
      })
      .catch(function () {});
  }

  function installIosFolderPickerEnhancer() {
    if (!document.body || typeof MutationObserver !== 'function') return;
    var scanQueued = false;
    function scan() {
      scanQueued = false;
      var overlays = document.querySelectorAll('[class*="z-[5100]"]');
      for (var i = 0; i < overlays.length; i++) {
        enhanceInteractiveFolderPicker(overlays[i]);
      }
    }
    var obs = new MutationObserver(function () {
      if (scanQueued) return;
      scanQueued = true;
      setTimeout(scan, 60);
    });
    obs.observe(document.body, { childList: true, subtree: true });
    scan();
  }

  // ---- Bootstrap on DOM ready -----------------------------------------------
  injectCloudStyles();
  syncThemeColorMeta(resolvedTheme);
  if (desktopMode) applyDesktopMode(true);

  window.addEventListener('DOMContentLoaded', function () {
    injectCloudStyles();
    if (!engineReady) {
      setStatusPill('Đang khởi động Antigravity Core trên Cloud...', true);
    }
    connectCloudEvents();
    installIosFolderPickerEnhancer();

    // Register Service Worker for standalone iOS PWA installability
    if (
      'serviceWorker' in navigator &&
      (window.location.protocol === 'https:' || window.location.hostname === 'localhost')
    ) {
      navigator.serviceWorker.register('/cloud/sw.js', { scope: '/' }).catch(function (err) {
        console.warn('[AGY Cloud] SW register failed:', err);
      });
    }
  });
})();
