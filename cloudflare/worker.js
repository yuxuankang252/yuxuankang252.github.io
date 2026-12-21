/**
 * Cloudflare Worker · 留言板同源代理 + GitHub 登录
 *
 * 挂在 https://api.yuxuankang.cv：
 *   1. /.cloud/database/rest/**  GET 只读代理（云服务只放行预留域名 Origin）
 *   2. /auth/github/start       跳到 GitHub OAuth 授权页
 *   3. /auth/github/callback    用 code 换 token、取 GitHub 用户、签发登录会话
 *   4. POST /guestbook/post     校验会话 → 用服务端密钥签名 → 写入留言表
 *   5. POST /guestbook/reply    仅管理员会话可用 → 签名 → 新增一条回复（一条留言可多条回复）
 *   6. POST /guestbook/reply/delete  仅管理员会话可用 → 签名 → 按回复 id 删除某一条回复
 *   7. POST /guestbook/delete   管理员可删任意留言，普通用户只能删自己的
 *   8. POST /guestbook/like     登录用户点赞 / 取消点赞（同账号切换）
 *   9. POST /share/create       仅站长会话可用 → 签名 → 新建图文分享（1~4 张图片 + 说明）
 *  10. POST /share/delete       仅站长会话可用 → 签名 → 删除一条分享（图片级联删除）
 *  11. GET  /share/image/:id    按图片 id 返回原图二进制（公开只读，带一年缓存）
 *  12. GET  /share/thumb/:id    按图片 id 返回小缩略图（列表用，公开只读，带一年缓存）
 *  13. POST /stats/hit          记录一次页面浏览（IP 按天 HMAC 成匿名指纹，站长本人浏览不计入）
 *  14. GET  /stats/summary      站长数据看板：近 N 天浏览/访客序列、热门页面、累计值（仅站长会话）
 *  15. GET  /stats/page         公开读取单个页面的累计阅读数（文章页「阅读 N」用）
 *
 * 安全边界：
 *   - 浏览器拿不到 GUESTBOOK_SIGN_SECRET，数据库触发器只认 Worker 生成的 HMAC 签名，
 *     所以绕过 Worker 直接打数据库也写不进去（见 guestbook_guard 触发器）。
 *   - 登录会话是 HMAC 签名的短期 token，存在浏览器 localStorage，发留言时放 Authorization 头。
 *
 * 部署所需 Secrets（wrangler secret put / 控制台设置）：
 *   GITHUB_CLIENT_ID、GITHUB_CLIENT_SECRET、SESSION_SECRET、GUESTBOOK_SIGN_SECRET
 * 其中 GUESTBOOK_SIGN_SECRET 必须与数据库 guestbook_guard() 里的 gb_secret 一致。
 */

const UPSTREAM = 'https://coco-site.app.workbuddy.host'
const APP_ORIGIN = 'https://coco-site.app.workbuddy.host'
const PUBLISHABLE_KEY = 'wbpk_Xz39AVGe7nWDUenONR8hgP_yqRt62WTvFSrNypbbcHQ4MHuDK6tgyS8'
const PROXY_PREFIX = '/.cloud/database/rest'
const DEFAULT_RETURN = 'https://yuxuankang.cv/#/guestbook'

const SESSION_TTL = 7 * 24 * 3600 // 登录状态 7 天
const STATE_TTL = 600 // OAuth state 10 分钟
const AUTH_CLOCK_SKEW = 300 // 留言签名时间戳允许 ±5 分钟

/* 站长 GitHub 账号（不可变的数字 id，永远拥有管理员权限，也是管理员表读不到时的兜底） */
const OWNER_GITHUB_ID = 304209901
/* 管理员名单存在数据库 guestbook_admins 表里，这里做 60 秒内存缓存，避免每次请求都查库 */
const ADMIN_CACHE_TTL = 60_000
let adminCache = { ids: null, at: 0 }

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const ALLOWED_ORIGINS = new Set([
  'https://yuxuankang.cv',
  'https://www.yuxuankang.cv',
])

function isAllowedOrigin(origin) {
  if (ALLOWED_ORIGINS.has(origin)) return true
  // 本地开发 / preview：http://localhost:任意端口
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
}

const FORWARD_REQUEST_HEADERS = [
  'authorization',
  'content-type',
  'accept',
  'prefer',
  'range',
  'if-match',
  'if-none-match',
  'x-request-id',
  'x-device-id',
  'x-wb-webapp-language',
  'x-wb-webapp-access-key',
]

const FORWARD_RESPONSE_HEADERS = [
  'content-type',
  'content-range',
  'content-location',
  'preference-applied',
  'retry-after',
]

function json(data, status, origin) {
  const headers = new Headers({ 'content-type': 'application/json; charset=utf-8' })
  if (origin) {
    headers.set('Access-Control-Allow-Origin', origin)
    headers.set('Vary', 'Origin')
  }
  return new Response(JSON.stringify(data), { status, headers })
}

function htmlPage(title, message, status = 503) {
  const body = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:15vh auto;padding:0 20px;line-height:1.8;color:#334155"><h2 style="color:#0f172a">${title}</h2><p>${message}</p></body></html>`
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

function nowSec() {
  return Math.floor(Date.now() / 1000)
}

function toB64url(bytes) {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i])
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function fromB64url(text) {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '=')
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

async function hmacBytes(secret, data) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(data))
  return new Uint8Array(sig)
}

async function hmacHex(secret, data) {
  const bytes = await hmacBytes(secret, data)
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0')
  return out
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text))
  const bytes = new Uint8Array(digest)
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0')
  return out
}

function base64ToBytes(b64) {
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/* 按文件头识别图片类型，避免把任意内容当图片返回给浏览器 */
function sniffImageMime(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return 'image/png'
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return 'image/webp'
  return ''
}

async function readSession(request, env) {
  const auth = request.headers.get('Authorization') || ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  const session = await verifyToken(env.SESSION_SECRET, token)
  if (!session || session.typ === 'oauth_state' || !session.login || !session.sub) return null
  return session
}

function shareRpcStatus(code) {
  if (code === 'share_auth_required') return 401
  if (code === 'share_forbidden') return 403
  if (code === 'share_not_found') return 404
  if (code === 'share_bad_content') return 400
  return 502
}

/* 统计路径白名单：只认站内这几类 hash 视图，挡掉任意字符串与路径穿越 */
const STATS_PATH_RE = /^(?:\/(?:blog|guestbook|share)?|\/post\/[a-z0-9][a-z0-9-]{0,79}|\/tag\/[^/#?]{1,40})$/

function isStatsPath(value) {
  return typeof value === 'string' && value.length <= 120 && STATS_PATH_RE.test(value)
}

/* 东八区日期 YYYY-MM-DD（和数据库 (now() AT TIME ZONE 'Asia/Shanghai')::date 对齐） */
function shanghaiDay() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

async function hmacB64url(secret, data) {
  return toB64url(await hmacBytes(secret, data))
}

async function signToken(secret, payload) {
  const body = toB64url(encoder.encode(JSON.stringify(payload)))
  const sig = await hmacB64url(secret, body)
  return `${body}.${sig}`
}

async function verifyToken(secret, token) {
  if (!secret || typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 2) return null
  const [body, sig] = parts
  if (!body || !sig) return null
  const expected = await hmacB64url(secret, body)
  if (!safeEqual(sig, expected)) return null
  try {
    const payload = JSON.parse(decoder.decode(fromB64url(body)))
    if (!payload || typeof payload.exp !== 'number' || payload.exp < nowSec()) return null
    return payload
  } catch {
    return null
  }
}

function readCookie(request, name) {
  const header = request.headers.get('Cookie') || ''
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim()
  }
  return ''
}

function clearStateCookie() {
  return 'gb_oauth_state=; Max-Age=0; Path=/auth/github; HttpOnly; Secure; SameSite=Lax'
}

function sanitizeReturn(raw) {
  if (!raw) return ''
  try {
    const u = new URL(raw)
    if (!isAllowedOrigin(u.origin)) return ''
    if (u.protocol === 'http:' && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(u.origin)) return ''
    return u.toString()
  } catch {
    return ''
  }
}

function withParam(urlText, key, value) {
  const u = new URL(urlText)
  u.searchParams.set(key, value)
  return u.toString()
}

function publicRow(row) {
  if (!row || typeof row !== 'object') return null
  return {
    id: row.id,
    nickname: row.nickname,
    content: row.content,
    reply: row.reply ?? null,
    replied_at: row.replied_at ?? null,
    created_at: row.created_at,
    github_login: row.github_login || null,
    github_id: row.github_id ?? null,
    liked_by: Array.isArray(row.liked_by) ? row.liked_by : [],
  }
}

/* 管理员名单：数据库 guestbook_admins 表 + 站长 id 兜底 */
async function loadAdminIds() {
  const now = Date.now()
  if (adminCache.ids && now - adminCache.at < ADMIN_CACHE_TTL) return adminCache.ids

  const fallback = new Set([OWNER_GITHUB_ID])
  try {
    const res = await fetch(`${UPSTREAM}/.cloud/database/rest/guestbook_admins?select=github_id`, {
      headers: {
        'x-wb-webapp-access-key': PUBLISHABLE_KEY,
        Accept: 'application/json',
        Origin: APP_ORIGIN,
      },
    })
    if (!res.ok) return adminCache.ids || fallback
    const rows = await res.json()
    const ids = new Set(fallback)
    if (Array.isArray(rows)) {
      for (const row of rows) {
        const id = Number(row && row.github_id)
        if (Number.isSafeInteger(id) && id > 0) ids.add(id)
      }
    }
    adminCache = { ids, at: now }
    return ids
  } catch {
    return adminCache.ids || fallback
  }
}

async function isAdmin(githubId) {
  const id = Number(githubId)
  if (!Number.isSafeInteger(id) || id <= 0) return false
  if (id === OWNER_GITHUB_ID) return true
  const ids = await loadAdminIds()
  return ids.has(id)
}

/* 调 PostgREST 的 RPC（数据库里校验 HMAC 的 SECURITY DEFINER 函数） */
async function callRpc(fn, args) {
  let res
  try {
    res = await fetch(`${UPSTREAM}/.cloud/database/rest/rpc/${fn}`, {
      method: 'POST',
      headers: {
        'x-wb-webapp-access-key': PUBLISHABLE_KEY,
        'content-type': 'application/json',
        Accept: 'application/json',
        Origin: APP_ORIGIN,
      },
      body: JSON.stringify(args),
    })
  } catch {
    return { ok: false, status: 502, data: null, raw: '', unreachable: true }
  }
  const text = await res.text()
  let data = null
  try {
    data = JSON.parse(text)
  } catch {
    /* 上游偶尔回空 body */
  }
  return { ok: res.ok, status: res.status, data, raw: text, unreachable: false }
}

function rpcErrorCode(raw, candidates) {
  for (const candidate of candidates) {
    if (raw.includes(candidate)) return candidate
  }
  return 'guestbook_failed'
}

export default {
  async fetch(request, env = {}, ctx = null) {
    const url = new URL(request.url)
    const origin = request.headers.get('Origin') || ''
    const originAllowed = !origin || isAllowedOrigin(origin)

    // 预检：Worker 自己回，不转发
    if (request.method === 'OPTIONS') {
      if (!originAllowed) return new Response('origin not allowed', { status: 403 })
      const headers = new Headers()
      if (origin) {
        headers.set('Access-Control-Allow-Origin', origin)
        headers.set('Vary', 'Origin')
      }
      headers.set('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS')
      headers.set(
        'Access-Control-Allow-Headers',
        request.headers.get('Access-Control-Request-Headers') ||
          'x-wb-webapp-access-key, content-type, accept, prefer, range, authorization',
      )
      headers.set('Access-Control-Max-Age', '86400')
      return new Response(null, { status: 204, headers })
    }

    if (request.method === 'GET' && url.pathname === '/') {
      return json(
        {
          ok: true,
          service: 'coco-cloud-proxy',
          auth_configured: Boolean(
            env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET && env.SESSION_SECRET && env.GUESTBOOK_SIGN_SECRET,
          ),
        },
        200,
        origin,
      )
    }

    /* ---------- GitHub OAuth：发起登录 ---------- */
    if (url.pathname === '/auth/github/start' && request.method === 'GET') {
      if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET || !env.SESSION_SECRET) {
        return htmlPage('尚未配置 GitHub 登录', '站长还没有配置 GitHub OAuth，请稍后再试。')
      }
      const ret = sanitizeReturn(url.searchParams.get('return') || '') || DEFAULT_RETURN
      const nonce = toB64url(crypto.getRandomValues(new Uint8Array(16)))
      const state = await signToken(env.SESSION_SECRET, {
        typ: 'oauth_state',
        n: nonce,
        ret,
        exp: nowSec() + STATE_TTL,
      })

      const gh = new URL('https://github.com/login/oauth/authorize')
      gh.searchParams.set('client_id', env.GITHUB_CLIENT_ID)
      gh.searchParams.set('redirect_uri', `${url.origin}/auth/github/callback`)
      gh.searchParams.set('scope', 'read:user')
      gh.searchParams.set('state', state)
      gh.searchParams.set('allow_signup', 'true')

      return new Response(null, {
        status: 302,
        headers: {
          Location: gh.toString(),
          'Set-Cookie': `gb_oauth_state=${nonce}; Max-Age=${STATE_TTL}; Path=/auth/github; HttpOnly; Secure; SameSite=Lax`,
          'Cache-Control': 'no-store',
        },
      })
    }

    /* ---------- GitHub OAuth：回调 ---------- */
    if (url.pathname === '/auth/github/callback' && request.method === 'GET') {
      let ret = DEFAULT_RETURN
      const fail = (code) =>
        new Response(null, {
          status: 302,
          headers: {
            Location: withParam(ret, 'gh_error', code),
            'Set-Cookie': clearStateCookie(),
            'Cache-Control': 'no-store',
          },
        })

      try {
        if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET || !env.SESSION_SECRET) {
          return fail('not_configured')
        }
        const state = await verifyToken(env.SESSION_SECRET, url.searchParams.get('state'))
        if (!state || state.typ !== 'oauth_state' || typeof state.n !== 'string') return fail('state')
        ret = sanitizeReturn(state.ret || '') || DEFAULT_RETURN

        const cookieNonce = readCookie(request, 'gb_oauth_state')
        if (!cookieNonce || !safeEqual(cookieNonce, state.n)) return fail('state')

        const ghError = url.searchParams.get('error')
        if (ghError) return fail(ghError === 'access_denied' ? 'cancelled' : 'failed')

        const code = url.searchParams.get('code')
        if (!code) return fail('failed')

        const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'coco-site-guestbook',
          },
          body: new URLSearchParams({
            client_id: env.GITHUB_CLIENT_ID,
            client_secret: env.GITHUB_CLIENT_SECRET,
            code,
            redirect_uri: `${url.origin}/auth/github/callback`,
          }).toString(),
        })
        const tokenData = await tokenRes.json().catch(() => null)
        if (!tokenRes.ok || !tokenData || !tokenData.access_token) return fail('exchange')

        const userRes = await fetch('https://api.github.com/user', {
          headers: {
            Authorization: `Bearer ${tokenData.access_token}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'coco-site-guestbook',
          },
        })
        const user = await userRes.json().catch(() => null)
        if (!userRes.ok || !user || !user.login || !user.id) return fail('profile')

        const session = await signToken(env.SESSION_SECRET, {
          sub: user.id,
          login: String(user.login),
          avatar: typeof user.avatar_url === 'string' ? user.avatar_url : '',
          owner: await isAdmin(user.id),
          iat: nowSec(),
          exp: nowSec() + SESSION_TTL,
        })

        return new Response(null, {
          status: 302,
          headers: {
            Location: withParam(ret, 'gh_session', session),
            'Set-Cookie': clearStateCookie(),
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
          },
        })
      } catch (err) {
        return fail('failed')
      }
    }

    /* ---------- 发布留言：必须带有效 GitHub 会话 ---------- */
    if (url.pathname === '/guestbook/post') {
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, origin)
      if (!origin || !isAllowedOrigin(origin)) return json({ error: 'origin_not_allowed' }, 403)
      if (!env.SESSION_SECRET || !env.GUESTBOOK_SIGN_SECRET) {
        return json({ error: 'guestbook_unavailable' }, 503, origin)
      }

      const auth = request.headers.get('Authorization') || ''
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
      const session = await verifyToken(env.SESSION_SECRET, token)
      if (!session || session.typ === 'oauth_state' || !session.login || !session.sub) {
        return json({ error: 'guestbook_auth_required' }, 401, origin)
      }

      let body
      try {
        body = await request.json()
      } catch {
        return json({ error: 'guestbook_bad_content' }, 400, origin)
      }
      if (!body || typeof body.content !== 'string') {
        return json({ error: 'guestbook_bad_content' }, 400, origin)
      }
      const content = body.content.trim()
      if (!content || content.length > 500) {
        return json({ error: 'guestbook_bad_content' }, 400, origin)
      }

      const login = String(session.login)
      const githubId = Number(session.sub)
      if (!/^[A-Za-z0-9-]{1,39}$/.test(login) || !Number.isSafeInteger(githubId) || githubId <= 0) {
        return json({ error: 'guestbook_auth_required' }, 401, origin)
      }

      const ts = nowSec()
      const payload = [login, String(githubId), login, String(ts), content].join('\n')
      const sig = await hmacHex(env.GUESTBOOK_SIGN_SECRET, payload)

      let upstream
      try {
        upstream = await fetch(`${UPSTREAM}/.cloud/database/rest/guestbook_messages`, {
          method: 'POST',
          headers: {
            'x-wb-webapp-access-key': PUBLISHABLE_KEY,
            'content-type': 'application/json',
            Accept: 'application/json',
            Prefer: 'return=representation',
            Origin: APP_ORIGIN,
          },
          body: JSON.stringify({
            nickname: login,
            content,
            github_login: login,
            github_id: githubId,
            auth_ts: ts,
            auth_sig: sig,
          }),
        })
      } catch (err) {
        return json({ error: 'guestbook_unreachable' }, 502, origin)
      }

      const text = await upstream.text()
      let data = null
      try {
        data = JSON.parse(text)
      } catch {
        /* 上游偶尔回空 body */
      }

      if (!upstream.ok) {
        const raw = `${data && data.message ? data.message : ''} ${data && data.details ? data.details : ''} ${text}`
        let code = 'guestbook_failed'
        for (const candidate of [
          'guestbook_auth_required',
          'guestbook_duplicate',
          'guestbook_rate_limited',
          'guestbook_busy',
        ]) {
          if (raw.includes(candidate)) {
            code = candidate
            break
          }
        }
        if (code === 'guestbook_failed' && ((data && data.code === '23514') || raw.includes('23514'))) {
          code = 'guestbook_bad_length'
        }
        const status = upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502
        return json({ error: code }, status, origin)
      }

      const row = Array.isArray(data) ? data[0] : data
      return json({ message: publicRow(row) }, 201, origin)
    }

    /* ---------- 管理员回复留言：必须是管理员 GitHub 账号的会话 ---------- */
    if (url.pathname === '/guestbook/reply') {
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, origin)
      if (!origin || !isAllowedOrigin(origin)) return json({ error: 'origin_not_allowed' }, 403)
      if (!env.SESSION_SECRET || !env.GUESTBOOK_SIGN_SECRET) {
        return json({ error: 'guestbook_unavailable' }, 503, origin)
      }

      const auth = request.headers.get('Authorization') || ''
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
      const session = await verifyToken(env.SESSION_SECRET, token)
      if (!session || session.typ === 'oauth_state' || !session.login || !session.sub) {
        return json({ error: 'guestbook_auth_required' }, 401, origin)
      }
      if (!(await isAdmin(session.sub))) {
        return json({ error: 'guestbook_forbidden' }, 403, origin)
      }

      let body
      try {
        body = await request.json()
      } catch {
        return json({ error: 'guestbook_bad_content' }, 400, origin)
      }
      const targetId = Number(body && body.id)
      if (!Number.isSafeInteger(targetId) || targetId <= 0) {
        return json({ error: 'guestbook_not_found' }, 400, origin)
      }
      const content =
        typeof body.content === 'string'
          ? body.content.trim()
          : typeof body.reply === 'string'
            ? body.reply.trim()
            : ''
      if (!content || content.length > 500) {
        return json({ error: 'guestbook_bad_content' }, 400, origin)
      }

      const login = String(session.login)
      const githubId = Number(session.sub)
      if (!/^[A-Za-z0-9-]{1,39}$/.test(login) || !Number.isSafeInteger(githubId) || githubId <= 0) {
        return json({ error: 'guestbook_auth_required' }, 401, origin)
      }

      const ts = nowSec()
      const payload = ['reply', String(targetId), String(githubId), login, content, String(ts)].join('\n')
      const sig = await hmacHex(env.GUESTBOOK_SIGN_SECRET, payload)

      const rpc = await callRpc('guestbook_add_reply', {
        target_id: targetId,
        actor_id: githubId,
        actor_login: login,
        content,
        ts,
        sig,
      })
      if (rpc.unreachable) return json({ error: 'guestbook_unreachable' }, 502, origin)
      if (!rpc.ok) {
        const code = rpcErrorCode(rpc.raw, [
          'guestbook_auth_required',
          'guestbook_forbidden',
          'guestbook_not_found',
          'guestbook_bad_content',
          'guestbook_busy',
        ])
        const status =
          code === 'guestbook_forbidden'
            ? 403
            : code === 'guestbook_not_found'
              ? 404
              : code === 'guestbook_auth_required'
                ? 401
                : code === 'guestbook_bad_content'
                  ? 400
                  : 502
        return json({ error: code }, status, origin)
      }
      const reply = rpc.data && typeof rpc.data === 'object' ? rpc.data : null
      if (!reply || !reply.id) return json({ error: 'guestbook_failed' }, 502, origin)
      return json({ reply }, 201, origin)
    }

    /* ---------- 删除回复：管理员删除某一条回复（按回复 id） ---------- */
    if (url.pathname === '/guestbook/reply/delete') {
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, origin)
      if (!origin || !isAllowedOrigin(origin)) return json({ error: 'origin_not_allowed' }, 403)
      if (!env.SESSION_SECRET || !env.GUESTBOOK_SIGN_SECRET) {
        return json({ error: 'guestbook_unavailable' }, 503, origin)
      }

      const auth = request.headers.get('Authorization') || ''
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
      const session = await verifyToken(env.SESSION_SECRET, token)
      if (!session || session.typ === 'oauth_state' || !session.login || !session.sub) {
        return json({ error: 'guestbook_auth_required' }, 401, origin)
      }
      if (!(await isAdmin(session.sub))) {
        return json({ error: 'guestbook_forbidden' }, 403, origin)
      }

      let body
      try {
        body = await request.json()
      } catch {
        return json({ error: 'guestbook_bad_content' }, 400, origin)
      }
      const replyId = Number(body && (body.replyId ?? body.id))
      if (!Number.isSafeInteger(replyId) || replyId <= 0) {
        return json({ error: 'guestbook_not_found' }, 400, origin)
      }

      const login = String(session.login)
      const githubId = Number(session.sub)
      if (!/^[A-Za-z0-9-]{1,39}$/.test(login) || !Number.isSafeInteger(githubId) || githubId <= 0) {
        return json({ error: 'guestbook_auth_required' }, 401, origin)
      }

      const ts = nowSec()
      const payload = ['reply_delete', String(replyId), String(githubId), login, String(ts)].join('\n')
      const sig = await hmacHex(env.GUESTBOOK_SIGN_SECRET, payload)

      const rpc = await callRpc('guestbook_delete_reply', {
        reply_id: replyId,
        actor_id: githubId,
        actor_login: login,
        ts,
        sig,
      })
      if (rpc.unreachable) return json({ error: 'guestbook_unreachable' }, 502, origin)
      if (!rpc.ok) {
        const code = rpcErrorCode(rpc.raw, [
          'guestbook_auth_required',
          'guestbook_forbidden',
          'guestbook_not_found',
        ])
        const status =
          code === 'guestbook_forbidden'
            ? 403
            : code === 'guestbook_not_found'
              ? 404
              : code === 'guestbook_auth_required'
                ? 401
                : 502
        return json({ error: code }, status, origin)
      }
      return json({ id: replyId, deleted: true }, 200, origin)
    }

    /* ---------- 删除留言：站长可删任意，普通用户只能删自己的 ---------- */
    if (url.pathname === '/guestbook/delete') {
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, origin)
      if (!origin || !isAllowedOrigin(origin)) return json({ error: 'origin_not_allowed' }, 403)
      if (!env.SESSION_SECRET || !env.GUESTBOOK_SIGN_SECRET) {
        return json({ error: 'guestbook_unavailable' }, 503, origin)
      }

      const auth = request.headers.get('Authorization') || ''
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
      const session = await verifyToken(env.SESSION_SECRET, token)
      if (!session || session.typ === 'oauth_state' || !session.login || !session.sub) {
        return json({ error: 'guestbook_auth_required' }, 401, origin)
      }
      const login = String(session.login)
      const githubId = Number(session.sub)
      if (!/^[A-Za-z0-9-]{1,39}$/.test(login) || !Number.isSafeInteger(githubId) || githubId <= 0) {
        return json({ error: 'guestbook_auth_required' }, 401, origin)
      }

      let body
      try {
        body = await request.json()
      } catch {
        return json({ error: 'guestbook_bad_content' }, 400, origin)
      }
      const targetId = Number(body && body.id)
      if (!Number.isSafeInteger(targetId) || targetId <= 0) {
        return json({ error: 'guestbook_not_found' }, 400, origin)
      }

      const ts = nowSec()
      const payload = ['delete', String(targetId), String(githubId), login, String(ts)].join('\n')
      const sig = await hmacHex(env.GUESTBOOK_SIGN_SECRET, payload)

      const rpc = await callRpc('guestbook_delete_message', {
        target_id: targetId,
        actor_id: githubId,
        actor_login: login,
        ts,
        sig,
      })
      if (rpc.unreachable) return json({ error: 'guestbook_unreachable' }, 502, origin)
      if (!rpc.ok) {
        const code = rpcErrorCode(rpc.raw, ['guestbook_auth_required', 'guestbook_forbidden', 'guestbook_not_found'])
        const status = code === 'guestbook_forbidden' ? 403 : code === 'guestbook_not_found' ? 404 : code === 'guestbook_auth_required' ? 401 : 502
        return json({ error: code }, status, origin)
      }
      return json({ id: targetId, deleted: true }, 200, origin)
    }

    /* ---------- 点赞 / 取消点赞：需 GitHub 登录，同账号幂等切换 ---------- */
    if (url.pathname === '/guestbook/like') {
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, origin)
      if (!origin || !isAllowedOrigin(origin)) return json({ error: 'origin_not_allowed' }, 403)
      if (!env.SESSION_SECRET || !env.GUESTBOOK_SIGN_SECRET) {
        return json({ error: 'guestbook_unavailable' }, 503, origin)
      }

      const auth = request.headers.get('Authorization') || ''
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
      const session = await verifyToken(env.SESSION_SECRET, token)
      if (!session || session.typ === 'oauth_state' || !session.login || !session.sub) {
        return json({ error: 'guestbook_auth_required' }, 401, origin)
      }
      const login = String(session.login)
      const githubId = Number(session.sub)
      if (!/^[A-Za-z0-9-]{1,39}$/.test(login) || !Number.isSafeInteger(githubId) || githubId <= 0) {
        return json({ error: 'guestbook_auth_required' }, 401, origin)
      }

      let body
      try {
        body = await request.json()
      } catch {
        return json({ error: 'guestbook_bad_content' }, 400, origin)
      }
      const targetId = Number(body && body.id)
      if (!Number.isSafeInteger(targetId) || targetId <= 0) {
        return json({ error: 'guestbook_not_found' }, 400, origin)
      }

      const ts = nowSec()
      const payload = ['like', String(targetId), String(githubId), login, String(ts)].join('\n')
      const sig = await hmacHex(env.GUESTBOOK_SIGN_SECRET, payload)

      const rpc = await callRpc('guestbook_toggle_like', {
        target_id: targetId,
        actor_id: githubId,
        actor_login: login,
        ts,
        sig,
      })
      if (rpc.unreachable) return json({ error: 'guestbook_unreachable' }, 502, origin)
      if (!rpc.ok) {
        const code = rpcErrorCode(rpc.raw, ['guestbook_auth_required', 'guestbook_not_found'])
        const status = code === 'guestbook_not_found' ? 404 : code === 'guestbook_auth_required' ? 401 : 502
        return json({ error: code }, status, origin)
      }
      const result = rpc.data && typeof rpc.data === 'object' ? rpc.data : {}
      return json(
        {
          message: {
            id: targetId,
            liked: result.liked === true,
            liked_by: Array.isArray(result.liked_by) ? result.liked_by : [],
          },
        },
        200,
        origin,
      )
    }

    /* ---------- 分享栏：站长发布图文分享（仅站长会话） ---------- */
    if (url.pathname === '/share/create') {
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, origin)
      if (!origin || !isAllowedOrigin(origin)) return json({ error: 'origin_not_allowed' }, 403)
      if (!env.SESSION_SECRET || !env.GUESTBOOK_SIGN_SECRET) {
        return json({ error: 'share_unavailable' }, 503, origin)
      }

      const session = await readSession(request, env)
      if (!session) return json({ error: 'share_auth_required' }, 401, origin)
      const login = String(session.login)
      const githubId = Number(session.sub)
      if (!/^[A-Za-z0-9-]{1,39}$/.test(login) || !Number.isSafeInteger(githubId) || githubId <= 0) {
        return json({ error: 'share_auth_required' }, 401, origin)
      }
      if (githubId !== OWNER_GITHUB_ID) {
        return json({ error: 'share_forbidden' }, 403, origin)
      }

      let body
      try {
        body = await request.json()
      } catch {
        return json({ error: 'share_bad_content' }, 400, origin)
      }
      const caption = typeof body?.caption === 'string' ? body.caption.trim() : ''
      if (caption.length > 500) return json({ error: 'share_bad_content' }, 400, origin)
      const rawImages = Array.isArray(body?.images) ? body.images : []
      if (rawImages.length < 1 || rawImages.length > 4) {
        return json({ error: 'share_bad_content' }, 400, origin)
      }

      const images = []
      for (const item of rawImages) {
        if (!item || typeof item.data !== 'string') {
          return json({ error: 'share_bad_content' }, 400, origin)
        }
        const data = item.data.trim()
        if (data.length < 100 || data.length > 1_600_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
          return json({ error: 'share_bad_content' }, 400, origin)
        }
        const width = Number(item.width)
        const height = Number(item.height)
        if (
          !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
          width < 1 || height < 1 || width > 20000 || height > 20000
        ) {
          return json({ error: 'share_bad_content' }, 400, origin)
        }
        let bytes
        try {
          bytes = base64ToBytes(data)
        } catch {
          return json({ error: 'share_bad_content' }, 400, origin)
        }
        if (bytes.length < 64 || bytes.length > 1_200_000) {
          return json({ error: 'share_bad_content' }, 400, origin)
        }
        const sniffed = sniffImageMime(bytes)
        const mime = typeof item.mime === 'string' ? item.mime.trim().toLowerCase() : sniffed
        if (!sniffed || mime !== sniffed) {
          return json({ error: 'share_bad_content' }, 400, origin)
        }
        // 缩略图：前端生成的 JPEG 小图，必填，列表页只加载它
        if (typeof item.thumb !== 'string') {
          return json({ error: 'share_bad_content' }, 400, origin)
        }
        const thumb = item.thumb.trim()
        if (thumb.length < 100 || thumb.length > 400_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(thumb)) {
          return json({ error: 'share_bad_content' }, 400, origin)
        }
        let thumbBytes
        try {
          thumbBytes = base64ToBytes(thumb)
        } catch {
          return json({ error: 'share_bad_content' }, 400, origin)
        }
        if (thumbBytes.length < 64 || thumbBytes.length > 290_000 || sniffImageMime(thumbBytes) !== 'image/jpeg') {
          return json({ error: 'share_bad_content' }, 400, origin)
        }
        images.push({ data, thumb, mime, width, height })
      }

      const ts = nowSec()
      const postSig = await hmacHex(
        env.GUESTBOOK_SIGN_SECRET,
        ['share_post', caption, String(githubId), login, String(ts)].join('\n'),
      )
      const postRpc = await callRpc('share_create_post', {
        caption,
        actor_id: githubId,
        actor_login: login,
        ts,
        sig: postSig,
      })
      if (postRpc.unreachable) return json({ error: 'share_unreachable' }, 502, origin)
      if (!postRpc.ok) {
        const code = rpcErrorCode(postRpc.raw, ['share_auth_required', 'share_forbidden', 'share_bad_content'])
        return json({ error: code }, shareRpcStatus(code), origin)
      }
      const post = postRpc.data && typeof postRpc.data === 'object' ? postRpc.data : null
      if (!post || !post.id) return json({ error: 'share_failed' }, 502, origin)
      const postId = Number(post.id)

      const saved = []
      for (let i = 0; i < images.length; i += 1) {
        const img = images[i]
        const imgTs = nowSec()
        const hash = await sha256Hex(img.data)
        const thumbHash = await sha256Hex(img.thumb)
        const imgSig = await hmacHex(
          env.GUESTBOOK_SIGN_SECRET,
          [
            'share_image',
            String(postId),
            hash,
            thumbHash,
            img.mime,
            String(img.width),
            String(img.height),
            String(i),
            String(githubId),
            login,
            String(imgTs),
          ].join('\n'),
        )
        const rpc = await callRpc('share_add_image', {
          post_id: postId,
          data: img.data,
          thumb: img.thumb,
          mime: img.mime,
          width: img.width,
          height: img.height,
          sort_order: i,
          actor_id: githubId,
          actor_login: login,
          ts: imgTs,
          sig: imgSig,
        })
        if (rpc.unreachable || !rpc.ok || !rpc.data || !rpc.data.id) {
          // 任意一张失败就删掉刚建的分享，避免留下空壳
          const rbTs = nowSec()
          const rbSig = await hmacHex(
            env.GUESTBOOK_SIGN_SECRET,
            ['share_delete', String(postId), String(githubId), login, String(rbTs)].join('\n'),
          )
          await callRpc('share_delete', {
            post_id: postId,
            actor_id: githubId,
            actor_login: login,
            ts: rbTs,
            sig: rbSig,
          })
          if (rpc.unreachable) return json({ error: 'share_unreachable' }, 502, origin)
          const code = rpcErrorCode(rpc.raw, ['share_auth_required', 'share_forbidden', 'share_bad_content', 'share_not_found'])
          return json({ error: code }, shareRpcStatus(code), origin)
        }
        saved.push({
          id: Number(rpc.data.id),
          post_id: postId,
          width: img.width,
          height: img.height,
          sort_order: i,
        })
      }

      return json(
        {
          share: {
            id: postId,
            caption: typeof post.caption === 'string' ? post.caption : caption,
            author_id: post.author_id ?? githubId,
            author_login: post.author_login ?? login,
            created_at: post.created_at,
            images: saved,
          },
        },
        201,
        origin,
      )
    }

    /* ---------- 删除分享：仅站长 ---------- */
    if (url.pathname === '/share/delete') {
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, origin)
      if (!origin || !isAllowedOrigin(origin)) return json({ error: 'origin_not_allowed' }, 403)
      if (!env.SESSION_SECRET || !env.GUESTBOOK_SIGN_SECRET) {
        return json({ error: 'share_unavailable' }, 503, origin)
      }

      const session = await readSession(request, env)
      if (!session) return json({ error: 'share_auth_required' }, 401, origin)
      const login = String(session.login)
      const githubId = Number(session.sub)
      if (!/^[A-Za-z0-9-]{1,39}$/.test(login) || !Number.isSafeInteger(githubId) || githubId <= 0) {
        return json({ error: 'share_auth_required' }, 401, origin)
      }
      if (githubId !== OWNER_GITHUB_ID) {
        return json({ error: 'share_forbidden' }, 403, origin)
      }

      let body
      try {
        body = await request.json()
      } catch {
        return json({ error: 'share_bad_content' }, 400, origin)
      }
      const targetId = Number(body?.id)
      if (!Number.isSafeInteger(targetId) || targetId <= 0) {
        return json({ error: 'share_not_found' }, 400, origin)
      }

      const ts = nowSec()
      const sig = await hmacHex(
        env.GUESTBOOK_SIGN_SECRET,
        ['share_delete', String(targetId), String(githubId), login, String(ts)].join('\n'),
      )

      // 先记下这条分享包含的图片 id，删除成功后清掉图片的缓存
      let imageIds = []
      try {
        const imgRes = await fetch(`${UPSTREAM}/.cloud/database/rest/share_images?post_id=eq.${targetId}&select=id`, {
          headers: {
            'x-wb-webapp-access-key': PUBLISHABLE_KEY,
            Accept: 'application/json',
            Origin: APP_ORIGIN,
          },
        })
        if (imgRes.ok) {
          const rows = await imgRes.json()
          if (Array.isArray(rows)) {
            imageIds = rows.map((row) => Number(row && row.id)).filter((id) => Number.isSafeInteger(id) && id > 0)
          }
        }
      } catch {
        /* 拿不到图片列表也不影响删除 */
      }

      const rpc = await callRpc('share_delete', {
        post_id: targetId,
        actor_id: githubId,
        actor_login: login,
        ts,
        sig,
      })
      if (rpc.unreachable) return json({ error: 'share_unreachable' }, 502, origin)
      if (!rpc.ok) {
        const code = rpcErrorCode(rpc.raw, ['share_auth_required', 'share_forbidden', 'share_not_found'])
        return json({ error: code }, shareRpcStatus(code), origin)
      }

      try {
        const cache = caches.default
        await Promise.all(
          imageIds.flatMap((imgId) => [
            cache.delete(new Request(`${url.origin}/share/image/${imgId}`, { method: 'GET' })),
            cache.delete(new Request(`${url.origin}/share/thumb/${imgId}`, { method: 'GET' })),
          ]),
        )
      } catch {
        /* 缓存清理失败不影响删除结果 */
      }

      return json({ id: targetId, deleted: true }, 200, origin)
    }

    /* ---------- 分享图片 / 缩略图：公开只读，按 id 返回二进制并长缓存 ---------- */
    const shareMediaMatch = /^\/share\/(image|thumb)\/(\d+)$/.exec(url.pathname)
    if (shareMediaMatch && request.method === 'GET') {
      const kind = shareMediaMatch[1]
      const id = Number(shareMediaMatch[2])
      if (!Number.isSafeInteger(id) || id <= 0) {
        return json({ error: 'share_not_found' }, 404, origin)
      }

      const cacheKey = new Request(`${url.origin}/share/${kind}/${id}`, { method: 'GET' })
      let cache = null
      try {
        cache = caches.default
      } catch {
        cache = null
      }
      if (cache) {
        try {
          const hit = await cache.match(cacheKey)
          if (hit) return hit
        } catch {
          /* 缓存不可用时直接回源 */
        }
      }

      const fields = kind === 'thumb' ? 'thumb_data,image_data,mime' : 'image_data,mime'
      let upstream
      try {
        upstream = await fetch(`${UPSTREAM}/.cloud/database/rest/share_images?id=eq.${id}&select=${fields}`, {
          headers: {
            'x-wb-webapp-access-key': PUBLISHABLE_KEY,
            Accept: 'application/json',
            Origin: APP_ORIGIN,
          },
        })
      } catch {
        return json({ error: 'share_unreachable' }, 502, origin)
      }
      if (!upstream.ok) return json({ error: 'share_unavailable' }, 502, origin)

      let rows = null
      try {
        rows = await upstream.json()
      } catch {
        /* ignore */
      }
      const row = Array.isArray(rows) ? rows[0] : null
      // 缩略图缺失时（旧数据）退回原图，保证仍能显示
      let payload = null
      let mime = 'image/jpeg'
      if (row && kind === 'thumb' && typeof row.thumb_data === 'string' && row.thumb_data) {
        payload = row.thumb_data
        mime = 'image/jpeg'
      } else if (row && typeof row.image_data === 'string') {
        payload = row.image_data
        mime = row.mime || 'image/jpeg'
      }
      if (!payload) {
        return json({ error: 'share_not_found' }, 404, origin)
      }
      let bytes
      try {
        bytes = base64ToBytes(payload)
      } catch {
        return json({ error: 'share_failed' }, 502, origin)
      }

      const response = new Response(bytes, {
        status: 200,
        headers: {
          'content-type': mime,
          'content-length': String(bytes.length),
          // 图片内容一旦写入就不再变化（id 唯一），可让浏览器和 CDN 长期缓存；删除时会清边缘缓存
          'cache-control': 'public, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff',
          'access-control-allow-origin': '*',
        },
      })
      if (cache && ctx && typeof ctx.waitUntil === 'function') {
        try {
          ctx.waitUntil(cache.put(cacheKey, response.clone()))
        } catch {
          /* ignore */
        }
      }
      return response
    }

    /* ---------- 访问统计：记录一次页面浏览（站长本人浏览不计入） ---------- */
    if (url.pathname === '/stats/hit') {
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, origin)
      if (!origin || !isAllowedOrigin(origin)) return json({ error: 'origin_not_allowed' }, 403)
      if (!env.SESSION_SECRET || !env.GUESTBOOK_SIGN_SECRET) {
        return json({ error: 'stats_unavailable' }, 503, origin)
      }

      // 站长自己逛站不计数（前端会带上登录 token，这里识别后直接返回）
      const session = await readSession(request, env)
      if (session && Number(session.sub) === OWNER_GITHUB_ID) {
        return json({ counted: false, reason: 'owner' }, 200, origin)
      }

      let body
      try {
        body = await request.json()
      } catch {
        return json({ error: 'stats_bad_content' }, 400, origin)
      }
      const pagePath = body && typeof body.path === 'string' ? body.path : ''
      if (!isStatsPath(pagePath)) return json({ error: 'stats_bad_content' }, 400, origin)

      // 访客指纹 = HMAC(当天日期, IP)，按天失效；不保存原始 IP
      const ip = request.headers.get('CF-Connecting-IP') || '0.0.0.0'
      const visitor = (await hmacHex(env.SESSION_SECRET, `stats_visitor\n${shanghaiDay()}\n${ip}`)).slice(0, 24)

      const ts = nowSec()
      const sig = await hmacHex(env.GUESTBOOK_SIGN_SECRET, ['stats_hit', pagePath, visitor, String(ts)].join('\n'))
      const rpc = await callRpc('stats_hit', { p_path: pagePath, p_visitor: visitor, p_ts: ts, p_sig: sig })
      if (rpc.unreachable) return json({ error: 'stats_unreachable' }, 502, origin)
      if (!rpc.ok) {
        const code = rpc.raw.includes('stats_bad_content')
          ? 'stats_bad_content'
          : rpc.raw.includes('stats_auth_required')
            ? 'stats_auth_required'
            : 'stats_failed'
        return json(
          { error: code },
          code === 'stats_bad_content' ? 400 : code === 'stats_auth_required' ? 401 : 502,
          origin,
        )
      }
      return json({ counted: true }, 200, origin)
    }

    /* ---------- 站长数据看板：近 N 天概览（仅站长会话） ---------- */
    if (url.pathname === '/stats/summary') {
      if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, origin)
      if (!origin || !isAllowedOrigin(origin)) return json({ error: 'origin_not_allowed' }, 403)
      if (!env.SESSION_SECRET) return json({ error: 'stats_unavailable' }, 503, origin)

      const session = await readSession(request, env)
      if (!session) return json({ error: 'stats_auth_required' }, 401, origin)
      if (Number(session.sub) !== OWNER_GITHUB_ID) return json({ error: 'stats_forbidden' }, 403, origin)

      const rawDays = Number(url.searchParams.get('days') || 7)
      const days = Number.isFinite(rawDays) ? Math.min(90, Math.max(1, Math.round(rawDays))) : 7
      const rpc = await callRpc('stats_summary', { days })
      if (rpc.unreachable) return json({ error: 'stats_unreachable' }, 502, origin)
      if (!rpc.ok) return json({ error: 'stats_failed' }, 502, origin)
      const out = json({ stats: rpc.data }, 200, origin)
      out.headers.set('cache-control', 'no-store')
      return out
    }

    /* ---------- 单页阅读数：公开只读（文章页「阅读 N」用） ---------- */
    if (url.pathname === '/stats/page') {
      if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, origin)
      if (origin && !isAllowedOrigin(origin)) return json({ error: 'origin_not_allowed' }, 403)
      const pagePath = url.searchParams.get('path') || ''
      if (!isStatsPath(pagePath)) return json({ error: 'stats_bad_content' }, 400, origin)
      const rpc = await callRpc('stats_page_views', { p_path: pagePath })
      if (rpc.unreachable) return json({ error: 'stats_unreachable' }, 502, origin)
      if (!rpc.ok) return json({ error: 'stats_failed' }, 502, origin)
      const raw = Number(rpc.data)
      return json({ path: pagePath, views: Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0 }, 200, origin)
    }

    /* ---------- 数据库只读代理 ---------- */
    if (!url.pathname.startsWith(PROXY_PREFIX)) {
      return json({ error: 'not_found' }, 404, origin)
    }
    if (!originAllowed) {
      return json({ error: 'origin_not_allowed' }, 403)
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json({ error: 'method_not_allowed' }, 405, origin)
    }
    if (request.headers.get('x-wb-webapp-access-key') !== PUBLISHABLE_KEY) {
      return json({ error: 'invalid_access_key' }, 403, origin)
    }

    const headers = new Headers()
    for (const name of FORWARD_REQUEST_HEADERS) {
      const value = request.headers.get(name)
      if (value !== null) headers.set(name, value)
    }
    headers.set('Origin', APP_ORIGIN)

    let upstream
    try {
      upstream = await fetch(UPSTREAM + url.pathname + url.search, {
        method: request.method,
        headers,
        redirect: 'manual',
      })
    } catch (err) {
      return json({ error: 'upstream_unreachable', message: String((err && err.message) || err) }, 502, origin)
    }

    const out = new Headers()
    for (const name of FORWARD_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name)
      if (value !== null) out.set(name, value)
    }
    out.set('Cache-Control', 'no-store')
    if (origin) {
      out.set('Access-Control-Allow-Origin', origin)
      out.set('Vary', 'Origin')
      out.set('Access-Control-Expose-Headers', 'Content-Range, Content-Location, Preference-Applied')
    }
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out })
  },
}
