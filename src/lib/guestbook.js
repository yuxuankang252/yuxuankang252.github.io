import { AUTH_BASE, getSession } from './auth.js'
import { getCloud } from './cloud.js'

const TABLE = 'guestbook_messages'
const REPLY_TABLE = 'guestbook_replies'
const COLUMNS = 'id, nickname, content, created_at, github_login, github_id, liked_by'
const REPLY_COLUMNS = 'id, message_id, author_id, author_login, content, created_at'

/* 与服务端 CHECK 约束保持一致，前端只做提前提示 */
export const LIMITS = {
  content: 500,
  reply: 500,
}

export const PAGE_SIZE = 8

/* 把 Worker / PostgREST / Postgres 的错误翻译成用户看得懂的话 */
export function describeError(error) {
  if (!error) return '出了点问题，稍后再试。'
  const raw = `${error.message || ''} ${error.details || ''} ${error.code || ''}`

  if (raw.includes('guestbook_auth_required')) return '登录已失效，请重新用 GitHub 登录。'
  if (raw.includes('guestbook_forbidden')) return '没有权限执行这个操作。'
  if (raw.includes('guestbook_not_found')) return '这条留言已经不存在了，刷新看看。'
  if (raw.includes('guestbook_bad_content') || raw.includes('guestbook_bad_length')) return '留言内容不能为空，且最多 500 个字。'
  if (raw.includes('guestbook_rate_limited')) return '10 分钟内最多发 3 条，先歇一会儿吧。'
  if (raw.includes('guestbook_duplicate')) return '这条留言刚刚已经发过了，别重复提交～'
  if (raw.includes('guestbook_busy')) return '留言板这会儿有点忙，过一分钟再试。'
  if (raw.includes('guestbook_unavailable') || raw.includes('guestbook_unreachable')) return '留言板暂时不可用，请稍后再试。'
  if (error.code === '23514') return '留言长度不符合要求，检查一下再发。'
  if (error.code === '42501' || error.code === '42P01') return '留言板暂时不可用，请稍后再试。'
  if (error.code === 'PGRST301' || /fetch|network|Failed/i.test(raw)) return '网络好像断了，检查一下网络再试。'
  return '发送失败，请稍后再试。'
}

/* 按时间倒序分页拉取。
   网关不回 Content-Range（count 恒为 null），所以不数总数：
   每次多要一条，多出来了就说明还有下一页。 */
export async function fetchMessages({ page = 0, pageSize = PAGE_SIZE } = {}) {
  const from = page * pageSize
  const to = from + pageSize // 多取 1 条
  const { data, error } = await getCloud()
    .database.from(TABLE)
    .select(COLUMNS)
    .order('created_at', { ascending: false })
    .range(from, to)

  if (error) throw Object.assign(new Error(error.message || 'load failed'), { cause: error })
  const all = data || []
  const rows = all.slice(0, pageSize)
  const replies = await fetchReplies(rows.map((r) => r.id))
  return { rows: rows.map((row) => ({ ...row, replies: replies.get(row.id) || [] })), hasMore: all.length > pageSize }
}

/* 批量拉取若干条留言的回复（公开可读），按留言 id 分组、时间正序 */
export async function fetchReplies(messageIds) {
  const ids = (messageIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)
  const grouped = new Map()
  if (ids.length === 0) return grouped
  try {
    const { data, error } = await getCloud()
      .database.from(REPLY_TABLE)
      .select(REPLY_COLUMNS)
      .in('message_id', ids)
      .order('created_at', { ascending: true })
    if (error || !Array.isArray(data)) return grouped
    for (const row of data) {
      const key = Number(row.message_id)
      if (!grouped.has(key)) grouped.set(key, [])
      grouped.get(key).push(row)
    }
  } catch {
    /* 回复加载失败不影响留言列表展示 */
  }
  return grouped
}

/* 管理员名单（公开可读，用来决定是否显示回复/删除按钮、以及留言署名；
   真正的权限校验在 Worker 与数据库函数里） */
export async function fetchAdmins() {
  try {
    const { data, error } = await getCloud().database.from('guestbook_admins').select('github_id, github_login')
    if (error || !Array.isArray(data)) return []
    return data
      .map((row) => ({ id: Number(row.github_id), login: String(row.github_login || '') }))
      .filter((a) => Number.isSafeInteger(a.id) && a.id > 0)
  } catch {
    return []
  }
}

/* 发留言必须带 GitHub 登录会话：Worker 验签后才会代签写入数据库 */
export async function postMessage({ content }) {
  const session = getSession()
  if (!session?.token) {
    throw Object.assign(new Error('login required'), {
      cause: { code: 'guestbook_auth_required', message: 'guestbook_auth_required' },
    })
  }

  let res
  try {
    res = await fetch(`${AUTH_BASE}/guestbook/post`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({ content: content.trim() }),
    })
  } catch {
    throw Object.assign(new Error('network error'), { cause: { code: 'network', message: 'fetch failed' } })
  }

  let data = null
  try {
    data = await res.json()
  } catch {
    /* 非 JSON 响应，按状态码兜底 */
  }

  if (!res.ok) {
    const code = data?.error || `http_${res.status}`
    throw Object.assign(new Error(code), { cause: { code, message: code } })
  }
  return data?.message || null
}

/* 带 GitHub 会话调 Worker 的写接口：reply / delete / like 共用 */
async function postWithSession(path, payload) {
  const session = getSession()
  if (!session?.token) {
    throw Object.assign(new Error('login required'), {
      cause: { code: 'guestbook_auth_required', message: 'guestbook_auth_required' },
    })
  }

  let res
  try {
    res = await fetch(`${AUTH_BASE}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify(payload),
    })
  } catch {
    throw Object.assign(new Error('network error'), { cause: { code: 'network', message: 'fetch failed' } })
  }

  let data = null
  try {
    data = await res.json()
  } catch {
    /* 非 JSON 响应，按状态码兜底 */
  }

  if (!res.ok) {
    const code = data?.error || `http_${res.status}`
    throw Object.assign(new Error(code), { cause: { code, message: code } })
  }
  return data
}

/* 管理员回复留言：新增一条回复（一条留言可以回复多条），走 Worker 校验身份并签名 */
export async function addReply({ id, content }) {
  const data = await postWithSession('/guestbook/reply', { id, content: content.trim() })
  return data?.reply || null
}

/* 删除某一条回复：按回复 id 删除（服务端校验管理员身份并签名） */
export async function deleteReply({ replyId }) {
  const data = await postWithSession('/guestbook/reply/delete', { replyId })
  return data?.deleted === true
}

/* 删除留言：站长可删任意，普通用户只能删自己的（服务端校验） */
export async function deleteMessage({ id }) {
  const data = await postWithSession('/guestbook/delete', { id })
  return data?.deleted === true
}

/* 点赞 / 取消点赞：返回 { id, liked, liked_by } */
export async function toggleLike({ id }) {
  const data = await postWithSession('/guestbook/like', { id })
  return data?.message || null
}
