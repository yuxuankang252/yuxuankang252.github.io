import { AUTH_BASE, getSession } from './auth.js'
import { getCloud } from './cloud.js'

const POST_TABLE = 'share_posts'
const IMAGE_TABLE = 'share_images'
const POST_COLUMNS = 'id, caption, author_id, author_login, created_at'
const IMAGE_COLUMNS = 'id, post_id, width, height, sort_order'

export const SHARE_LIMITS = {
  caption: 500,
  images: 4,
}

export const SHARE_PAGE_SIZE = 12

export function shareImageUrl(imageId) {
  return `${AUTH_BASE}/share/image/${imageId}`
}

export function shareThumbUrl(imageId) {
  return `${AUTH_BASE}/share/thumb/${imageId}`
}

export function describeShareError(error) {
  if (!error) return '出了点问题，稍后再试。'
  const raw = `${error.message || ''} ${error.details || ''} ${error.code || ''}`

  if (raw.includes('share_auth_required') || raw.includes('guestbook_auth_required')) {
    return '登录已失效，请重新用站长 GitHub 账号登录。'
  }
  if (raw.includes('share_forbidden')) return '只有站长账号可以发布或删除分享。'
  if (raw.includes('share_not_found')) return '这条分享已经不存在了，刷新看看。'
  if (raw.includes('share_bad_content')) return '内容不符合要求：最多 4 张图片，每张不超过约 1MB，说明最多 500 字。'
  if (raw.includes('share_bad_thumb')) return '图片缩略图生成失败，换一张图片再试试。'
  if (raw.includes('share_unavailable') || raw.includes('share_unreachable')) return '分享栏暂时不可用，请稍后再试。'
  if (error.code === 'PGRST301' || /fetch|network|Failed/i.test(raw)) return '网络好像断了，检查一下网络再试。'
  return '操作失败，请稍后再试。'
}

/* 按时间倒序分页拉取分享（不取 image_data，只取图片元信息，图片另走 /share/image/:id） */
export async function fetchShares({ page = 0, pageSize = SHARE_PAGE_SIZE } = {}) {
  const from = page * pageSize
  const to = from + pageSize
  const { data, error } = await getCloud()
    .database.from(POST_TABLE)
    .select(POST_COLUMNS)
    .order('created_at', { ascending: false })
    .range(from, to)

  if (error) throw Object.assign(new Error(error.message || 'load failed'), { cause: error })
  const all = data || []
  const posts = all.slice(0, pageSize)
  const ids = posts.map((p) => p.id).filter((id) => Number.isSafeInteger(Number(id)))

  const imagesByPost = new Map()
  if (ids.length > 0) {
    try {
      const res = await getCloud()
        .database.from(IMAGE_TABLE)
        .select(IMAGE_COLUMNS)
        .in('post_id', ids)
        .order('sort_order', { ascending: true })
      if (!res.error && Array.isArray(res.data)) {
        for (const row of res.data) {
          const key = Number(row.post_id)
          if (!imagesByPost.has(key)) imagesByPost.set(key, [])
          imagesByPost.get(key).push({
            id: Number(row.id),
            post_id: key,
            width: row.width,
            height: row.height,
            sort_order: row.sort_order,
            url: shareImageUrl(row.id),
            thumbUrl: shareThumbUrl(row.id),
          })
        }
      }
    } catch {
      /* 图片元信息加载失败时仍然展示文字部分 */
    }
  }

  const rows = posts.map((post) => ({
    ...post,
    images: imagesByPost.get(Number(post.id)) || [],
  }))
  return { rows, hasMore: all.length > pageSize }
}

async function postWithSession(path, payload) {
  const session = getSession()
  if (!session?.token) {
    throw Object.assign(new Error('login required'), {
      cause: { code: 'share_auth_required', message: 'share_auth_required' },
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

/* 站长发布一条分享：caption + 1~4 张图片（base64） */
export async function createShare({ caption, images }) {
  const data = await postWithSession('/share/create', {
    caption: caption.trim(),
    images: images.map((img) => ({
      data: img.base64,
      thumb: img.thumbBase64,
      mime: img.mime,
      width: img.width,
      height: img.height,
    })),
  })
  return data?.share || null
}

export async function deleteShare({ id }) {
  const data = await postWithSession('/share/delete', { id })
  return data?.deleted === true
}
