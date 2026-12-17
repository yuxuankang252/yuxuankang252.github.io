import { useCallback, useEffect, useRef, useState } from 'react'
import { IconArrowRight, IconArrowUpRight, IconGithub, IconHeart, IconTrash } from '../components/Icons.jsx'
import { authErrorMessage, clearSession, consumeAuthRedirect, getSession, isOwnerSession, loginUrl, OWNER_GITHUB_ID } from '../lib/auth.js'
import { LIMITS, addReply, deleteMessage, deleteReply, describeError, fetchAdmins, fetchMessages, postMessage, toggleLike } from '../lib/guestbook.js'

const LAST_KEY = 'coco:guestbook:last'
const COOLDOWN_MS = 20_000

const TONES = [
  'from-indigo-500 to-violet-500',
  'from-sky-500 to-cyan-400',
  'from-fuchsia-500 to-pink-500',
  'from-amber-500 to-orange-400',
  'from-emerald-500 to-teal-400',
  'from-rose-500 to-red-400',
]

function readLS(key) {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeLS(key, value) {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    /* 隐身模式写不了就算了，不影响发送 */
  }
}

function toneOf(name) {
  let hash = 0
  for (let i = 0; i < name.length; i += 1) hash = (hash * 31 + name.charCodeAt(i)) >>> 0
  return TONES[hash % TONES.length]
}

/* 署名规则：站长显示「Coco」，其他人显示 @GitHub 用户名；
   管理员账号会在署名旁额外显示「管理员」徽章。只影响展示，权限判断仍在服务端。 */
const OWNER_LOGIN = 'yuxuankang252'

function isSiteOwnerAccount(login, githubId) {
  const id = Number(githubId)
  const sameId = Number.isSafeInteger(id) && id > 0
  return (sameId && id === OWNER_GITHUB_ID) || String(login || '').toLowerCase() === OWNER_LOGIN
}

function isAdminAccount(login, githubId, admins) {
  if (!login || isSiteOwnerAccount(login, githubId)) return false
  const id = Number(githubId)
  const sameId = Number.isSafeInteger(id) && id > 0
  return (
    (sameId && admins.some((a) => a.id === id)) ||
    admins.some((a) => a.login && a.login.toLowerCase() === String(login).toLowerCase())
  )
}

function displayName(login, githubId) {
  if (!login) return ''
  return isSiteOwnerAccount(login, githubId) ? 'Coco' : `@${login}`
}

function initialOf(login, label) {
  if (login) return login.slice(0, 1).toUpperCase()
  return (label || '?').slice(0, 1).toUpperCase()
}

/* GitHub 头像地址：优先按数字 id 拼（用户名改名也不失效），退而用用户名 */
function avatarUrl(githubId, login) {
  const id = Number(githubId)
  if (Number.isSafeInteger(id) && id > 0) return `https://avatars.githubusercontent.com/u/${id}?v=4&s=96`
  if (login) return `https://github.com/${encodeURIComponent(login)}.png?size=96`
  return ''
}

/* 头像：有 GitHub 头像就显示真实头像，加载失败或没有 GitHub 归属时退回首字母渐变圆 */
function Avatar({ src, githubId, login, label, className = '' }) {
  const url = src || avatarUrl(githubId, login)
  const [failed, setFailed] = useState(false)

  if (!url || failed) {
    return (
      <span
        aria-hidden="true"
        className={`grid h-9 w-9 shrink-0 place-items-center rounded-full bg-gradient-to-br text-[13px] font-semibold text-white ${toneOf(login || label || '?')} ${className}`}
      >
        {initialOf(login, label)}
      </span>
    )
  }

  return (
    <img
      src={url}
      alt=""
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={`h-9 w-9 shrink-0 rounded-full bg-zinc-200 object-cover ring-1 ring-black/5 dark:bg-zinc-700 dark:ring-white/10 ${className}`}
    />
  )
}

function timeAgo(iso) {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return ''
  const sec = Math.max(0, (Date.now() - then) / 1000)
  if (sec < 60) return '刚刚'
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`
  if (sec < 86400) return `${Math.floor(sec / 3600)} 小时前`
  if (sec < 86400 * 30) return `${Math.floor(sec / 86400)} 天前`
  const d = new Date(then)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function fullTime(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleString('zh-CN', { hour12: false })
}

function MessageCard({ message, index, isOwner, session, admins, onUpdated, onDeleted }) {
  const nickname = message.nickname || '匿名'
  const githubLogin = message.github_login || ''
  const shownName = displayName(githubLogin, message.github_id) || nickname
  const isAdminAuthor = isAdminAccount(githubLogin, message.github_id, admins || [])
  const replies = Array.isArray(message.replies) ? message.replies : []

  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [replyError, setReplyError] = useState('')

  const [liking, setLiking] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmingReplyDelete, setConfirmingReplyDelete] = useState(null)
  const [deletingReply, setDeletingReply] = useState(null)
  const [actionError, setActionError] = useState('')

  const myLogin = session?.login || ''
  const myIsSiteOwner = isSiteOwnerAccount(myLogin, session?.sub)
  const myIsAdmin = isAdminAccount(myLogin, session?.sub, admins || [])
  const likedBy = Array.isArray(message.liked_by) ? message.liked_by : []
  const liked = !!myLogin && likedBy.includes(myLogin)
  const isAuthor = !!myLogin && !!githubLogin && githubLogin.toLowerCase() === myLogin.toLowerCase()
  const canDelete = isOwner || isAuthor

  const startReply = () => {
    setDraft('')
    setReplyError('')
    setActionError('')
    setConfirmingDelete(false)
    setConfirmingReplyDelete(null)
    setEditing(true)
  }

  const cancelEdit = () => {
    setEditing(false)
    setReplyError('')
  }

  const reportActionError = (error) => {
    const cause = error.cause || error
    const raw = `${cause.code || ''} ${cause.message || ''}`
    if (raw.includes('guestbook_auth_required')) {
      setActionError('登录已失效，请刷新页面重新用 GitHub 登录。')
    } else {
      setActionError(describeError(cause))
    }
  }

  const handleReplySubmit = async (event) => {
    event.preventDefault()
    if (saving) return
    const text = draft.trim()
    if (!text) return setReplyError('回复内容不能为空。')
    if (text.length > LIMITS.reply) return setReplyError(`回复最多 ${LIMITS.reply} 个字。`)

    setSaving(true)
    setReplyError('')
    try {
      const created = await addReply({ id: message.id, content: text })
      if (created) onUpdated?.({ ...message, replies: [...replies, created] })
      setDraft('')
      setEditing(false)
    } catch (error) {
      const cause = error.cause || error
      const raw = `${cause.code || ''} ${cause.message || ''}`
      if (raw.includes('guestbook_auth_required')) {
        setReplyError('登录已失效，请刷新页面重新用 GitHub 登录。')
      } else {
        setReplyError(describeError(cause))
      }
    } finally {
      setSaving(false)
    }
  }

  const handleReplyDelete = async (replyId) => {
    if (deletingReply) return
    setDeletingReply(replyId)
    setActionError('')
    try {
      await deleteReply({ replyId })
      onUpdated?.({ ...message, replies: replies.filter((r) => r.id !== replyId) })
      setConfirmingReplyDelete(null)
    } catch (error) {
      reportActionError(error)
      setConfirmingReplyDelete(null)
    } finally {
      setDeletingReply(null)
    }
  }

  const handleLike = async () => {
    if (!session || liking) return
    setLiking(true)
    setActionError('')
    try {
      const result = await toggleLike({ id: message.id })
      if (result) onUpdated?.({ ...message, liked_by: result.liked_by })
    } catch (error) {
      reportActionError(error)
    } finally {
      setLiking(false)
    }
  }

  const handleDelete = async () => {
    if (deleting) return
    setDeleting(true)
    setActionError('')
    try {
      await deleteMessage({ id: message.id })
      onDeleted?.(message.id)
    } catch (error) {
      reportActionError(error)
      setDeleting(false)
      setConfirmingDelete(false)
    }
  }

  const likeClass = liked
    ? 'border-rose-400/50 bg-rose-500/10 text-rose-500 dark:border-rose-400/30 dark:text-rose-300'
    : session
      ? 'border-black/10 text-zinc-500 hover:border-rose-300 hover:text-rose-500 dark:border-white/12 dark:text-zinc-400 dark:hover:border-rose-400/40 dark:hover:text-rose-300'
      : 'border-black/10 text-zinc-400 opacity-60 dark:border-white/10 dark:text-zinc-500'

  return (
    <article
      className="gb-item rounded-2xl border border-black/8 bg-white/70 p-5 backdrop-blur transition duration-300 hover:-translate-y-0.5 hover:border-black/15 hover:shadow-soft sm:p-6 dark:border-white/10 dark:bg-white/[0.04] dark:hover:border-white/20"
      style={{ animationDelay: `${Math.min(index, 6) * 45}ms` }}
    >
      <div className="flex items-center gap-3">
        <Avatar githubId={message.github_id} login={githubLogin} label={nickname} />
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-sm font-medium">
            <span className="truncate" title={githubLogin ? `@${githubLogin}` : nickname}>
              {shownName}
            </span>
            {isAdminAuthor && (
              <span className="inline-flex shrink-0 items-center rounded-full bg-indigo-500/10 px-2 py-0.5 text-[10.5px] font-medium text-indigo-600 dark:text-indigo-300">
                管理员
              </span>
            )}
            {githubLogin && (
              <a
                href={`https://github.com/${encodeURIComponent(githubLogin)}`}
                target="_blank"
                rel="noreferrer"
                title={`通过 GitHub 登录 · @${githubLogin}`}
                className="inline-flex shrink-0 text-zinc-400 transition hover:text-ink dark:text-zinc-500 dark:hover:text-white"
              >
                <IconGithub className="h-3.5 w-3.5" />
              </a>
            )}
          </p>
          <p className="font-mono text-[11px] text-zinc-400 dark:text-zinc-500" title={fullTime(message.created_at)}>
            {timeAgo(message.created_at)}
          </p>
        </div>
      </div>

      <p className="mt-3 whitespace-pre-wrap break-words text-[15px] leading-[1.85] text-zinc-700 dark:text-zinc-300">
        {message.content}
      </p>

      {replies.length > 0 && (
        <div className="mt-4 space-y-2.5">
          {replies.map((reply) => {
            const replyLogin = reply.author_login || ''
            const replyIsOwner = !replyLogin || isSiteOwnerAccount(replyLogin, reply.author_id)
            const replyIsAdmin = !replyIsOwner && isAdminAccount(replyLogin, reply.author_id, admins || [])
            const replyName = replyIsOwner ? 'Coco' : displayName(replyLogin, reply.author_id)
            return (
            <div
              key={reply.id}
              className="rounded-xl border-l-2 border-indigo-500 bg-indigo-500/[0.06] px-4 py-3 dark:bg-indigo-400/[0.08]"
            >
              <p className="flex items-baseline justify-between gap-3 text-[11px] font-semibold tracking-[0.12em] text-indigo-500 dark:text-indigo-300">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate">{replyName} 的回复</span>
                  {replyIsAdmin && (
                    <span className="inline-flex shrink-0 items-center rounded-full bg-indigo-500/10 px-2 py-0.5 text-[10px] font-medium tracking-normal text-indigo-600 dark:bg-indigo-400/15 dark:text-indigo-300">
                      管理员
                    </span>
                  )}
                </span>
                {reply.created_at && (
                  <span
                    className="font-mono text-[10.5px] font-normal tracking-normal text-indigo-400/80 dark:text-indigo-300/60"
                    title={fullTime(reply.created_at)}
                  >
                    {timeAgo(reply.created_at)}
                  </span>
                )}
              </p>
              <p className="mt-1.5 whitespace-pre-wrap break-words text-[14.5px] leading-[1.8] text-zinc-700 dark:text-zinc-300">
                {reply.content}
              </p>
              {isOwner &&
                (confirmingReplyDelete === reply.id ? (
                  <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[12px]">
                    <span className="text-zinc-500 dark:text-zinc-400">确定删除这条回复？</span>
                    <button
                      type="button"
                      onClick={() => handleReplyDelete(reply.id)}
                      disabled={deletingReply === reply.id}
                      className="rounded-full bg-rose-500 px-3 py-1 font-medium text-white transition hover:bg-rose-600 disabled:opacity-50"
                    >
                      {deletingReply === reply.id ? '删除中…' : '确认删除'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmingReplyDelete(null)
                        setActionError('')
                      }}
                      disabled={deletingReply === reply.id}
                      className="rounded-full px-2.5 py-1 text-zinc-500 transition hover:bg-black/5 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-white/10"
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmingReplyDelete(reply.id)
                      setActionError('')
                    }}
                    className="mt-2 inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11.5px] text-zinc-400 transition hover:bg-rose-500/[0.08] hover:text-rose-500 dark:text-zinc-500 dark:hover:text-rose-300"
                  >
                    <IconTrash className="h-3 w-3" />
                    删除回复
                  </button>
                ))}
            </div>
            )
          })}
        </div>
      )}

      {editing && (
        <form
          onSubmit={handleReplySubmit}
          noValidate
          className="mt-4 rounded-xl border border-indigo-500/30 bg-indigo-500/[0.05] p-3.5 dark:border-indigo-400/25 dark:bg-indigo-400/[0.06]"
        >
          <label className="block">
            <span className="flex items-baseline justify-between text-[11px] font-semibold tracking-[0.12em] text-indigo-500 dark:text-indigo-300">
              以 {myIsSiteOwner ? 'Coco' : myIsAdmin ? `@${myLogin}（管理员）` : `@${myLogin}`} 身份回复
              <span className="font-mono text-[10.5px] font-normal tracking-normal text-zinc-400 dark:text-zinc-500">
                {draft.length}/{LIMITS.reply}
              </span>
            </span>
            <textarea
              name="reply"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={3}
              maxLength={LIMITS.reply}
              autoFocus
              placeholder="写点回复……"
              className="mt-1.5 w-full resize-y rounded-lg border border-black/10 bg-white/85 px-3 py-2.5 text-[14.5px] leading-[1.75] outline-none transition placeholder:text-zinc-400 focus:border-indigo-400 focus:ring-4 focus:ring-indigo-500/10 dark:border-white/12 dark:bg-white/[0.05] dark:placeholder:text-zinc-500"
            />
          </label>
          <div className="mt-2.5 flex items-center justify-between gap-3">
            <p aria-live="polite" className={`min-h-[1.1rem] text-[12px] ${replyError ? 'text-rose-500' : 'text-zinc-400 dark:text-zinc-500'}`}>
              {replyError}
            </p>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={cancelEdit}
                disabled={saving}
                className="rounded-full px-3 py-1.5 text-[12.5px] text-zinc-500 transition hover:bg-black/5 hover:text-zinc-700 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-zinc-200"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-full bg-ink px-4 py-1.5 text-[12.5px] font-medium text-white transition hover:shadow-md disabled:opacity-50 dark:bg-white dark:text-ink"
              >
                {saving ? '发送中…' : '发送回复'}
              </button>
            </div>
          </div>
        </form>
      )}

      <div className="mt-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <button
          type="button"
          onClick={handleLike}
          disabled={!session || liking}
          aria-pressed={liked}
          aria-label={liked ? '取消点赞' : '点赞'}
          title={session ? (liked ? '取消点赞' : '点赞') : '用 GitHub 登录后可点赞'}
          className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12px] font-medium transition ${likeClass}`}
        >
          <IconHeart className={`h-3.5 w-3.5 ${liking ? 'animate-pulse' : ''}`} filled={liked} />
          <span>{likedBy.length > 0 ? likedBy.length : '赞'}</span>
        </button>

        {!editing &&
          (confirmingDelete ? (
            <div className="flex items-center gap-2 text-[12px]">
              <span className="text-zinc-500 dark:text-zinc-400">确定删除这条留言？</span>
              <button
                type="button"
                onClick={handleDelete}
                disabled={deleting}
                className="rounded-full bg-rose-500 px-3 py-1.5 font-medium text-white transition hover:bg-rose-600 disabled:opacity-50"
              >
                {deleting ? '删除中…' : '确认删除'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmingDelete(false)
                  setActionError('')
                }}
                disabled={deleting}
                className="rounded-full px-2.5 py-1.5 text-zinc-500 transition hover:bg-black/5 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-white/10"
              >
                取消
              </button>
            </div>
          ) : (
            (isOwner || canDelete) && (
              <div className="flex items-center gap-1.5">
                {isOwner && (
                  <button
                    type="button"
                    onClick={startReply}
                    className="rounded-full border border-black/10 px-3 py-1.5 text-[12px] font-medium text-indigo-600 transition hover:border-indigo-300 hover:bg-indigo-500/[0.06] dark:border-white/15 dark:text-indigo-300 dark:hover:border-indigo-400/40"
                  >
                    {replies.length > 0 ? '再回复一条' : '回复'}
                  </button>
                )}
                {canDelete && (
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmingDelete(true)
                      setActionError('')
                    }}
                    className="inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-[12px] text-zinc-400 transition hover:bg-rose-500/[0.08] hover:text-rose-500 dark:text-zinc-500 dark:hover:text-rose-300"
                  >
                    <IconTrash className="h-3.5 w-3.5" />
                    删除
                  </button>
                )}
              </div>
            )
          ))}
      </div>

      {actionError && (
        <p role="alert" className="mt-2 text-[12px] text-rose-500">
          {actionError}
        </p>
      )}
    </article>
  )
}

function Skeleton() {
  return (
    <div className="space-y-4" aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <div key={i} className="animate-pulse rounded-2xl border border-black/8 bg-white/60 p-6 dark:border-white/10 dark:bg-white/[0.04]">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-full bg-black/[0.07] dark:bg-white/10" />
            <div className="space-y-2">
              <div className="h-3 w-24 rounded bg-black/[0.07] dark:bg-white/10" />
              <div className="h-2.5 w-16 rounded bg-black/[0.05] dark:bg-white/[0.07]" />
            </div>
          </div>
          <div className="mt-5 h-3 w-11/12 rounded bg-black/[0.06] dark:bg-white/[0.08]" />
          <div className="mt-2.5 h-3 w-3/5 rounded bg-black/[0.06] dark:bg-white/[0.08]" />
        </div>
      ))}
    </div>
  )
}

export default function Guestbook() {
  const [rows, setRows] = useState([])
  const [hasMore, setHasMore] = useState(false)
  const [page, setPage] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [loadingMore, setLoadingMore] = useState(false)

  const [session, setSession] = useState(() => getSession())
  const [authError, setAuthError] = useState('')
  const [admins, setAdmins] = useState([])

  const [content, setContent] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState('')
  const [notice, setNotice] = useState('')
  const [cooldown, setCooldown] = useState(0)

  const noticeTimer = useRef(0)
  const listRef = useRef(null)

  const load = useCallback(async (targetPage) => {
    if (targetPage === 0) {
      setLoading(true)
      setLoadError('')
    } else {
      setLoadingMore(true)
    }
    try {
      const { rows: next, hasMore: more } = await fetchMessages({ page: targetPage })
      setHasMore(more)
      setPage(targetPage)
      setRows((prev) => {
        if (targetPage === 0) return next
        const seen = new Set(prev.map((r) => r.id))
        return [...prev, ...next.filter((r) => !seen.has(r.id))]
      })
    } catch (error) {
      if (targetPage === 0) setLoadError(describeError(error.cause || error))
    } finally {
      setLoading(false)
      setLoadingMore(false)
    }
  }, [])

  useEffect(() => {
    load(0)
  }, [load])

  /* 管理员名单：决定是否显示回复/删除按钮与留言署名（权限校验在服务端） */
  useEffect(() => {
    let alive = true
    fetchAdmins().then((list) => {
      if (alive) setAdmins(list)
    })
    return () => {
      alive = false
    }
  }, [])

  /* 处理 GitHub 回调：把 ?gh_session= 存起来并清掉地址栏参数 */
  useEffect(() => {
    const result = consumeAuthRedirect()
    if (result.session) setSession(result.session)
    if (result.error) setAuthError(result.error)
  }, [])

  useEffect(() => {
    const tick = () => {
      const last = Number(readLS(LAST_KEY) || 0)
      const left = Math.ceil((last + COOLDOWN_MS - Date.now()) / 1000)
      setCooldown(left > 0 ? left : 0)
    }
    tick()
    const id = window.setInterval(tick, 1000)
    return () => window.clearInterval(id)
  }, [])

  useEffect(() => () => window.clearTimeout(noticeTimer.current), [])

  const flash = (text) => {
    setNotice(text)
    window.clearTimeout(noticeTimer.current)
    noticeTimer.current = window.setTimeout(() => setNotice(''), 3500)
  }

  const handleLogout = () => {
    clearSession()
    setSession(null)
    setAuthError('')
    setFormError('')
    setNotice('')
  }

  const handleSubmit = async (event) => {
    event.preventDefault()
    if (submitting) return
    if (!session) {
      setAuthError('expired')
      return
    }
    setFormError('')

    const body = content.trim()
    if (!body) return setFormError('留言内容不能为空。')
    if (body.length > LIMITS.content) return setFormError(`留言最多 ${LIMITS.content} 个字。`)
    if (cooldown > 0) return setFormError(`刚发过一条，${cooldown} 秒后再来～`)

    setSubmitting(true)
    try {
      const created = await postMessage({ content: body })
      writeLS(LAST_KEY, String(Date.now()))
      setCooldown(Math.ceil(COOLDOWN_MS / 1000))
      if (created) {
        setRows((prev) => [created, ...prev.filter((r) => r.id !== created.id)])
      }
      setContent('')
      flash('留言已发布，谢谢你的话～')
      listRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    } catch (error) {
      const cause = error.cause || error
      const raw = `${cause.code || ''} ${cause.message || ''}`
      if (raw.includes('guestbook_auth_required')) {
        clearSession()
        setSession(null)
        setAuthError('expired')
      } else {
        setFormError(describeError(cause))
      }
    } finally {
      setSubmitting(false)
    }
  }

  const canLoadMore = hasMore && !loading && !loadError
  const owner =
    isOwnerSession(session) ||
    (!!session &&
      (admins.some((a) => a.id === Number(session.sub)) ||
        admins.some((a) => a.login && a.login.toLowerCase() === String(session.login || '').toLowerCase())))
  const isSiteOwner = Number(session?.sub) === OWNER_GITHUB_ID

  const handleReplied = useCallback((updated) => {
    if (!updated?.id) return
    setRows((prev) => prev.map((row) => (row.id === updated.id ? { ...row, ...updated } : row)))
  }, [])

  const handleDeleted = useCallback((id) => {
    setRows((prev) => prev.filter((row) => row.id !== id))
  }, [])

  return (
    <main className="relative px-5 pb-24 pt-28 sm:px-8 sm:pt-36">
      <div className="pointer-events-none absolute inset-0 -z-10 overflow-hidden">
        <div className="grid-bg absolute inset-0" />
        <div className="blob -left-24 -top-16 h-72 w-72 bg-indigo-400/25 dark:bg-indigo-600/20" />
        <div className="blob right-0 top-10 h-72 w-72 bg-fuchsia-400/15 dark:bg-fuchsia-600/15" />
      </div>

      <div className="mx-auto max-w-3xl">
        <header className="stagger">
          <p className="text-[11px] font-semibold uppercase tracking-[0.22em] text-indigo-500">Guestbook</p>
          <h1 className="mt-3 text-3xl font-semibold tracking-tight sm:text-[2.6rem]">留言板</h1>
          <p className="mt-4 max-w-xl text-[15px] leading-[1.85] text-zinc-600 dark:text-zinc-400">
            用 GitHub 登录后留言。提问、吐槽、纠错都欢迎，看到后会回复。
          </p>
        </header>

        {!session ? (
          <div className="stagger relative mt-9 rounded-3xl border border-black/8 bg-white/70 p-5 shadow-soft backdrop-blur sm:p-7 dark:border-white/10 dark:bg-white/[0.04]">
            <div className="flex flex-col items-center px-2 py-6 text-center sm:py-8">
              <span className="grid h-12 w-12 place-items-center rounded-2xl bg-ink text-white shadow-lg shadow-ink/15 dark:bg-white dark:text-ink">
                <IconGithub className="h-6 w-6" />
              </span>
              <p className="mt-4 text-[15px] font-medium">用 GitHub 登录后留言</p>
              <p className="mt-1.5 max-w-sm text-[13px] leading-[1.8] text-zinc-500 dark:text-zinc-400">
                留言会署名你的 GitHub 用户名。只读取公开的用户名和头像，不会访问仓库或邮箱。
              </p>
              {authError && (
                <p role="alert" className="mt-3 text-[12.5px] text-rose-500">
                  {authErrorMessage(authError)}
                </p>
              )}
              <a
                href={loginUrl()}
                className="mt-5 inline-flex items-center gap-2 rounded-full bg-ink px-5 py-2.5 text-sm font-medium text-white transition hover:-translate-y-0.5 hover:shadow-lg hover:shadow-ink/20 dark:bg-white dark:text-ink"
              >
                <IconGithub className="h-4 w-4" />
                使用 GitHub 登录
              </a>
              <p className="mt-4 text-[11.5px] text-zinc-400 dark:text-zinc-500">
                会跳到 GitHub 授权页，同意后自动回到这里
              </p>
            </div>
          </div>
        ) : (
          <form
            onSubmit={handleSubmit}
            noValidate
            className="stagger relative mt-9 rounded-3xl border border-black/8 bg-white/70 p-5 shadow-soft backdrop-blur sm:p-7 dark:border-white/10 dark:bg-white/[0.04]"
          >
            <div className="flex flex-col gap-4">
              <div className="flex items-center gap-3 rounded-2xl border border-black/8 bg-black/[0.025] px-3.5 py-3 dark:border-white/10 dark:bg-white/[0.03]">
                <Avatar src={session.avatar} githubId={session.sub} login={session.login} label={session.login} />
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-1.5 text-sm font-medium">
                    <span className="truncate" title={`@${session.login}`}>
                      {displayName(session.login, session.sub)}
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10.5px] font-medium text-emerald-600 dark:text-emerald-400">
                      <IconGithub className="h-3 w-3" />
                      已登录
                    </span>
                    {owner && (
                      <span className="inline-flex shrink-0 items-center rounded-full bg-indigo-500/10 px-2 py-0.5 text-[10.5px] font-medium text-indigo-600 dark:text-indigo-300">
                        {isSiteOwner ? '站长' : '管理员'}
                      </span>
                    )}
                  </p>
                  <p className="mt-0.5 text-[11.5px] text-zinc-400 dark:text-zinc-500">
                    {owner ? `你是${isSiteOwner ? '站长' : '管理员'}，可以回复和删除每条留言` : '留言将以此 GitHub 账号署名'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleLogout}
                  className="shrink-0 rounded-full px-3 py-1.5 text-[12px] text-zinc-500 transition hover:bg-black/5 hover:text-zinc-700 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-zinc-200"
                >
                  退出
                </button>
              </div>

              <label className="block">
                <span className="flex items-baseline justify-between text-xs font-medium text-zinc-500 dark:text-zinc-400">
                  留言
                  <span className={`font-mono text-[11px] font-normal ${content.length > LIMITS.content ? 'text-rose-500' : 'text-zinc-400 dark:text-zinc-500'}`}>
                    {content.length}/{LIMITS.content}
                  </span>
                </span>
                <textarea
                  name="content"
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                  rows={4}
                  maxLength={LIMITS.content}
                  placeholder="想说的话写在这里……"
                  className="mt-1.5 w-full resize-y rounded-xl border border-black/10 bg-white/80 px-3.5 py-3 text-[15px] leading-[1.75] outline-none transition placeholder:text-zinc-400 focus:border-indigo-400 focus:ring-4 focus:ring-indigo-500/10 dark:border-white/12 dark:bg-white/[0.05] dark:placeholder:text-zinc-500"
                />
              </label>
            </div>

            <div className="mt-4 flex flex-col-reverse items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
              <p
                aria-live="polite"
                className={`min-h-[1.25rem] text-[12.5px] ${
                  formError ? 'text-rose-500' : notice ? 'text-emerald-600 dark:text-emerald-400' : 'text-zinc-400 dark:text-zinc-500'
                }`}
              >
                {formError || notice || (cooldown > 0 ? `刚发过一条，${cooldown} 秒后可以再发` : '')}
              </p>

              <button
                type="submit"
                disabled={submitting || cooldown > 0}
                className="inline-flex items-center justify-center gap-2 rounded-full bg-ink px-5 py-2.5 text-sm font-medium text-white transition hover:-translate-y-0.5 hover:shadow-lg hover:shadow-ink/20 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:translate-y-0 disabled:hover:shadow-none dark:bg-white dark:text-ink"
              >
                {submitting ? '发布中…' : '发布留言'}
                {!submitting && <IconArrowRight className="h-3.5 w-3.5" />}
              </button>
            </div>
          </form>
        )}

        <section ref={listRef} className="mt-12 scroll-mt-24" aria-label="留言列表">
          <div className="mb-5 flex items-baseline justify-between">
            <h2 className="text-sm font-medium text-zinc-500 dark:text-zinc-400">留言</h2>
            <span className="font-mono text-[11px] text-zinc-400 dark:text-zinc-500">最新在前</span>
          </div>

          {loading ? (
            <Skeleton />
          ) : loadError ? (
            <div className="rounded-3xl border border-rose-200 bg-rose-50/60 px-6 py-10 text-center dark:border-rose-500/20 dark:bg-rose-500/[0.06]">
              <p className="text-[14.5px] text-rose-600 dark:text-rose-300">{loadError}</p>
              <button
                type="button"
                onClick={() => load(0)}
                className="mt-4 inline-flex items-center gap-1.5 rounded-full border border-rose-300 px-4 py-2 text-[13px] font-medium text-rose-600 transition hover:bg-rose-500/10 dark:border-rose-400/30 dark:text-rose-300"
              >
                重新加载
              </button>
            </div>
          ) : rows.length === 0 ? (
            <div className="rounded-3xl border border-dashed border-black/10 px-6 py-14 text-center dark:border-white/15">
              <p className="text-[15px] text-zinc-500 dark:text-zinc-400">还没有人留言，来抢第一个沙发吧。</p>
            </div>
          ) : (
            <div className="space-y-4">
              {rows.map((message, index) => (
                <MessageCard
                  key={message.id}
                  message={message}
                  index={index}
                  isOwner={owner}
                  session={session}
                  admins={admins}
                  onUpdated={handleReplied}
                  onDeleted={handleDeleted}
                />
              ))}
            </div>
          )}

          {canLoadMore && (
            <div className="mt-8 text-center">
              <button
                type="button"
                onClick={() => load(page + 1)}
                disabled={loadingMore}
                className="inline-flex items-center gap-1.5 rounded-full border border-black/10 bg-white/60 px-5 py-2.5 text-sm font-medium text-zinc-700 transition hover:border-black/20 hover:shadow-sm disabled:opacity-50 dark:border-white/15 dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:border-white/25"
              >
                {loadingMore ? '加载中…' : '加载更多'}
                {!loadingMore && <IconArrowUpRight className="h-3.5 w-3.5 rotate-90" />}
              </button>
            </div>
          )}
        </section>
      </div>
    </main>
  )
}
