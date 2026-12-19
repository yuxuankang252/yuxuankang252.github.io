import { useCallback, useEffect, useRef, useState } from 'react'
import { IconArrowRight, IconArrowUpRight, IconClose, IconImage, IconLock, IconTrash } from '../components/Icons.jsx'
import { authErrorMessage, clearSession, consumeAuthRedirect, getSession, isSiteOwnerSession, loginUrl } from '../lib/auth.js'
import {
  SHARE_LIMITS,
  createShare,
  deleteShare,
  describeShareError,
  fetchShares,
  shareImageUrl,
  shareThumbUrl,
} from '../lib/share.js'

const ACCEPT_TYPES = ['image/jpeg', 'image/png', 'image/webp']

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

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('图片读取失败，换一张试试'))
    img.src = src
  })
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('图片读取失败'))
    reader.readAsDataURL(blob)
  })
}

/* 把一张图按最长边上限缩绘到 canvas 并导出成 JPEG，超过体积上限就继续缩/降质 */
async function encodeJpeg(img, startSide, startQuality, maxBytes, minSide) {
  let side = startSide
  let quality = startQuality
  let blob = null
  let width = 0
  let height = 0
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight))
    width = Math.max(1, Math.round(img.naturalWidth * scale))
    height = Math.max(1, Math.round(img.naturalHeight * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('当前浏览器不支持图片处理')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, width, height)
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(img, 0, 0, width, height)
    blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality))
    if (!blob) throw new Error('图片转换失败')
    if (blob.size <= maxBytes) break
    if (attempt >= 2) side = Math.max(minSide, Math.round(side * 0.8))
    quality = Math.max(0.5, quality - 0.08)
  }
  return { blob, width, height }
}

/* 选图后同时生成两份：原图（最长边 1600、压到 600KB 内，看大图用）和小缩略图（640、约 30~80KB，列表用） */
async function prepareImage(file) {
  if (!ACCEPT_TYPES.includes(file.type)) {
    throw new Error('仅支持 JPG、PNG、WebP 图片')
  }
  if (file.size > 20 * 1024 * 1024) {
    throw new Error('单张图片不能超过 20MB')
  }

  const srcUrl = URL.createObjectURL(file)
  try {
    const img = await loadImage(srcUrl)
    const full = await encodeJpeg(img, 1600, 0.85, 600 * 1024, 640)
    if (full.blob.size > 1_100_000) {
      throw new Error('图片压缩后仍然太大，换一张小一点的吧')
    }
    const dataUrl = await blobToDataUrl(full.blob)
    const base64 = dataUrl.split(',')[1] || ''
    if (!base64) throw new Error('图片转换失败')

    const small = await encodeJpeg(img, 640, 0.8, 150 * 1024, 360)
    const thumbDataUrl = await blobToDataUrl(small.blob)
    const thumbBase64 = thumbDataUrl.split(',')[1] || ''
    if (!thumbBase64) throw new Error('图片缩略图生成失败')

    return {
      key: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      base64,
      thumbBase64,
      mime: 'image/jpeg',
      width: full.width,
      height: full.height,
      preview: dataUrl,
    }
  } finally {
    URL.revokeObjectURL(srcUrl)
  }
}

function Avatar({ githubId, login, size = 'h-8 w-8' }) {
  const [failed, setFailed] = useState(false)
  const id = Number(githubId)
  const url = Number.isSafeInteger(id) && id > 0 ? `https://avatars.githubusercontent.com/u/${id}?v=4&s=96` : ''
  if (!url || failed) {
    return (
      <span
        aria-hidden="true"
        className={`grid ${size} shrink-0 place-items-center rounded-full bg-gradient-to-br from-indigo-500 to-violet-500 text-[12px] font-semibold text-white`}
      >
        {String(login || 'C').slice(0, 1).toUpperCase()}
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
      className={`${size} shrink-0 rounded-full bg-zinc-200 object-cover ring-1 ring-black/5 dark:bg-zinc-700 dark:ring-white/10`}
    />
  )
}

function ShareImages({ images, onOpen }) {
  if (!images || images.length === 0) return null

  if (images.length === 1) {
    const img = images[0]
    const w = Number(img.width) || 1
    const h = Number(img.height) || 1
    // 朋友圈式：单图按原比例缩到最长边 220px，不再铺满整行
    const scale = Math.min(220 / w, 220 / h)
    const dw = Math.max(48, Math.round(w * scale))
    const dh = Math.max(48, Math.round(h * scale))
    return (
      <div className="mt-2">
        <button
          type="button"
          onClick={() => onOpen?.(images, 0)}
          aria-label="查看大图"
          style={{ width: dw, height: dh }}
          className="group relative block overflow-hidden rounded-md bg-black/[0.04] dark:bg-white/[0.06]"
        >
          <img
            src={img.thumbUrl || img.url}
            alt=""
            width={dw}
            height={dh}
            loading="lazy"
            decoding="async"
            className="h-full w-full object-cover transition duration-300 group-hover:brightness-95"
          />
        </button>
      </div>
    )
  }

  // 2/4 张两列、3 张三列；整体最宽 300px，接近手机朋友圈的九宫格比例
  const cols = images.length === 3 ? 'grid-cols-3' : 'grid-cols-2'
  return (
    <div className={`mt-2 grid max-w-[300px] ${cols} gap-1.5`}>
      {images.map((img, i) => (
        <button
          key={img.id}
          type="button"
          onClick={() => onOpen?.(images, i)}
          aria-label="查看大图"
          className="group relative block aspect-square overflow-hidden rounded-md bg-black/[0.04] dark:bg-white/[0.06]"
        >
          <img
            src={img.thumbUrl || img.url}
            alt=""
            loading="lazy"
            decoding="async"
            className="h-full w-full object-cover transition duration-300 group-hover:brightness-95"
          />
        </button>
      ))}
    </div>
  )
}

function ShareCard({ share, isOwner, onDeleted, onOpenImage }) {
  const images = Array.isArray(share.images) ? share.images : []
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [actionError, setActionError] = useState('')

  const handleDelete = async () => {
    if (deleting) return
    setDeleting(true)
    setActionError('')
    try {
      await deleteShare({ id: share.id })
      onDeleted?.(share.id)
    } catch (error) {
      const cause = error.cause || error
      setActionError(describeShareError(cause))
      setDeleting(false)
      setConfirmingDelete(false)
    }
  }

  return (
    <article className="gb-item px-4 py-4 sm:px-5 sm:py-5">
      <div className="flex gap-3">
        <Avatar githubId={share.author_id} login={share.author_login} size="h-10 w-10" />
        <div className="min-w-0 flex-1">
          <p className="text-[15px] font-semibold leading-5 text-[#576b95] dark:text-indigo-300">Coco</p>
          {share.caption && (
            <p className="mt-1 whitespace-pre-wrap break-words text-[15px] leading-[1.75] text-zinc-800 dark:text-zinc-200">
              {share.caption}
            </p>
          )}

          <ShareImages images={images} onOpen={onOpenImage} />

          <div className="mt-2.5 flex min-h-[22px] flex-wrap items-center gap-x-3 gap-y-1">
            <span className="font-mono text-[11px] text-zinc-400 dark:text-zinc-500" title={fullTime(share.created_at)}>
              {timeAgo(share.created_at)}
            </span>
            {isOwner &&
              (confirmingDelete ? (
                <span className="flex items-center gap-1.5 text-[12px]">
                  <button
                    type="button"
                    onClick={handleDelete}
                    disabled={deleting}
                    className="rounded-full bg-rose-500 px-3 py-1 font-medium text-white transition hover:bg-rose-600 disabled:opacity-50"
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
                    className="rounded-full px-2.5 py-1 text-zinc-500 transition hover:bg-black/5 disabled:opacity-50 dark:text-zinc-400 dark:hover:bg-white/10"
                  >
                    取消
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setConfirmingDelete(true)
                    setActionError('')
                  }}
                  className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[12px] text-zinc-400 transition hover:bg-rose-500/[0.08] hover:text-rose-500 dark:text-zinc-500 dark:hover:text-rose-300"
                >
                  <IconTrash className="h-3.5 w-3.5" />
                  删除
                </button>
              ))}
            {actionError && (
              <p role="alert" className="text-[12px] text-rose-500">
                {actionError}
              </p>
            )}
          </div>
        </div>
      </div>
    </article>
  )
}

function ShareComposer({ onCreated, onSessionExpired, onClose }) {
  const [caption, setCaption] = useState('')
  const [images, setImages] = useState([])
  const [processing, setProcessing] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const fileRef = useRef(null)

  const handleFiles = async (event) => {
    const files = Array.from(event.target.files || [])
    event.target.value = ''
    if (files.length === 0) return

    const slots = SHARE_LIMITS.images - images.length
    if (slots <= 0) {
      setError(`最多放 ${SHARE_LIMITS.images} 张图片，先删掉几张再选。`)
      return
    }
    const picked = files.slice(0, slots)
    setError(files.length > slots ? `最多 ${SHARE_LIMITS.images} 张图片，已选前 ${slots} 张。` : '')
    setProcessing(true)
    try {
      const prepared = []
      for (const file of picked) {
        try {
          prepared.push(await prepareImage(file))
        } catch (err) {
          setError(err.message || '有一张图片处理失败')
        }
      }
      if (prepared.length > 0) {
        setImages((prev) => [...prev, ...prepared].slice(0, SHARE_LIMITS.images))
      }
    } finally {
      setProcessing(false)
    }
  }

  const removeImage = (key) => {
    setImages((prev) => prev.filter((img) => img.key !== key))
  }

  const handleSubmit = async (event) => {
    event.preventDefault()
    if (submitting || processing) return
    setError('')

    const text = caption.trim()
    if (images.length === 0) return setError('至少选择一张图片。')
    if (text.length > SHARE_LIMITS.caption) return setError(`说明最多 ${SHARE_LIMITS.caption} 个字。`)

    setSubmitting(true)
    try {
      const created = await createShare({ caption: text, images })
      if (created) {
        onCreated?.({
          ...created,
          images: (created.images || []).map((img) => ({
            ...img,
            url: shareImageUrl(img.id),
            thumbUrl: shareThumbUrl(img.id),
          })),
        })
      }
      setCaption('')
      setImages([])
    } catch (err) {
      const cause = err.cause || err
      const raw = `${cause.code || ''} ${cause.message || ''}`
      if (raw.includes('share_auth_required') || raw.includes('guestbook_auth_required')) {
        onSessionExpired?.()
        setError('登录已失效，请重新用站长 GitHub 账号登录。')
      } else {
        setError(describeShareError(cause))
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <form
      onSubmit={handleSubmit}
      noValidate
      className="stagger relative mt-8 rounded-3xl border border-indigo-500/25 bg-white/75 p-5 shadow-soft backdrop-blur sm:p-6 dark:border-indigo-400/20 dark:bg-white/[0.05]"
    >
      <div className="flex items-center justify-between gap-3">
        <p className="flex items-center gap-1.5 text-sm font-medium text-indigo-600 dark:text-indigo-300">
          <IconLock className="h-4 w-4" />
          站长发布栏
        </p>
        <button
          type="button"
          onClick={onClose}
          className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px] text-zinc-500 transition hover:bg-black/5 hover:text-zinc-700 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-zinc-200"
        >
          <IconClose className="h-3.5 w-3.5" />
          收起
        </button>
      </div>

      <label className="mt-4 block">
        <span className="flex items-baseline justify-between text-xs font-medium text-zinc-500 dark:text-zinc-400">
          说明
          <span className={`font-mono text-[11px] font-normal ${caption.length > SHARE_LIMITS.caption ? 'text-rose-500' : 'text-zinc-400 dark:text-zinc-500'}`}>
            {caption.length}/{SHARE_LIMITS.caption}
          </span>
        </span>
        <textarea
          name="caption"
          value={caption}
          onChange={(e) => setCaption(e.target.value)}
          rows={3}
          maxLength={SHARE_LIMITS.caption}
          placeholder="写点这张图片的说明……"
          className="mt-1.5 w-full resize-y rounded-xl border border-black/10 bg-white/80 px-3.5 py-3 text-[15px] leading-[1.75] outline-none transition placeholder:text-zinc-400 focus:border-indigo-400 focus:ring-4 focus:ring-indigo-500/10 dark:border-white/12 dark:bg-white/[0.05] dark:placeholder:text-zinc-500"
        />
      </label>

      <div className="mt-4">
        <div className="flex items-center justify-between gap-3">
          <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
            图片（{images.length}/{SHARE_LIMITS.images}）
          </span>
          <input
            ref={fileRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            multiple
            className="hidden"
            onChange={handleFiles}
          />
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            disabled={processing || submitting || images.length >= SHARE_LIMITS.images}
            className="inline-flex items-center gap-1.5 rounded-full border border-black/10 px-3.5 py-1.5 text-[12.5px] font-medium text-zinc-700 transition hover:border-indigo-300 hover:bg-indigo-500/[0.06] disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/15 dark:text-zinc-200 dark:hover:border-indigo-400/40"
          >
            <IconImage className="h-4 w-4" />
            {processing ? '正在处理…' : '选择图片'}
          </button>
        </div>

        {images.length > 0 && (
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {images.map((img) => (
              <div key={img.key} className="group relative overflow-hidden rounded-xl border border-black/8 bg-black/[0.03] dark:border-white/10 dark:bg-white/[0.04]">
                <img src={img.preview} alt="" className="aspect-square w-full object-cover" />
                <button
                  type="button"
                  onClick={() => removeImage(img.key)}
                  aria-label="移除这张图片"
                  className="absolute right-1.5 top-1.5 grid h-6 w-6 place-items-center rounded-full bg-black/60 text-white transition hover:bg-black/80"
                >
                  <IconClose className="h-3.5 w-3.5" />
                </button>
                <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-black/45 px-1.5 py-0.5 font-mono text-[10px] text-white/90">
                  {img.width}×{img.height}
                </span>
              </div>
            ))}
          </div>
        )}
        <p className="mt-2 text-[11.5px] text-zinc-400 dark:text-zinc-500">
          支持 JPG / PNG / WebP，最多 4 张。上传前会先在浏览器里压缩，并自动生成列表用的小缩略图。
        </p>
      </div>

      <div className="mt-4 flex flex-col-reverse items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p aria-live="polite" className={`min-h-[1.25rem] text-[12.5px] ${error ? 'text-rose-500' : 'text-zinc-400 dark:text-zinc-500'}`}>
          {error}
        </p>
        <button
          type="submit"
          disabled={submitting || processing || images.length === 0}
          className="inline-flex items-center justify-center gap-2 rounded-full bg-ink px-5 py-2.5 text-sm font-medium text-white transition hover:-translate-y-0.5 hover:shadow-lg hover:shadow-ink/20 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:translate-y-0 disabled:hover:shadow-none dark:bg-white dark:text-ink"
        >
          {submitting ? '发布中…' : '发布分享'}
          {!submitting && <IconArrowRight className="h-3.5 w-3.5" />}
        </button>
      </div>
    </form>
  )
}

function Lightbox({ state, onClose, onStep }) {
  const currentUrl = state?.images?.[state.index]?.url || ''
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    setLoaded(false)
  }, [currentUrl])

  useEffect(() => {
    const onKey = (event) => {
      if (event.key === 'Escape') onClose()
      if (event.key === 'ArrowLeft') onStep(-1)
      if (event.key === 'ArrowRight') onStep(1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, onStep])

  if (!state) return null
  const { images, index } = state
  const current = images[index]
  if (!current) return null

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="查看图片"
      onClick={onClose}
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm"
    >
      <button
        type="button"
        onClick={onClose}
        aria-label="关闭"
        className="absolute right-4 top-4 grid h-10 w-10 place-items-center rounded-full bg-white/10 text-white transition hover:bg-white/20"
      >
        <IconClose className="h-5 w-5" />
      </button>

      {images.length > 1 && (
        <>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              onStep(-1)
            }}
            aria-label="上一张"
            className="absolute left-3 top-1/2 grid h-10 w-10 -translate-y-1/2 place-items-center rounded-full bg-white/10 text-white transition hover:bg-white/20 sm:left-6"
          >
            ‹
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              onStep(1)
            }}
            aria-label="下一张"
            className="absolute right-3 top-1/2 grid h-10 w-10 -translate-y-1/2 place-items-center rounded-full bg-white/10 text-white transition hover:bg-white/20 sm:right-6"
          >
            ›
          </button>
        </>
      )}

      {!loaded && (
        <span className="pointer-events-none absolute bottom-5 left-1/2 -translate-x-1/2 rounded-full bg-black/55 px-3 py-1 font-mono text-[11px] text-white/80">
          原图加载中…
        </span>
      )}
      <img
        src={current.url}
        alt=""
        decoding="async"
        onLoad={() => setLoaded(true)}
        onClick={(e) => e.stopPropagation()}
        className={`max-h-[86vh] max-w-[92vw] rounded-xl object-contain shadow-2xl transition-opacity duration-200 ${loaded ? 'opacity-100' : 'opacity-0'}`}
      />
      {images.length > 1 && (
        <span className={`absolute left-1/2 -translate-x-1/2 rounded-full bg-black/50 px-3 py-1 font-mono text-[11px] text-white/85 ${loaded ? 'bottom-5' : 'bottom-14'}`}>
          {index + 1} / {images.length}
        </span>
      )}
    </div>
  )
}

function Skeleton() {
  return (
    <div className="overflow-hidden rounded-2xl border border-black/8 bg-white/70 dark:border-white/10 dark:bg-white/[0.04]" aria-hidden="true">
      {[0, 1].map((i) => (
        <div
          key={i}
          className={`animate-pulse px-4 py-4 sm:px-5 sm:py-5 ${i ? 'border-t border-black/[0.06] dark:border-white/[0.07]' : ''}`}
        >
          <div className="flex gap-3">
            <div className="h-10 w-10 shrink-0 rounded-full bg-black/[0.07] dark:bg-white/10" />
            <div className="flex-1 space-y-2">
              <div className="h-3.5 w-16 rounded bg-black/[0.07] dark:bg-white/10" />
              <div className="h-3 w-2/3 rounded bg-black/[0.05] dark:bg-white/[0.07]" />
              <div className="h-[132px] w-[132px] rounded-md bg-black/[0.05] dark:bg-white/[0.07]" />
            </div>
          </div>
        </div>
      ))}
    </div>
  )
}

export default function Share() {
  const [rows, setRows] = useState([])
  const [hasMore, setHasMore] = useState(false)
  const [page, setPage] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [loadingMore, setLoadingMore] = useState(false)

  const [session, setSession] = useState(() => getSession())
  const [authError, setAuthError] = useState('')
  const [ownerOpen, setOwnerOpen] = useState(false)
  const [ownerNotice, setOwnerNotice] = useState('')
  const [notice, setNotice] = useState('')
  const [lightbox, setLightbox] = useState(null)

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
      const { rows: next, hasMore: more } = await fetchShares({ page: targetPage })
      setHasMore(more)
      setPage(targetPage)
      setRows((prev) => {
        if (targetPage === 0) return next
        const seen = new Set(prev.map((r) => r.id))
        return [...prev, ...next.filter((r) => !seen.has(r.id))]
      })
    } catch (error) {
      if (targetPage === 0) setLoadError(describeShareError(error.cause || error))
    } finally {
      setLoading(false)
      setLoadingMore(false)
    }
  }, [])

  useEffect(() => {
    load(0)
  }, [load])

  useEffect(() => {
    const result = consumeAuthRedirect()
    if (result.session) setSession(result.session)
    if (result.error) setAuthError(result.error)
  }, [])

  useEffect(() => () => window.clearTimeout(noticeTimer.current), [])

  const flash = (text) => {
    setNotice(text)
    window.clearTimeout(noticeTimer.current)
    noticeTimer.current = window.setTimeout(() => setNotice(''), 3500)
  }

  const isOwner = isSiteOwnerSession(session)

  const handleOwnerEntry = () => {
    setOwnerNotice('')
    if (!session) {
      window.location.href = loginUrl('#/share')
      return
    }
    if (!isOwner) {
      setOwnerNotice(`当前登录的是 @${session.login}，只有站长账号可以发布分享。`)
      setOwnerOpen(false)
      return
    }
    setOwnerOpen((v) => !v)
  }

  const handleCreated = useCallback((created) => {
    if (!created?.id) return
    setRows((prev) => [created, ...prev.filter((r) => r.id !== created.id)])
    setOwnerOpen(false)
    flash('分享已发布')
    listRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }, [])

  const handleDeleted = useCallback((id) => {
    setRows((prev) => prev.filter((row) => row.id !== id))
  }, [])

  const handleSessionExpired = useCallback(() => {
    clearSession()
    setSession(null)
    setOwnerOpen(false)
  }, [])

  const stepLightbox = useCallback((delta) => {
    setLightbox((prev) => {
      if (!prev) return prev
      const total = prev.images.length
      if (total <= 1) return prev
      return { ...prev, index: (prev.index + delta + total) % total }
    })
  }, [])

  const closeLightbox = useCallback(() => setLightbox(null), [])

  const canLoadMore = hasMore && !loading && !loadError

  return (
    <main className="relative px-5 pb-24 pt-28 sm:px-8 sm:pt-36">
      <div className="pointer-events-none absolute inset-0 -z-10 overflow-hidden">
        <div className="grid-bg absolute inset-0" />
        <div className="blob -left-24 -top-16 h-72 w-72 bg-fuchsia-400/20 dark:bg-fuchsia-600/15" />
        <div className="blob right-0 top-10 h-72 w-72 bg-indigo-400/20 dark:bg-indigo-600/15" />
      </div>

      <div className="mx-auto max-w-2xl">
        <header className="stagger flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.22em] text-indigo-500">Share</p>
            <h1 className="mt-3 text-3xl font-semibold tracking-tight sm:text-[2.6rem]">分享</h1>
            <p className="mt-4 max-w-xl text-[15px] leading-[1.85] text-zinc-600 dark:text-zinc-400">
              一些照片、截图和随手记。看到什么有意思的就发在这里。
            </p>
          </div>
          <button
            type="button"
            onClick={handleOwnerEntry}
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3.5 py-2 text-[12.5px] font-medium transition ${
              isOwner && ownerOpen
                ? 'border-indigo-400 bg-indigo-500/10 text-indigo-600 dark:border-indigo-400/40 dark:text-indigo-300'
                : 'border-black/10 bg-white/60 text-zinc-600 hover:border-indigo-300 hover:text-indigo-600 dark:border-white/15 dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:border-indigo-400/40 dark:hover:text-indigo-300'
            }`}
          >
            {isOwner && ownerOpen ? <IconClose className="h-3.5 w-3.5" /> : <IconLock className="h-3.5 w-3.5" />}
            {isOwner && ownerOpen ? '收起发布栏' : '站长入口'}
          </button>
        </header>

        {authError && (
          <p role="alert" className="mt-4 text-[12.5px] text-rose-500">
            {authErrorMessage(authError)}
          </p>
        )}

        {ownerNotice && (
          <p role="status" className="mt-4 rounded-2xl border border-amber-500/25 bg-amber-500/[0.08] px-4 py-3 text-[13px] text-amber-700 dark:text-amber-300">
            {ownerNotice}
            <a href="#/guestbook" className="ml-1 underline underline-offset-2">
              去留言板切换账号
            </a>
          </p>
        )}

        {isOwner && ownerOpen && (
          <ShareComposer onCreated={handleCreated} onSessionExpired={handleSessionExpired} onClose={() => setOwnerOpen(false)} />
        )}

        <section ref={listRef} className="mt-10 scroll-mt-24" aria-label="分享列表">
          <div className="mb-5 flex items-baseline justify-between">
            <h2 className="text-sm font-medium text-zinc-500 dark:text-zinc-400">最新分享</h2>
            <span className="flex items-center gap-3 font-mono text-[11px] text-zinc-400 dark:text-zinc-500">
              {notice && <span className="font-sans text-emerald-600 dark:text-emerald-400">{notice}</span>}
              最新在前
            </span>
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
              <span className="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-indigo-500/10 text-indigo-500 dark:text-indigo-300">
                <IconImage className="h-6 w-6" />
              </span>
              <p className="mt-3 text-[15px] text-zinc-500 dark:text-zinc-400">还没有分享，过段时间再来看看。</p>
            </div>
          ) : (
            <div className="overflow-hidden rounded-2xl border border-black/8 bg-white/70 shadow-soft backdrop-blur dark:border-white/10 dark:bg-white/[0.04]">
              <div className="divide-y divide-black/[0.06] dark:divide-white/[0.07]">
                {rows.map((share) => (
                  <ShareCard
                    key={share.id}
                    share={share}
                    isOwner={isOwner}
                    onDeleted={handleDeleted}
                    onOpenImage={(images, idx) => setLightbox({ images, index: idx })}
                  />
                ))}
              </div>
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

      <Lightbox state={lightbox} onClose={closeLightbox} onStep={stepLightbox} />
    </main>
  )
}
