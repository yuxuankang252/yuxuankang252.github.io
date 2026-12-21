import { publicConfig } from './cloud.js'

/* GitHub 登录与留言会话。
   登录流程：点「使用 GitHub 登录」→ 跳到 Worker /auth/github/start
   → GitHub 授权 → Worker 回调签发 token → 跳回站点 ?gh_session=...#/guestbook
   → 这里把 token 存 localStorage 并把查询参数从地址栏清掉。 */
const STORAGE_KEY = 'coco:guestbook:session'

/* 站长 GitHub 账号的数字 id（与 Worker 里 OWNER_GITHUB_ID 保持一致） */
export const OWNER_GITHUB_ID = 304209901

export const AUTH_BASE = import.meta.env.VITE_AUTH_BASE || publicConfig.authEndpoint

/* 当前会话是不是站长本人（老会话没有 owner 字段，用 id 兜底） */
export function isOwnerSession(session) {
  return !!session && (session.owner === true || Number(session.sub) === OWNER_GITHUB_ID)
}

/* 只认站长本人（不含管理员），用于站长专属功能 */
export function isSiteOwnerSession(session) {
  return !!session && Number(session.sub) === OWNER_GITHUB_ID
}

function decodeTokenPayload(token) {
  try {
    const part = String(token).split('.')[0]
    if (!part) return null
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=')
    const binary = window.atob(b64)
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return null
  }
}

function readStored() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const session = JSON.parse(raw)
    if (!session || !session.token || !session.login) return null
    if (typeof session.exp === 'number' && session.exp * 1000 <= Date.now()) {
      window.localStorage.removeItem(STORAGE_KEY)
      return null
    }
    return session
  } catch {
    return null
  }
}

function writeStored(session) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(session))
  } catch {
    /* 隐身模式写不了就算了 */
  }
  notifySession()
}

/* 登录状态变化通知（导航栏里的站长入口靠它刷新） */
const sessionListeners = new Set()

export function subscribeSession(listener) {
  sessionListeners.add(listener)
  return () => sessionListeners.delete(listener)
}

function notifySession() {
  for (const listener of sessionListeners) {
    try {
      listener()
    } catch {
      /* 单个订阅者出错不影响其他 */
    }
  }
}

export function getSession() {
  return readStored()
}

export function clearSession() {
  try {
    window.localStorage.removeItem(STORAGE_KEY)
  } catch {
    /* ignore */
  }
  notifySession()
}

export function loginUrl(returnHash = '#/guestbook') {
  const returnTo = `${window.location.origin}${window.location.pathname}${returnHash}`
  return `${AUTH_BASE}/auth/github/start?return=${encodeURIComponent(returnTo)}`
}

export function authErrorMessage(code) {
  if (code === 'cancelled') return '已取消 GitHub 授权。'
  if (code === 'expired') return '登录已失效，请重新用 GitHub 登录。'
  if (code === 'not_configured') return 'GitHub 登录还没配置好，请稍后再试。'
  return 'GitHub 登录没有成功，请再试一次。'
}

/* 读取登录回调带回的参数（只处理一次），保存会话并清理地址栏 */
export function consumeAuthRedirect() {
  const url = new URL(window.location.href)
  const token = url.searchParams.get('gh_session')
  const error = url.searchParams.get('gh_error')
  if (!token && !error) return { session: readStored(), error: '' }

  let session = readStored()
  let errorCode = error || ''
  if (token) {
    const payload = decodeTokenPayload(token)
    if (payload && payload.login && payload.sub && payload.exp) {
      session = {
        token,
        sub: payload.sub,
        login: payload.login,
        avatar: payload.avatar || '',
        owner: payload.owner === true,
        exp: payload.exp,
      }
      writeStored(session)
    } else {
      errorCode = errorCode || 'failed'
    }
  }

  url.searchParams.delete('gh_session')
  url.searchParams.delete('gh_error')
  const query = url.searchParams.toString()
  window.history.replaceState(null, '', `${url.pathname}${query ? `?${query}` : ''}${url.hash}`)
  return { session, error: errorCode }
}
