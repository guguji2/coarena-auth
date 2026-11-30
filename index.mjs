// Coarena（coarena.ai Arena）在 magpie / OpenCode 里的接入插件。
//
// 认证两条路：
//   1. 「浏览器登录（自动拿 key）」—— 插件驱动一个专用浏览器窗口，你 Google 登录一次，
//      它就在 coarena.ai 页面内同源调用 /api/me/keys 把 coa_ key 签出来，全程不用复制粘贴；
//   2. 「粘贴 coa_…」—— 兜底，自己建 key 粘进来。
//
// 为什么要驱动浏览器：Model API 只认 personal key（OpenAPI 里 /api/v1/* 的 security
// 只有 Bearer coa_… 与 x-api-key，没有 cookie），而 key 只能由已登录的浏览器会话在其
// 自己的域名下签发；Google 的 OAuth 回调地址固定在 coarena.ai，插件进程拿不到 cookie。
//
// 请求形状：OpenAI Chat Completions，baseURL 为 https://coarena.ai/api/v1。

const PROVIDER = 'coarena'
const NPM = '@ai-sdk/openai-compatible'
const API_BASE = 'https://coarena.ai/api/v1'
const REFRESH_LEAD_MS = 0
const MAX_CONCURRENCY = 4

// 延迟加载：只有点「浏览器登录」时才用 CDP 那一套，provider 注册不依赖它
const loadBrowserSignIn = async () => (await import('./browser-signin.mjs')).browserSignIn


const modelEntry = (m) => ({
  name: m.name ?? m.id,
  limit: { context: m.context ?? 0, output: m.output ?? 0 },
  tool_call: true,
  attachment: m.vision === true,
  modalities: { input: m.vision ? ['text', 'image'] : ['text'], output: ['text'] },
  ...(m.reasoning ? { reasoning: true } : {}),
  // magpie 的 variants 是「档位 → 该档发出去的 effort」的对象（不是数组）
  ...(Array.isArray(m.efforts) && m.efforts.length
    ? { variants: Object.fromEntries(m.efforts.map((e) => [String(e), { reasoningEffort: String(e) }])) }
    : {})
})

const credentialOf = (auth) => {
  if (!auth) return null
  const raw = auth.access ?? auth.key ?? null
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') return parsed
  } catch {
    // access 直接是裸 key 的情况
  }
  return raw.startsWith('coa_') ? { key: raw } : null
}

const KEY_RE = /^coa_[0-9a-f]{16,64}$/i

async function verifyKey(key, fetcher) {
  const headers = { accept: 'application/json', authorization: 'Bearer ' + key, 'x-api-key': key }
  const res = await fetcher(API_BASE + '/key', { headers, signal: AbortSignal.timeout(20000) })
  const text = await res.text().catch(() => '')
  let body = null
  try { body = JSON.parse(text) } catch { body = null }
  if (!res.ok) {
    const code = body?.error?.code || body?.error?.message || body?.code || ('HTTP ' + res.status)
    return { ok: false, error: 'Coarena 拒绝了这个 key：' + code }
  }
  const data = body?.data || {}
  return {
    ok: true,
    label: data.label || data.prefix || key.slice(0, 8),
    limits: data.limits || null,
    usage: data.usage_today || null
  }
}

export const CoarenaAuthPlugin = async ({ client } = {}, options = {}) => {
  const fetcher = typeof options?.fetch === 'function' ? options.fetch : fetch

  return {
    // 未登录时也要有的 provider 与模型
    config: async (config) => {
      config.provider ??= {}
      const p = (config.provider[PROVIDER] ??= {})
      p.name ??= 'Coarena'
      p.npm ??= NPM
      p.api ??= API_BASE
      // 不写死模型：清单由下面的 provider.models() 从上游 /api/v1/models 取
      if (!p.models) p.models = {}
    },

    // 登录后用上游真实清单覆盖
    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const cred = credentialOf(auth)
        if (!cred?.key) return provider.models
        try {
          const res = await fetcher(API_BASE + '/models', {
            headers: { accept: 'application/json' },
            signal: AbortSignal.timeout(20000)
          })
          if (!res.ok) return provider.models
          const body = await res.json()
          const list = Array.isArray(body?.data) ? body.data : []
          if (!list.length) return provider.models
          return Object.fromEntries(
            list.map((m) => [
              m.id,
              modelEntry({
                id: m.id,
                name: m.display_name || m.id,
                context: m.context_length || m.max_input_tokens || 0,
                output: m.max_completion_tokens || m.max_tokens || 0,
                vision: !!m.capabilities?.vision,
                reasoning: !!m.capabilities?.reasoning_text,
                efforts: Array.isArray(m.capabilities?.efforts) ? m.capabilities.efforts : null
              })
            ])
          )
        } catch {
          return provider.models
        }
      }
    },

    auth: {
      provider: PROVIDER,
      refreshLead: REFRESH_LEAD_MS,
      rotating: false,
      maxConcurrency: MAX_CONCURRENCY,

      // magpie 的用量探针 —— 文案和 coarena 网页端保持一致：
      //   网页端（/account/api）：9% left today / Resets at 8:00 AM
      // magpie 的窗口形状（照 creditWindow）：used 是进度百分比、display 是卡面文案、
      // resetsAt 是 ISO 字符串（host 自己渲染成 Resets at …）、limit 是总量。
      async usage(getAuth) {
        const cred = credentialOf(await getAuth())
        if (!cred?.key) return { error: 'not signed in', windows: [] }
        try {
          const res = await fetcher(API_BASE + '/key', {
            headers: { accept: 'application/json', authorization: 'Bearer ' + cred.key, 'x-api-key': cred.key },
            signal: AbortSignal.timeout(20000)
          })
          if (!res.ok) return { error: 'Coarena 回答 ' + res.status, windows: [] }
          const body = await res.json()
          const data = body?.data || {}
          const today = data.usage_today || {}
          const limits = data.limits || {}
          const used = Number(today.used_usd ?? today.cost_usd ?? 0)
          const cap = Number(limits.usd_per_day ?? 0)
          const left = cap > 0 ? Math.max(0, cap - used) : 0
          // 网页端显示的是「还剩百分之几」，四舍五入到整数；进度条仍按已用画
          const leftPct = cap > 0 ? Math.round((left / cap) * 100) : 100
          const usedPct = cap > 0 ? Math.min(100, Math.round((used / cap) * 1000) / 10) : 0
          const leftText = leftPct >= 99 ? '99% left today' : leftPct + '% left today'
          return {
            windows: [
              {
                name: 'today',
                used: usedPct,
                display: cap > 0 ? leftText : 'free today',
                amount: Math.round(used * 1e6) / 1e6,
                limit: cap,
                unit: 'usd',
                ...(today.resets_at ? { resetsAt: new Date(today.resets_at).toISOString() } : {}),
                span: 86400
              }
            ]
          }
        } catch (e) {
          return { error: e?.message ?? String(e), windows: [] }
        }
      },

      methods: [
        {
          type: 'oauth',
          label: '浏览器登录（自动拿 key）',
          async authorize() {
            // 浏览器在后台启动；callback() 等它跑完。空 url：不让宿主再开一个窗口。
            let settle;
            const done = new Promise((resolve, reject) => { settle = { resolve, reject }; });
            const progress = [];
            loadBrowserSignIn()
              .then((browserSignIn) =>
                browserSignIn({
                  keyName: process.env.COARENA_KEY_NAME || 'coarena-magpie',
                  expiresInDays: Number(process.env.COARENA_KEY_DAYS) || 90,
                  timeoutMs: 10 * 60 * 1000,
                  onProgress: (m) => progress.push(m)
                })
              )
              .then((r) => settle.resolve(r))
              .catch((e) => settle.reject(e));

            return {
              url: '',
              instructions:
                '已打开一个专用浏览器窗口：用 Google 登录 Coarena（窗口里就是登录页）。登录完这里会自动签发 key，不用复制粘贴。窗口可以关掉，登录态会记住，下次点一下就能再签一个。',
              method: 'auto',
              async callback() {
                try {
                  const r = await done;
                  return {
                    type: 'success',
                    // 没有 refresh token：key 自己会过期，到期再点一次登录即可
                    refresh: '',
                    access: JSON.stringify({ key: r.key, prefix: r.prefix, label: r.email || r.prefix, keyId: r.keyId }),
                    expires: r.expiresAt ? Date.parse(r.expiresAt) : 0,
                    accountId: 'coarena:' + (r.email || r.key.slice(0, 12)),
                    uid: r.key.slice(0, 12)
                  };
                } catch (e) {
                  const hint = progress.length ? '（进度：' + progress.slice(-2).join(' → ') + '）' : '';
                  return { type: 'failed', error: (e?.message ?? String(e)) + hint }
                }
              }
            };
          }
        },
        {
          type: 'oauth',
          label: 'Coarena API Key（粘贴 coa_…）',
          async authorize() {
            return {
              url: 'https://coarena.ai/account/api/keys',
              instructions:
                '在这个页面用 Google 登录 Coarena，然后 Create API key（勾上 inference:read / inference:write），把 coa_ 开头的那串粘回来。key 只出现一次，记得先复制。',
              method: 'code',
              async callback(code) {
                const key = String(code ?? '').trim()
                if (!KEY_RE.test(key)) return { type: 'failed', error: '格式不对：应以 coa_ 开头，后面是 32 位十六进制' }
                const verdict = await verifyKey(key, fetcher).catch((e) => ({ ok: false, error: String(e?.message ?? e) }))
                if (!verdict.ok) return { type: 'failed', error: verdict.error }
                return {
                  type: 'success',
                  // 没有 refresh token：key 自己会过期（默认 90 天），到期在 Coarena 后台续
                  refresh: '',
                  access: JSON.stringify({ key, prefix: key.slice(0, 8), label: verdict.label }),
                  expires: 0,
                  accountId: 'coarena:' + key.slice(0, 12),
                  uid: key.slice(0, 12)
                }
              }
            }
          }
        }
      ],

      // 每个请求在这里注入 key：两个头都带上，Anthropic 风格的客户端也认
      async loader(getAuth) {
        const cred = credentialOf(await getAuth())
        if (!cred?.key) return {}
        return {
          baseURL: API_BASE,
          async fetch(input, init = {}) {
            const key = credentialOf(await getAuth().catch(() => null))?.key || cred.key
            const headers = new Headers(init?.headers ?? (typeof input === 'object' && input?.headers) ?? undefined)
            headers.set('authorization', 'Bearer ' + key)
            headers.set('x-api-key', key)
            const request = typeof input === 'string' || input instanceof URL ? input : new Request(input, { headers })
            return fetcher(request, { ...init, headers })
          }
        }
      }
    }
  }
}
