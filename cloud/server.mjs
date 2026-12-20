#!/usr/bin/env node
/**
 * Antigravity Cloud Gateway & Core Supervisor (iOS PWA Edition)
 *
 * Zero-dependency Node.js 20+ server that:
 *  1. Bootstraps & supervises the Linux ARM64 Antigravity `language_server` core
 *  2. Serves the mobile-optimized web UI (web/) with iOS PWA meta tags & cloud shim
 *  3. Reverse-proxies ConnectRPC streaming, HTTP, and WebSocket traffic to the local core
 *  4. Protects access with timing-safe password login + HMAC-signed HttpOnly session cookies
 *  5. Relays Google OAuth localhost callbacks directly from iPhone Safari to the VPS core
 *  6. Provides an authenticated /proxy/<port>/... preview tunnel for dev servers
 */

import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_DIR = path.resolve(process.env.AGY_REPO_DIR || path.resolve(__dirname, '..'));
const WEB_DIR = path.resolve(process.env.AGY_WEB_DIR || path.join(REPO_DIR, 'web'));
const CLOUD_PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.resolve(process.env.AGY_DATA_DIR || '/data');
const WORKSPACE_DIR = path.resolve(process.env.AGY_WORKSPACE_DIR || path.join(DATA_DIR, 'projects'));
const RUNTIME_DIR = path.join(DATA_DIR, 'runtime');
const APP_DATA_DIR = path.join(DATA_DIR, '.gemini', 'antigravity');
const GEMINI_CONFIG_DIR = path.join(DATA_DIR, '.gemini', 'config');

const HOST = process.env.HOST || '0.0.0.0';
const PORT = parseInt(process.env.PORT || '8080', 10);
const CORE_PORT = parseInt(process.env.AGY_CORE_PORT || '45157', 10);
const ALLOW_NO_AUTH = process.env.AGY_ALLOW_NO_AUTH === '1';
const SKIP_CORE = process.env.AGY_SKIP_CORE === '1';
const USE_BUNDLED_GLIBC = process.env.AGY_USE_BUNDLED_GLIBC || 'auto';
const GO_MEM_LIMIT = process.env.AGY_GOMEMLIMIT || '1536MiB';
const SESSION_COOKIE_NAME = 'agy_session';
const SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60; // 30 days
const START_TIME = Date.now();

// ---- Read CORE_VERSION from config/app.env ----------------------------------
function readCoreVersion() {
  if (process.env.AGY_CORE_VERSION) return process.env.AGY_CORE_VERSION.trim();
  try {
    const raw = fs.readFileSync(path.join(REPO_DIR, 'config', 'app.env'), 'utf8');
    const match = raw.match(/^CORE_VERSION=(.+)$/m);
    if (match && match[1]) return match[1].trim();
  } catch {}
  return '2.42.0';
}

const CORE_VERSION = readCoreVersion();

// ---- Secrets & Password Setup -----------------------------------------------
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(WORKSPACE_DIR, { recursive: true });

function loadOrCreateSecret(filePath, byteLen = 32) {
  try {
    const existing = fs.readFileSync(filePath, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch {}
  const secret = crypto.randomBytes(byteLen).toString('hex');
  try {
    fs.writeFileSync(filePath, secret + '\n', { mode: 0o600 });
  } catch {}
  return secret;
}

const SESSION_SECRET =
  process.env.AGY_SESSION_SECRET ||
  loadOrCreateSecret(path.join(DATA_DIR, '.gateway-session-secret'), 32);

const CSRF_TOKEN = process.env.AGY_CSRF_TOKEN || crypto.randomUUID();

let GATEWAY_PASSWORD = (process.env.AGY_PASSWORD || '').trim();
let PASSWORD_GENERATED = false;
if (!ALLOW_NO_AUTH && !GATEWAY_PASSWORD) {
  GATEWAY_PASSWORD = crypto.randomBytes(12).toString('base64url');
  PASSWORD_GENERATED = true;
}

function sha256Buf(str) {
  return crypto.createHash('sha256').update(String(str)).digest();
}

function timingSafeEqualsStr(a, b) {
  return crypto.timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

function signSession(payloadObj) {
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

function verifySession(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const payloadB64 = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payloadB64).digest('base64url');
  if (!timingSafeEqualsStr(sig, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!payload || typeof payload.exp !== 'number' || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const out = Object.create(null);
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function isRequestSecure(req) {
  const xfp = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  if (xfp.split(',')[0].trim() === 'https') return true;
  return Boolean(req.socket && req.socket.encrypted);
}

function isCookieAuthenticated(req) {
  if (ALLOW_NO_AUTH) return true;
  const cookies = parseCookies(req);
  return Boolean(verifySession(cookies[SESSION_COOKIE_NAME]));
}

function isCsrfTokenValid(req, parsedUrl) {
  const headerToken = req.headers['x-codeium-csrf-token'];
  if (typeof headerToken === 'string' && headerToken.length > 0 && timingSafeEqualsStr(headerToken, CSRF_TOKEN)) {
    return true;
  }
  const queryToken = parsedUrl.searchParams.get('csrf_token');
  if (queryToken && timingSafeEqualsStr(queryToken, CSRF_TOKEN)) {
    return true;
  }
  return false;
}

// ---- Login Rate Limiter -----------------------------------------------------
const loginFailures = new Map();
const MAX_LOGIN_FAILURES = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = loginFailures.get(ip);
  if (!entry) return true;
  if (now - entry.firstAt > LOGIN_WINDOW_MS) {
    loginFailures.delete(ip);
    return true;
  }
  return entry.count < MAX_LOGIN_FAILURES;
}

function recordLoginFailure(ip) {
  const now = Date.now();
  const entry = loginFailures.get(ip);
  if (!entry || now - entry.firstAt > LOGIN_WINDOW_MS) {
    loginFailures.set(ip, { count: 1, firstAt: now });
  } else {
    entry.count += 1;
  }
}

// ---- SSE Clients & OAuth Port Tracking --------------------------------------
const sseClients = new Set();
const pendingOAuthPorts = new Map(); // port -> expiresAtMs
const OAUTH_PORT_TTL_MS = 15 * 60 * 1000;

let coreProcess = null;
let coreReady = false;
let coreStatusMessage = SKIP_CORE ? 'Core skipped (AGY_SKIP_CORE=1)' : 'Đang chuẩn bị Antigravity Core...';
let shuttingDown = false;
let restartAttempt = 0;
let coreStartedAt = 0;

function broadcastSse(eventName, dataObj) {
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function setCoreStatus(ready, message) {
  coreReady = !!ready;
  coreStatusMessage = message || (ready ? 'Ready' : 'Starting...');
  broadcastSse('core_status', { ready: coreReady, message: coreStatusMessage });
}

function trackOAuthPortsFromUrl(rawUrl) {
  try {
    const outer = new URL(rawUrl);
    const candidates = [
      outer.searchParams.get('redirect_uri'),
      outer.searchParams.get('continue'),
      outer.searchParams.get('callback'),
      rawUrl
    ].filter(Boolean);

    for (const c of candidates) {
      try {
        const inner = new URL(c);
        const h = inner.hostname.toLowerCase();
        const p = parseInt(inner.port, 10);
        if ((h === 'localhost' || h === '127.0.0.1') && p >= 1024 && p <= 65535 && p !== CORE_PORT) {
          pendingOAuthPorts.set(p, Date.now() + OAUTH_PORT_TTL_MS);
          console.log(`[oauth] Tracked pending OAuth callback port: ${p}`);
        }
      } catch {}
    }
  } catch {}
}

function isAllowedOAuthCallback(urlObj) {
  const host = urlObj.hostname.toLowerCase();
  if (urlObj.protocol !== 'http:') return false;
  if (host !== 'localhost' && host !== '127.0.0.1') return false;
  const port = parseInt(urlObj.port, 10);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === CORE_PORT || port === PORT) {
    return false;
  }
  const now = Date.now();
  for (const [p, exp] of pendingOAuthPorts.entries()) {
    if (now > exp) pendingOAuthPorts.delete(p);
  }
  if (pendingOAuthPorts.has(port)) return true;
  // Also allow manual paste of standard Google OAuth redirect URLs containing code & state
  const hasCode = urlObj.searchParams.has('code');
  const hasState = urlObj.searchParams.has('state');
  const looksOAuthPath = /oauth|callback|auth/i.test(urlObj.pathname);
  return hasCode && (hasState || looksOAuthPath);
}

// ---- Core Bootstrap & Supervisor --------------------------------------------
function copyIfAbsent(src, dest) {
  if (!fs.existsSync(src)) return;
  try {
    const st = fs.statSync(dest);
    if (st.size > 0) return;
  } catch {}
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function prepareCoreRuntime() {
  // 1. Sync /etc/resolv.conf -> $DATA_DIR/etc/resolv.conf (required by patched language_server)
  const localEtc = path.join(DATA_DIR, 'etc');
  fs.mkdirSync(localEtc, { recursive: true });
  const localResolv = path.join(localEtc, 'resolv.conf');
  let resolvContent = '';
  try {
    resolvContent = fs.readFileSync('/etc/resolv.conf', 'utf8');
  } catch {}
  if (!resolvContent || !/nameserver\s+\S+/i.test(resolvContent)) {
    resolvContent = 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n';
  }
  fs.writeFileSync(localResolv, resolvContent, 'utf8');

  // 2. Seed onboarding files so Welcome wizard is skipped (idempotent)
  const seedDir = path.join(REPO_DIR, 'core', 'seed');
  fs.mkdirSync(APP_DATA_DIR, { recursive: true });
  fs.mkdirSync(path.join(APP_DATA_DIR, 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(APP_DATA_DIR, 'skills'), { recursive: true });
  fs.mkdirSync(GEMINI_CONFIG_DIR, { recursive: true });
  fs.mkdirSync(path.join(GEMINI_CONFIG_DIR, 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(GEMINI_CONFIG_DIR, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(GEMINI_CONFIG_DIR, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(GEMINI_CONFIG_DIR, 'sidecars'), { recursive: true });
  fs.mkdirSync(path.join(GEMINI_CONFIG_DIR, 'projects'), { recursive: true });

  copyIfAbsent(path.join(seedDir, 'jetski_state.pbtxt'), path.join(APP_DATA_DIR, 'jetski_state.pbtxt'));
  copyIfAbsent(path.join(seedDir, 'antigravity_state.pbtxt'), path.join(APP_DATA_DIR, 'antigravity_state.pbtxt'));
  copyIfAbsent(path.join(seedDir, 'AGENTS.md'), path.join(GEMINI_CONFIG_DIR, 'AGENTS.md'));

  const outsideProject = path.join(GEMINI_CONFIG_DIR, 'projects', 'outside-of-project.json');
  if (!fs.existsSync(outsideProject)) {
    fs.writeFileSync(outsideProject, '{}\n', 'utf8');
  }

  // 3. Extract language_server from core/language_server.tar.xz if needed
  const binDir = path.join(RUNTIME_DIR, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const coreBin = path.join(binDir, 'language_server');
  const archivePath = path.join(REPO_DIR, 'core', 'language_server.tar.xz');
  const markerPath = path.join(RUNTIME_DIR, '.core_archive_sig');

  if (fs.existsSync(archivePath)) {
    const stat = fs.statSync(archivePath);
    const sig = `${stat.size}:${Math.floor(stat.mtimeMs)}`;
    let prevSig = '';
    try {
      prevSig = fs.readFileSync(markerPath, 'utf8').trim();
    } catch {}

    if (!fs.existsSync(coreBin) || prevSig !== sig) {
      setCoreStatus(false, 'Đang giải nén Antigravity Core (~252 MB)...');
      console.log(`[core] Extracting ${archivePath} -> ${binDir}`);
      const res = spawnSync('tar', ['-xJf', archivePath, '-C', binDir], { stdio: 'inherit' });
      if (res.status !== 0) {
        throw new Error(`Failed to extract language_server.tar.xz (exit ${res.status})`);
      }
      fs.chmodSync(coreBin, 0o755);
      fs.writeFileSync(markerPath, sig + '\n', 'utf8');
    }
  }

  if (!fs.existsSync(coreBin)) {
    throw new Error(`language_server binary not found at ${coreBin}`);
  }

  // Ensure open-url hook is executable
  const hookPath = path.join(__dirname, 'open-url-hook.sh');
  try {
    fs.chmodSync(hookPath, 0o755);
  } catch {}

  return { coreBin, hookPath };
}

function buildCoreCommand(coreBin) {
  const glibcDir = path.join(REPO_DIR, 'core', 'glibc');
  const loaderPath = path.join(glibcDir, 'ld-linux-aarch64.so.1');
  const lseCompat = path.join(glibcDir, 'liblse_compat.so');

  const coreArgs = [
    '--standalone',
    '--override_ide_name', 'antigravity',
    '--subclient_type', 'hub',
    '--override_ide_version', CORE_VERSION,
    '--override_user_agent_name', 'antigravity',
    '--https_server_port', String(CORE_PORT),
    '--csrf_token', CSRF_TOKEN,
    '--app_data_dir', 'antigravity',
    '--web_bundle_path', WEB_DIR,
    '--api_server_url', 'https://generativelanguage.googleapis.com',
    '--cloud_code_endpoint', 'https://daily-cloudcode-pa.googleapis.com',
    '--enable_sidecars'
  ];

  const shouldUseBundledGlibc =
    USE_BUNDLED_GLIBC === '1' ||
    (USE_BUNDLED_GLIBC === 'auto' && fs.existsSync(loaderPath));

  if (shouldUseBundledGlibc) {
    try {
      fs.chmodSync(loaderPath, 0o755);
    } catch {}
    const loaderArgs = ['--library-path', glibcDir];
    if (fs.existsSync(lseCompat)) {
      loaderArgs.push('--preload', lseCompat);
    }
    loaderArgs.push(coreBin, ...coreArgs);
    return { cmd: loaderPath, args: loaderArgs };
  }

  return { cmd: coreBin, args: coreArgs };
}

function probeCoreOnce() {
  return new Promise((resolve) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port: CORE_PORT,
        path: '/',
        method: 'GET',
        rejectUnauthorized: false,
        timeout: 1500
      },
      (res) => {
        res.resume();
        resolve(true);
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

async function waitForCoreReady(child) {
  while (!shuttingDown && coreProcess === child) {
    const up = await probeCoreOnce();
    if (up) {
      setCoreStatus(true, 'Antigravity Core sẵn sàng');
      console.log(`[core] Ready on https://127.0.0.1:${CORE_PORT}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 800));
  }
}

function handleCoreLine(line) {
  if (!line) return;
  const openIdx = line.indexOf('ANTIGRAVITY_OPEN_URL:');
  if (openIdx !== -1) {
    const urlStr = line.slice(openIdx + 'ANTIGRAVITY_OPEN_URL:'.length).trim();
    if (urlStr) {
      console.log(`[core] Captured open URL: ${urlStr.split('?')[0]}`);
      trackOAuthPortsFromUrl(urlStr);
      broadcastSse('open_url', { url: urlStr });
    }
    return;
  }
  console.log(`[core] ${line}`);
}

function startCoreSupervisor() {
  if (SKIP_CORE) {
    console.log('[core] Skipping core launch (AGY_SKIP_CORE=1)');
    setCoreStatus(true, 'Dry-run mode (AGY_SKIP_CORE=1)');
    return;
  }

  let prepared;
  try {
    prepared = prepareCoreRuntime();
  } catch (err) {
    console.error('[core] Bootstrap error:', err);
    setCoreStatus(false, `Lỗi khởi tạo core: ${err.message}`);
    return;
  }

  const { cmd, args } = buildCoreCommand(prepared.coreBin);
  const env = { ...process.env };
  env.HOME = DATA_DIR;
  env.ANTIGRAVITY_APP_DATA_DIR = APP_DATA_DIR;
  env.TMPDIR = process.env.TMPDIR || '/tmp';
  env.LANG = 'C.UTF-8';
  env.LC_ALL = 'C.UTF-8';
  env.GODEBUG = env.GODEBUG ? `${env.GODEBUG},netdns=go` : 'netdns=go';
  env.GOMEMLIMIT = GO_MEM_LIMIT;
  env.ANTIGRAVITY_VSCODE_HOST = '1';
  env.BROWSER = prepared.hookPath;

  const sysCa = '/etc/ssl/certs/ca-certificates.crt';
  const bundledCa = path.join(REPO_DIR, 'core', 'certs', 'ca-certificates.crt');
  if (!env.SSL_CERT_FILE) {
    env.SSL_CERT_FILE = fs.existsSync(sysCa) ? sysCa : bundledCa;
  }

  delete env.LD_LIBRARY_PATH;
  delete env.LD_PRELOAD;

  setCoreStatus(false, 'Đang khởi động Antigravity Core...');
  coreStartedAt = Date.now();
  console.log(`[core] Spawning: ${cmd} (${args.length} args) in cwd=${DATA_DIR}`);

  const child = spawn(cmd, args, {
    cwd: DATA_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  coreProcess = child;

  readline.createInterface({ input: child.stdout }).on('line', handleCoreLine);
  readline.createInterface({ input: child.stderr }).on('line', handleCoreLine);

  waitForCoreReady(child);

  child.on('exit', (code, signal) => {
    if (coreProcess === child) coreProcess = null;
    setCoreStatus(false, `Core đã dừng (code=${code}, signal=${signal}), đang khởi động lại...`);
    console.warn(`[core] Exited (code=${code}, signal=${signal})`);
    if (shuttingDown) return;

    const uptimeMs = Date.now() - coreStartedAt;
    if (uptimeMs > 60_000) restartAttempt = 0;
    const delays = [2000, 5000, 10000, 30000];
    const delay = delays[Math.min(restartAttempt, delays.length - 1)];
    restartAttempt += 1;
    console.log(`[core] Restarting in ${delay}ms...`);
    setTimeout(startCoreSupervisor, delay);
  });
}

// ---- MIME Types & Static File Serving ---------------------------------------
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8'
};

function getMime(filePath) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function safeResolve(baseDir, relPath) {
  const normalized = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const full = path.resolve(baseDir, normalized);
  const base = path.resolve(baseDir);
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  return full;
}

function serveStaticFile(res, filePath, extraHeaders = {}) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    res.writeHead(200, {
      'Content-Type': getMime(filePath),
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
      ...extraHeaders
    });
    fs.createReadStream(filePath).pipe(res);
    return true;
  } catch {
    return false;
  }
}

// ---- HTML Injector for iOS PWA ----------------------------------------------
function buildInjectedIndexHtml() {
  const indexPath = path.join(WEB_DIR, 'index.html');
  const html = fs.readFileSync(indexPath, 'utf8');

  const bootJson = JSON.stringify({
    csrfToken: CSRF_TOKEN,
    appVersion: CORE_VERSION,
    dataDir: DATA_DIR,
    runtimeDir: RUNTIME_DIR,
    appDataDir: APP_DATA_DIR,
    workspaceRoot: WORKSPACE_DIR,
    corePort: CORE_PORT,
    coreReady,
    authEnabled: !ALLOW_NO_AUTH
  }).replace(/</g, '\\u003c');

  const pwaHeadInjection = [
    '    <!-- Antigravity Cloud iOS PWA Tags -->',
    '    <meta name="apple-mobile-web-app-capable" content="yes" />',
    '    <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />',
    '    <meta name="apple-mobile-web-app-title" content="Antigravity" />',
    '    <meta name="mobile-web-app-capable" content="yes" />',
    '    <meta name="theme-color" content="#0b0e17" />',
    '    <link rel="manifest" href="/cloud/manifest.json" />',
    '    <link rel="apple-touch-icon" href="/antigravity-icon.png" />',
    `    <script>window.__AGY_CLOUD_BOOT__=${bootJson};</script>`,
    '    <script src="/cloud/ios-cloud-shim.js"></script>',
    '    <script src="./generated/patches/startup_ready.js"></script>'
  ].join('\n');

  const headIdx = html.indexOf('<head>');
  if (headIdx >= 0) {
    const insertAt = headIdx + '<head>'.length;
    return html.slice(0, insertAt) + '\n' + pwaHeadInjection + html.slice(insertAt);
  }
  return pwaHeadInjection + '\n' + html;
}

// ---- Request Body Helper ----------------------------------------------------
function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

// ---- Reverse Proxy (Streaming HTTP + ConnectRPC + Dev Preview) --------------
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
]);

function filterHeaders(rawHeaders, overrides = {}) {
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    const lower = k.toLowerCase();
    if (HOP_BY_HOP.has(lower) || v === undefined) continue;
    out[k] = v;
  }
  return { ...out, ...overrides };
}

function isCoreRpcPath(pathname) {
  return (
    pathname.startsWith('/exa.') ||
    pathname.startsWith('/jetski.') ||
    pathname.startsWith('/voice/') ||
    pathname.includes('Service') ||
    pathname.includes('connect-websocket')
  );
}

const coreHttpsAgent = new https.Agent({
  keepAlive: true,
  rejectUnauthorized: false
});

function proxyToCoreHttp(req, res) {
  const headers = filterHeaders(req.headers, {
    host: `127.0.0.1:${CORE_PORT}`
  });
  // Ensure CSRF header is present for authenticated cookie sessions
  if (!headers['x-codeium-csrf-token']) {
    headers['x-codeium-csrf-token'] = CSRF_TOKEN;
  }

  const proxyReq = https.request(
    {
      host: '127.0.0.1',
      port: CORE_PORT,
      method: req.method,
      path: req.url,
      headers,
      agent: coreHttpsAgent,
      rejectUnauthorized: false
    },
    (proxyRes) => {
      const respHeaders = filterHeaders(proxyRes.headers);
      // Disable reverse-proxy buffering (Nginx/Caddy) for live ConnectRPC streams
      respHeaders['X-Accel-Buffering'] = 'no';
      res.writeHead(proxyRes.statusCode || 502, respHeaders);
      res.flushHeaders();
      proxyRes.pipe(res);
    }
  );

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      sendJson(res, 503, {
        error: 'Antigravity Core is starting or unavailable',
        detail: err.message
      });
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  res.on('close', () => {
    if (!res.writableEnded && !proxyReq.destroyed) {
      proxyReq.destroy();
    }
  });

  req.pipe(proxyReq);
}

function proxyToLocalDevPort(req, res, targetPort, targetPath) {
  const headers = filterHeaders(req.headers, {
    host: `127.0.0.1:${targetPort}`
  });

  const proxyReq = http.request(
    {
      host: '127.0.0.1',
      port: targetPort,
      method: req.method,
      path: targetPath,
      headers
    },
    (proxyRes) => {
      const respHeaders = filterHeaders(proxyRes.headers);
      res.writeHead(proxyRes.statusCode || 502, respHeaders);
      res.flushHeaders();
      proxyRes.pipe(res);
    }
  );

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      sendJson(res, 502, { error: `Preview port ${targetPort} unreachable`, detail: err.message });
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  res.on('close', () => {
    if (!res.writableEnded && !proxyReq.destroyed) {
      proxyReq.destroy();
    }
  });

  req.pipe(proxyReq);
}

// ---- HTTP Request Router ----------------------------------------------------
const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  // 1. Public endpoints (health, login UI/API, PWA manifest/SW/icon)
  if (pathname === '/api/cloud/health') {
    return sendJson(res, 200, {
      ok: true,
      coreReady,
      coreStatusMessage,
      coreVersion: CORE_VERSION,
      uptimeSec: Math.floor((Date.now() - START_TIME) / 1000)
    });
  }

  if (pathname === '/cloud/login' && req.method === 'GET') {
    if (isCookieAuthenticated(req)) {
      res.writeHead(302, { Location: '/' });
      return res.end();
    }
    if (!serveStaticFile(res, path.join(CLOUD_PUBLIC_DIR, 'login.html'), { 'Cache-Control': 'no-store' })) {
      sendJson(res, 500, { error: 'login.html missing' });
    }
    return;
  }

  if (pathname === '/api/cloud/login' && req.method === 'POST') {
    const ip = getClientIp(req);
    if (!checkRateLimit(ip)) {
      return sendJson(res, 429, { error: 'Quá nhiều lần thử sai. Vui lòng đợi 15 phút.' });
    }
    try {
      const body = await readJsonBody(req);
      const pwd = String(body.password || '');
      if (ALLOW_NO_AUTH || (pwd && timingSafeEqualsStr(pwd, GATEWAY_PASSWORD))) {
        loginFailures.delete(ip);
        const token = signSession({
          sub: 'owner',
          iat: Date.now(),
          exp: Date.now() + SESSION_MAX_AGE_SEC * 1000
        });
        const cookieFlags = [
          `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
          'Path=/',
          'HttpOnly',
          'SameSite=Lax',
          `Max-Age=${SESSION_MAX_AGE_SEC}`
        ];
        if (isRequestSecure(req)) cookieFlags.push('Secure');
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookieFlags.join('; ') });
      }
      recordLoginFailure(ip);
      return sendJson(res, 401, { error: 'Mật khẩu không đúng.' });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (pathname === '/api/cloud/logout' && req.method === 'POST') {
    const cookieFlags = [
      `${SESSION_COOKIE_NAME}=`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=0'
    ];
    if (isRequestSecure(req)) cookieFlags.push('Secure');
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookieFlags.join('; ') });
  }

  if (pathname === '/cloud/manifest.json') {
    return serveStaticFile(res, path.join(CLOUD_PUBLIC_DIR, 'manifest.json'), {
      'Content-Type': 'application/manifest+json; charset=utf-8'
    }) || sendJson(res, 404, { error: 'Not found' });
  }

  if (pathname === '/cloud/sw.js') {
    return serveStaticFile(res, path.join(CLOUD_PUBLIC_DIR, 'sw.js'), {
      'Service-Worker-Allowed': '/',
      'Cache-Control': 'no-cache'
    }) || sendJson(res, 404, { error: 'Not found' });
  }

  if (pathname === '/antigravity-icon.png') {
    return serveStaticFile(res, path.join(WEB_DIR, 'antigravity-icon.png')) ||
      sendJson(res, 404, { error: 'Not found' });
  }

  // 2. Cloud Control APIs (strictly cookie-authenticated)
  if (pathname.startsWith('/api/cloud/')) {
    if (!isCookieAuthenticated(req)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    if (pathname === '/api/cloud/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.flushHeaders();
      sseClients.add(res);
      res.write(`event: core_status\ndata: ${JSON.stringify({ ready: coreReady, message: coreStatusMessage })}\n\n`);

      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(keepAlive);
          sseClients.delete(res);
        }
      }, 20_000);

      res.on('close', () => {
        clearInterval(keepAlive);
        sseClients.delete(res);
      });
      return;
    }

    if (pathname === '/api/cloud/oauth-callback' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const rawCb = String(body.callbackUrl || '').trim();
        let cbUrl;
        try {
          cbUrl = new URL(rawCb);
        } catch {
          return sendJson(res, 400, { ok: false, error: 'URL không hợp lệ.' });
        }

        if (!isAllowedOAuthCallback(cbUrl)) {
          return sendJson(res, 403, {
            ok: false,
            error: 'URL callback phải là http://localhost:<port>/... có tham số OAuth hợp lệ từ Google.'
          });
        }

        const cbPort = parseInt(cbUrl.port, 10);
        const cbPath = cbUrl.pathname + cbUrl.search;

        await new Promise((resolve, reject) => {
          const relayReq = http.request(
            {
              host: '127.0.0.1',
              port: cbPort,
              path: cbPath,
              method: 'GET',
              timeout: 10_000
            },
            (relayRes) => {
              relayRes.resume();
              relayRes.on('end', () => resolve(relayRes.statusCode || 200));
            }
          );
          relayReq.on('error', reject);
          relayReq.on('timeout', () => {
            relayReq.destroy(new Error('Callback port timed out'));
          });
          relayReq.end();
        }).then((status) => {
          pendingOAuthPorts.delete(cbPort);
          console.log(`[oauth] Relayed Google OAuth callback to 127.0.0.1:${cbPort} -> HTTP ${status}`);
          sendJson(res, 200, { ok: true, status });
        });
      } catch (err) {
        return sendJson(res, 502, {
          ok: false,
          error: `Không gửi được callback tới core (có thể link đã hết hạn): ${err.message}`
        });
      }
      return;
    }

    // List existing project directories in WORKSPACE_DIR (/data/projects)
    if (pathname === '/api/cloud/projects/list' && req.method === 'GET') {
      try {
        fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
        const entries = fs.readdirSync(WORKSPACE_DIR, { withFileTypes: true })
          .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
          .map((e) => ({
            name: e.name,
            path: path.join(WORKSPACE_DIR, e.name)
          }))
          .sort((a, b) => a.name.localeCompare(b.name));
        return sendJson(res, 200, { ok: true, root: WORKSPACE_DIR, folders: entries });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message });
      }
    }

    // Create a new folder inside WORKSPACE_DIR (/data/projects/<name>)
    if (pathname === '/api/cloud/projects/create' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const rawName = String(body.name || '').trim();
        const safeName = rawName
          .replace(/[^\p{L}\p{N}_\- .]+/gu, '_')
          .replace(/^\.+/, '')
          .trim()
          .slice(0, 80);
        if (!safeName) {
          return sendJson(res, 400, { ok: false, error: 'Tên thư mục không hợp lệ.' });
        }
        const targetDir = safeResolve(WORKSPACE_DIR, safeName);
        if (!targetDir || targetDir === WORKSPACE_DIR) {
          return sendJson(res, 400, { ok: false, error: 'Đường dẫn thư mục không hợp lệ.' });
        }
        fs.mkdirSync(targetDir, { recursive: true });
        return sendJson(res, 200, { ok: true, name: safeName, path: targetDir });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message });
      }
    }

    // Stream-upload a file (or .zip archive to extract) from iOS Files into /data/projects/<project>/
    if (pathname === '/api/cloud/projects/upload' && req.method === 'POST') {
      const MAX_UPLOAD_BYTES = 150 * 1024 * 1024; // 150 MB per file
      const rawProject = String(parsedUrl.searchParams.get('project') || '').trim();
      const safeProject = rawProject
        .replace(/[^\p{L}\p{N}_\- .]+/gu, '_')
        .replace(/^\.+/, '')
        .trim()
        .slice(0, 80);
      if (!safeProject) {
        return sendJson(res, 400, { ok: false, error: 'Thiếu tên thư mục project.' });
      }
      const projectDir = safeResolve(WORKSPACE_DIR, safeProject);
      if (!projectDir || projectDir === WORKSPACE_DIR) {
        return sendJson(res, 400, { ok: false, error: 'Tên project không hợp lệ.' });
      }
      fs.mkdirSync(projectDir, { recursive: true });

      const rawRel = String(parsedUrl.searchParams.get('relPath') || 'uploaded-file')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '');
      const extractZip = parsedUrl.searchParams.get('extractZip') === '1' && /\.zip$/i.test(rawRel);

      const destFile = extractZip
        ? path.join('/tmp', `agy-upload-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.zip`)
        : safeResolve(projectDir, rawRel);

      if (!destFile) {
        return sendJson(res, 400, { ok: false, error: 'Đường dẫn tệp không hợp lệ.' });
      }
      fs.mkdirSync(path.dirname(destFile), { recursive: true });

      let received = 0;
      let aborted = false;
      const ws = fs.createWriteStream(destFile);

      try {
        await new Promise((resolve, reject) => {
          req.on('data', (chunk) => {
            received += chunk.length;
            if (received > MAX_UPLOAD_BYTES) {
              aborted = true;
              ws.destroy();
              reject(new Error('Tệp vượt quá giới hạn 150 MB.'));
              req.destroy();
              return;
            }
            if (!ws.write(chunk)) {
              req.pause();
              ws.once('drain', () => req.resume());
            }
          });
          req.on('end', () => {
            if (!aborted) ws.end();
          });
          req.on('error', (err) => {
            ws.destroy();
            reject(err);
          });
          ws.on('finish', resolve);
          ws.on('error', reject);
        });

        if (extractZip) {
          const pyExtract = [
            'import os, sys, zipfile, shutil',
            'zp, outdir = sys.argv[1], os.path.realpath(sys.argv[2])',
            'with zipfile.ZipFile(zp, "r") as zf:',
            '    infos = [i for i in zf.infolist() if not i.filename.startswith("__MACOSX/") and os.path.basename(i.filename) != ".DS_Store"]',
            '    roots = set(i.filename.split("/", 1)[0] for i in infos if i.filename and not i.filename.startswith("/"))',
            '    strip_prefix = (next(iter(roots)) + "/") if (len(roots) == 1 and any("/" in i.filename for i in infos)) else ""',
            '    count = 0',
            '    for info in infos:',
            '        if info.is_dir(): continue',
            '        rel = info.filename[len(strip_prefix):] if (strip_prefix and info.filename.startswith(strip_prefix)) else info.filename',
            '        rel = rel.lstrip("/")',
            '        if not rel: continue',
            '        target = os.path.realpath(os.path.join(outdir, rel))',
            '        if target != outdir and not target.startswith(outdir + os.sep): continue',
            '        os.makedirs(os.path.dirname(target), exist_ok=True)',
            '        with zf.open(info) as src, open(target, "wb") as dst:',
            '            shutil.copyfileobj(src, dst)',
            '        count += 1',
            '    print(count)'
          ].join('\n');

          const resPy = spawnSync('python3', ['-c', pyExtract, destFile, projectDir], { encoding: 'utf8' });
          try { fs.unlinkSync(destFile); } catch {}
          if (resPy.status !== 0) {
            return sendJson(res, 400, {
              ok: false,
              error: `Không thể giải nén file .zip: ${(resPy.stderr || resPy.stdout || '').trim()}`
            });
          }
          const extractedCount = parseInt((resPy.stdout || '0').trim(), 10) || 0;
          return sendJson(res, 200, {
            ok: true,
            project: safeProject,
            folderPath: projectDir,
            extractedCount
          });
        }

        return sendJson(res, 200, {
          ok: true,
          project: safeProject,
          folderPath: projectDir,
          file: rawRel,
          bytes: received
        });
      } catch (err) {
        try { fs.unlinkSync(destFile); } catch {}
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    return sendJson(res, 404, { error: 'Unknown cloud endpoint' });
  }

  // 3. ConnectRPC / Core API endpoints (cookie OR valid per-boot CSRF token)
  if (isCoreRpcPath(pathname)) {
    if (!isCookieAuthenticated(req) && !isCsrfTokenValid(req, parsedUrl)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    return proxyToCoreHttp(req, res);
  }

  // 4. Everything else requires authenticated session cookie
  if (!isCookieAuthenticated(req)) {
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      res.writeHead(302, { Location: '/cloud/login' });
      return res.end();
    }
    return sendJson(res, 401, { error: 'Unauthorized' });
  }

  // 5. Localhost Dev Preview Proxy: /proxy/<port>/...
  const proxyMatch = pathname.match(/^\/proxy\/(\d{4,5})(\/.*)?$/);
  if (proxyMatch) {
    const targetPort = parseInt(proxyMatch[1], 10);
    if (targetPort < 1024 || targetPort > 65535 || targetPort === CORE_PORT || targetPort === PORT) {
      return sendJson(res, 403, { error: 'Port not allowed for preview proxy' });
    }
    const targetPath = (proxyMatch[2] || '/') + parsedUrl.search;
    return proxyToLocalDevPort(req, res, targetPort, targetPath);
  }

  // 6. Cloud Shim Script
  if (pathname === '/cloud/ios-cloud-shim.js') {
    return serveStaticFile(res, path.join(CLOUD_PUBLIC_DIR, 'ios-cloud-shim.js'), {
      'Cache-Control': 'no-cache'
    }) || sendJson(res, 404, { error: 'Not found' });
  }

  // 7. Root App HTML (with iOS PWA + Cloud Boot Injection)
  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    try {
      const injected = buildInjectedIndexHtml();
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(injected),
        'Cache-Control': 'no-store'
      });
      return res.end(injected);
    } catch (err) {
      return sendJson(res, 500, { error: 'Failed to load web/index.html', detail: err.message });
    }
  }

  // 8. Static Web Assets (web/**)
  if (req.method === 'GET') {
    const rel = pathname.replace(/^\/+/, '');
    const resolved = safeResolve(WEB_DIR, rel);
    if (resolved && serveStaticFile(res, resolved)) {
      return;
    }
  }

  // 9. Fallback: proxy any other dynamic paths to core
  return proxyToCoreHttp(req, res);
});

// ---- WebSocket Upgrade Tunnel (Core TLS + Dev Preview TCP) ------------------
server.on('upgrade', (req, socket, head) => {
  const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  const authed = isCookieAuthenticated(req) || isCsrfTokenValid(req, parsedUrl);
  if (!authed) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const proxyMatch = pathname.match(/^\/proxy\/(\d{4,5})(\/.*)?$/);
  if (proxyMatch) {
    const targetPort = parseInt(proxyMatch[1], 10);
    if (targetPort < 1024 || targetPort > 65535 || targetPort === CORE_PORT || targetPort === PORT) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const targetPath = (proxyMatch[2] || '/') + parsedUrl.search;
    const upstream = net.connect({ host: '127.0.0.1', port: targetPort }, () => {
      let raw = `${req.method} ${targetPath} HTTP/${req.httpVersion}\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        const v = req.rawHeaders[i + 1];
        raw += `${k}: ${k.toLowerCase() === 'host' ? `127.0.0.1:${targetPort}` : v}\r\n`;
      }
      raw += '\r\n';
      upstream.write(raw);
      if (head && head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    return;
  }

  // Upgrade to local HTTPS core with ALPN forced to http/1.1 for WebSocket compatibility
  const upstream = tls.connect(
    {
      host: '127.0.0.1',
      port: CORE_PORT,
      rejectUnauthorized: false,
      ALPNProtocols: ['http/1.1']
    },
    () => {
      let hasCsrf = false;
      let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        const v = req.rawHeaders[i + 1];
        const lower = k.toLowerCase();
        if (lower === 'x-codeium-csrf-token') hasCsrf = true;
        raw += `${k}: ${lower === 'host' ? `127.0.0.1:${CORE_PORT}` : v}\r\n`;
      }
      if (!hasCsrf) {
        raw += `x-codeium-csrf-token: ${CSRF_TOKEN}\r\n`;
      }
      raw += '\r\n';
      upstream.write(raw);
      if (head && head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    }
  );
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

// ---- Startup & Graceful Shutdown --------------------------------------------
function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[gateway] Received ${sig}, shutting down...`);
  for (const res of sseClients) {
    try { res.end(); } catch {}
  }
  sseClients.clear();
  if (coreProcess && !coreProcess.killed) {
    try { coreProcess.kill('SIGTERM'); } catch {}
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(PORT, HOST, () => {
  console.log('====================================================================');
  console.log(` Antigravity Cloud Gateway (iOS PWA) — Core v${CORE_VERSION}`);
  console.log(` Listening on:   http://${HOST}:${PORT}`);
  console.log(` Data directory: ${DATA_DIR}`);
  console.log(` Workspace dir:  ${WORKSPACE_DIR}`);
  if (ALLOW_NO_AUTH) {
    console.log(' Auth mode:      DISABLED (AGY_ALLOW_NO_AUTH=1 — use Tailscale/VPN only!)');
  } else if (PASSWORD_GENERATED) {
    console.log(' Auth mode:      Password (auto-generated for this run)');
    console.log(` >>> GENERATED PASSWORD: ${GATEWAY_PASSWORD} <<<`);
    console.log(' Tip: set AGY_PASSWORD in .env to keep a fixed password.');
  } else {
    console.log(' Auth mode:      Password (AGY_PASSWORD configured)');
  }
  console.log('====================================================================');
  startCoreSupervisor();
});
