// 浏览器自动登录：起一个专用浏览器窗口（独立 profile + CDP），
// 你在里面 Google 登录一次 → 在页面同源上下文里 POST /api/me/keys → 直接拿回 coa_ key。
//
// 为什么必须走这一条：Coarena 的 Model API 只认 personal key，而 key 只能由
// 已登录的浏览器会话（__Secure-authjs.session-token）在它自己的域名下签发；
// Google 的 OAuth 回调地址固定落在 coarena.ai，插件进程拿不到 cookie 本身。
// 于是插件驱动浏览器，让「登录态」留在浏览器里、只在页面内换一次 key。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CDP, waitFor, sleep } from './cdp.mjs';

const ORIGIN = 'https://coarena.ai';
const LOGIN_URL = ORIGIN + '/api/auth/signin?callbackUrl=%2Faccount%2Fapi%2Fkeys';
const KEYS_URL = ORIGIN + '/account/api/keys';

const BROWSERS = [
  process.env.CHROME_PATH,
  process.env.EDGE_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Microsoft\\Edge\\Application\\msedge.exe'),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium'
].filter(Boolean);

function findBrowser() {
  for (const p of BROWSERS) {
    try { if (p && fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  return null;
}

function profileDir() {
  const base = path.join(os.homedir(), '.cache', 'magpie', 'coarena-profile');
  fs.mkdirSync(base, { recursive: true });
  return base;
}

async function jsonOf(port, pathname) {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, { signal: AbortSignal.timeout(2500) });
  return res.json();
}

async function waitDevtools(port, timeoutMs = 30000) {
  return waitFor(async () => {
    try {
      const v = await jsonOf(port, '/json/version');
      return v?.webSocketDebuggerUrl ? v : null;
    } catch { return null; }
  }, { timeoutMs, intervalMs: 500, label: '浏览器调试端口' });
}

async function pageTargets(port) {
  const list = await jsonOf(port, '/json/list');
  return (Array.isArray(list) ? list : []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
}

async function openCoarenaTab(port) {
  const targets = await pageTargets(port);
  let target = targets.find((t) => (t.url || '').startsWith(ORIGIN));
  if (!target) {
    const ver = await jsonOf(port, '/json/version');
    const browser = await CDP.connect(ver.webSocketDebuggerUrl);
    try {
      await browser.send('Target.createTarget', { url: LOGIN_URL });
    } finally {
      await browser.close();
    }
    target = await waitFor(async () => (await pageTargets(port)).find((t) => (t.url || '').startsWith(ORIGIN)), {
      timeoutMs: 15000, intervalMs: 400, label: '登录页标签'
    });
  }
  const cdp = await CDP.connect(target.webSocketDebuggerUrl);
  try {
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
  } catch { /* 非致命 */ }
  return cdp;
}

// 页面内：是否已登录 + 顺手读一下账号邮箱
const PROBE = `(async () => {
  try {
    const r = await fetch('/api/me', { credentials: 'include', headers: { accept: 'application/json' } });
    const t = await r.text();
    let b = null; try { b = JSON.parse(t); } catch {}
    const user = b?.user || null;
    return { signedIn: !!user, email: user?.email || null };
  } catch (e) { return { signedIn: false, error: String(e) }; }
})()`;

// 页面内：签发 key（先清掉同名旧 relay key，避免堆到 10 个上限）
const MINT = (keyName, expiresInDays) => `(async () => {
  const j = async (r) => { const t = await r.text(); let b = null; try { b = JSON.parse(t); } catch { b = { raw: String(t).slice(0, 300) }; } return b; };
  const me = await fetch('/api/me', { credentials: 'include', headers: { accept: 'application/json' } }).then(j).catch(() => null);
  const email = me?.user?.email || null;
  const listRes = await fetch('/api/me/keys', { credentials: 'include', headers: { accept: 'application/json' } });
  const list = await j(listRes);
  if (!listRes.ok) return { ok: false, stage: 'list', status: listRes.status, body: list, email };
  const revoked = [];
  for (const k of (list.keys || [])) {
    if (k && k.name === ${JSON.stringify(keyName)} && k.status === 'active') {
      const dr = await fetch('/api/me/keys/' + encodeURIComponent(k.id), { method: 'DELETE', credentials: 'include', headers: { accept: 'application/json' } }).catch(() => null);
      if (dr && dr.ok) revoked.push(k.id);
    }
  }
  const terms = list?.modelApi?.terms?.version || null;
  const payload = { name: ${JSON.stringify(keyName)}, scopes: ['inference:read', 'inference:write'], expiresInDays: ${Number(expiresInDays) || 90} };
  if (terms) payload.acceptModelApiTerms = terms;
  const r = await fetch('/api/me/keys', {
    method: 'POST', credentials: 'include',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(payload)
  });
  const body = await j(r);
  return { ok: r.ok, status: r.status, body, email, revoked, meta: { baseUrls: list?.modelApi?.baseUrls || null } };
})()`;

/**
 * 启动（或复用）专用浏览器，等登录，然后自动签发 key。
 * @param {object} opts
 * @param {(msg:string)=>void} [opts.onProgress]
 * @param {number} [opts.timeoutMs]   等登录的上限（默认 10 分钟）
 * @param {string} [opts.keyName]     签发的 key 名字（同名旧 key 会被吊销）
 */
export async function browserSignIn(opts = {}) {
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 10 * 60 * 1000;
  const keyName = typeof opts.keyName === 'string' && opts.keyName ? opts.keyName : 'coarena-magpie';

  const exe = findBrowser();
  if (!exe) throw new Error('没找到 Chrome / Edge：设置 CHROME_PATH 指向浏览器可执行文件');

  const port = 9400 + Math.floor(Math.random() * 400);
  const dir = profileDir();
  onProgress('正在启动专用浏览器：' + exe);
  const child = spawn(exe, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${dir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,ChromeWhatsNewUI',
    '--window-size=1120,860',
    LOGIN_URL
  ], { stdio: 'ignore', detached: false });
  child.on('error', () => {});

  let cdp = null;
  try {
    await waitDevtools(port, 30000);
    cdp = await openCoarenaTab(port);
    onProgress('浏览器已打开登录页：在那个窗口里用 Google 登录 Coarena');

    const me = await waitFor(async () => {
      const probe = await cdp.evaluate(PROBE);
      return probe?.signedIn ? probe : null;
    }, { timeoutMs, intervalMs: 2000, label: '浏览器登录' });

    onProgress('已登录' + (me.email ? '（' + me.email + '）' : '') + '，正在签发 key…');
    const minted = await cdp.evaluate(MINT(keyName, opts.expiresInDays || 90));
    if (!minted?.ok || !minted?.body?.token) {
      const code = minted?.body?.error || minted?.body?.message || ('HTTP ' + (minted?.status ?? '?'));
      throw new Error('签发失败：' + code);
    }
    onProgress('拿到 key：' + (minted.body?.key?.prefix || minted.body.token.slice(0, 8)));
    return {
      key: minted.body.token,
      keyId: minted.body?.key?.id || null,
      prefix: minted.body?.key?.prefix || minted.body.token.slice(0, 8),
      scopes: minted.body?.key?.scopes || ['inference:read', 'inference:write'],
      expiresAt: minted.body?.key?.expiresAt || null,
      email: minted.email || me.email || null,
      revoked: minted.revoked || []
    };
  } finally {
    try { await cdp?.close(); } catch { /* ignore */ }
    // 浏览器留着（profile 里已记住登录态，下次点一下就能再签一个）
  }
}

export { LOGIN_URL, KEYS_URL, sleep };
