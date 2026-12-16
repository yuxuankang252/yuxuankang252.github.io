import { getCloud } from './cloud.js'

const TABLE = 'guestbook_messages'
const COLUMNS = 'id, nickname, content, reply, replied_at, created_at'

/* 与服务端 CHECK 约束保持一致，前端只做提前提示 */
export const LIMITS = {
  nickname: 24,
  content: 500,
}

export const PAGE_SIZE = 8

/* 把 PostgREST / Postgres 的错误翻译成用户看得懂的话 */
export function describeError(error) {
  if (!error) return '出了点问题，稍后再试。'
  const raw = `${error.message || ''} ${error.details || ''}`

  if (raw.includes('guestbook_rate_limited')) return '同一个昵称 10 分钟内最多发 3 条，先歇一会儿吧。'
  if (raw.includes('guestbook_duplicate')) return '这条留言刚刚已经发过了，别重复提交～'
  if (error.code === '23514') return '昵称或留言长度不符合要求，检查一下再发。'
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
  return { rows: all.slice(0, pageSize), hasMore: all.length > pageSize }
}

export async function postMessage({ nickname, content }) {
  const { data, error } = await getCloud()
    .database.from(TABLE)
    .insert({ nickname: nickname.trim(), content: content.trim() })
    .select(COLUMNS)

  if (error) throw Object.assign(new Error(error.message || 'insert failed'), { cause: error })
  return data?.[0] || null
}
