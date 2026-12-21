import { AUTH_BASE, getSession } from './auth.js'

/* 访问统计：
   - 页面每次切换（hash 视图变化）上报一次记录到 Worker /stats/hit；
   - 看板数据 /stats/summary 只有站长本人的会话能拿；
   - 文章页阅读数 /stats/page 公开可读。 */

export const STATS_RANGES = [7, 30]

/* hash 路由 → 统计用的规范化路径；返回空串表示这类页面不统计 */
export function statsPathForRoute(route) {
  if (!route) return ''
  if (route.view === 'home') return '/'
  if (route.view === 'list') return route.tag ? `/tag/${route.tag}` : '/blog'
  if (route.view === 'post') return route.slug ? `/post/${route.slug}` : ''
  if (route.view === 'guestbook') return '/guestbook'
  if (route.view === 'share') return '/share'
  return ''
}

/* 看板页面里把路径显示成中文名 */
export function statsPageLabel(path, findPost) {
  if (path === '/') return '首页'
  if (path === '/blog') return '博客列表'
  if (path === '/guestbook') return '留言板'
  if (path === '/share') return '分享'
  if (path.startsWith('/post/')) {
    const slug = path.slice('/post/'.length)
    const post = typeof findPost === 'function' ? findPost(slug) : null
    return post?.meta?.title || `文章：${slug}`
  }
  if (path.startsWith('/tag/')) return `标签：#${decodeURIComponent(path.slice('/tag/'.length))}`
  return path
}

let lastHit = { path: '', at: 0 }

/* 记一次浏览：静默发送，失败不打扰页面；
   StrictMode 开发环境会把 effect 连跑两次，800ms 内同一路径只记一次 */
export function recordPageView(path) {
  if (!path) return
  const now = Date.now()
  if (lastHit.path === path && now - lastHit.at < 800) return
  lastHit = { path, at: now }

  const headers = { 'content-type': 'application/json' }
  const session = getSession()
  if (session?.token) headers.Authorization = `Bearer ${session.token}`

  try {
    fetch(`${AUTH_BASE}/stats/hit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path }),
      keepalive: true,
    }).catch(() => {})
  } catch {
    /* 统计失败不影响任何功能 */
  }
}

/* 文章页阅读数；拿不到就返回 0，页面不显示即可 */
export async function fetchPageViews(path) {
  try {
    const res = await fetch(`${AUTH_BASE}/stats/page?path=${encodeURIComponent(path)}`)
    if (!res.ok) return 0
    const data = await res.json()
    const views = Number(data?.views)
    return Number.isFinite(views) && views > 0 ? Math.floor(views) : 0
  } catch {
    return 0
  }
}

export async function fetchStatsSummary(days = 7) {
  const session = getSession()
  if (!session?.token) {
    throw Object.assign(new Error('login required'), { cause: { code: 'stats_auth_required' } })
  }

  let res
  try {
    res = await fetch(`${AUTH_BASE}/stats/summary?days=${encodeURIComponent(days)}`, {
      headers: { Authorization: `Bearer ${session.token}` },
    })
  } catch {
    throw Object.assign(new Error('network error'), { cause: { code: 'network' } })
  }

  let data = null
  try {
    data = await res.json()
  } catch {
    /* 非 JSON 响应按状态码兜底 */
  }
  if (!res.ok) {
    const code = data?.error || `http_${res.status}`
    throw Object.assign(new Error(code), { cause: { code } })
  }
  if (!data?.stats) {
    throw Object.assign(new Error('stats_failed'), { cause: { code: 'stats_failed' } })
  }
  return data.stats
}

export function describeStatsError(error) {
  const raw = `${error?.code || ''} ${error?.message || ''} ${error?.details || ''}`
  if (raw.includes('stats_auth_required')) return '登录已失效，请重新用站长 GitHub 账号登录。'
  if (raw.includes('stats_forbidden')) return '只有站长账号可以查看访问数据。'
  if (raw.includes('network') || /fetch|Failed|network/i.test(raw)) return '网络好像断了，检查一下网络再试。'
  return '访问数据没有加载出来，稍后再试。'
}
