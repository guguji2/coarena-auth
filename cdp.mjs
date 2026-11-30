// 极简 Chrome DevTools Protocol 客户端（原生 WebSocket，零依赖）
// 用于：启动/连接一个浏览器 → 打开登录页 → 在页面上下文里调用 Coarena 接口拿 API Key

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class CDP {
  #ws;
  #id = 0;
  #pending = new Map();
  #listeners = new Map();
  closed = false;

  static async connect(wsUrl, { timeoutMs = 10000 } = {}) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error('CDP WebSocket 连接失败: ' + (e?.message || e?.type || 'error'))); }, { once: true });
    });
    const cdp = new CDP();
    cdp.#ws = ws;
    ws.addEventListener('message', (ev) => cdp.#onMessage(ev));
    ws.addEventListener('close', () => { cdp.closed = true; cdp.#flushAll(new Error('CDP 连接已关闭')); });
    return cdp;
  }

  #flushAll(err) {
    for (const [, p] of this.#pending) p.reject(err);
    this.#pending.clear();
  }

  #onMessage(ev) {
    let msg;
    try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
    if (msg.id != null && this.#pending.has(msg.id)) {
      const p = this.#pending.get(msg.id);
      this.#pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method) {
      const cbs = this.#listeners.get(msg.method);
      if (cbs) for (const cb of cbs) { try { cb(msg.params); } catch { /* ignore */ } }
    }
  }

  on(method, cb) {
    if (!this.#listeners.has(method)) this.#listeners.set(method, new Set());
    this.#listeners.get(method).add(cb);
    return () => this.#listeners.get(method)?.delete(cb);
  }

  send(method, params = {}, { timeoutMs = 60000 } = {}) {
    if (this.closed) return Promise.reject(new Error('CDP 连接已关闭'));
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`CDP ${method} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      this.#pending.set(id, {
        method,
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); }
      });
      try {
        this.#ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(err);
      }
    });
  }

  // 在页面上下文里执行一个 async 函数体，返回 JSON 可序列化结果
  async evaluate(expression, { awaitPromise = true, timeoutMs = 90000, returnByValue = true } = {}) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue,
      userGesture: true,
      allowUnsafeEvalBlockedByCSP: true
    }, { timeoutMs });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      const text = d.exception?.description || d.text || '页面执行异常';
      throw new Error(text);
    }
    return res.result?.value;
  }

  async close() {
    try { this.#ws?.close(); } catch { /* ignore */ }
    this.closed = true;
  }
}

export async function waitFor(fn, { timeoutMs = 60000, intervalMs = 1500, label = '条件' } = {}) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) { lastErr = err; }
    await sleep(intervalMs);
  }
  throw new Error(`等待${label}超时（${Math.round(timeoutMs / 1000)}s）${lastErr ? '：' + lastErr.message : ''}`);
}

export { sleep };