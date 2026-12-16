/**
 * Cloudflare Worker · 留言板同源代理
 *
 * 背景：WorkBuddy 云服务只放行它自己的预留域名 Origin
 * （https://coco-site.app.workbuddy.host）和 localhost，站点切到
 * https://yuxuankang.cv 后浏览器预检会被 403 拒掉。
 *
 * 这个 Worker 挂在 https://api.yuxuankang.cv：
 *   - 对外按站点域名放行 CORS（含本地开发端口）
 *   - 转发上游时把 Origin 换成预留域名
 *   - 只代理 /.cloud/database/rest/**，且只认本应用的 publishableKey，不是开放代理
 *
 * 部署：见同目录 wrangler.toml（wrangler deploy），或在 Cloudflare 控制台
 * Workers → 创建 → 粘贴本文件 → 设置 → 域和路由 → 添加自定义域 api.yuxuankang.cv。
 */

const UPSTREAM = 'https://coco-site.app.workbuddy.host'
const APP_ORIGIN = 'https://coco-site.app.workbuddy.host'
const PUBLISHABLE_KEY = 'wbpk_Xz39AVGe7nWDUenONR8hgP_yqRt62WTvFSrNypbbcHQ4MHuDK6tgyS8'
const PROXY_PREFIX = '/.cloud/database/rest'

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

export default {
  async fetch(request) {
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
          'x-wb-webapp-access-key, content-type, accept, prefer, range',
      )
      headers.set('Access-Control-Max-Age', '86400')
      return new Response(null, { status: 204, headers })
    }

    if (request.method === 'GET' && url.pathname === '/') {
      return json({ ok: true, service: 'coco-cloud-proxy' }, 200, origin)
    }

    if (!url.pathname.startsWith(PROXY_PREFIX)) {
      return json({ error: 'not_found' }, 404, origin)
    }
    if (!originAllowed) {
      return json({ error: 'origin_not_allowed' }, 403)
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

    let body
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      body = await request.arrayBuffer()
    }

    let upstream
    try {
      upstream = await fetch(UPSTREAM + url.pathname + url.search, {
        method: request.method,
        headers,
        body,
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
