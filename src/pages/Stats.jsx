import { useCallback, useEffect, useState } from 'react'
import {
  authErrorMessage,
  clearSession,
  consumeAuthRedirect,
  getSession,
  isSiteOwnerSession,
  loginUrl,
} from '../lib/auth.js'
import { findPost } from '../lib/posts.js'
import { describeStatsError, fetchStatsSummary, STATS_RANGES, statsPageLabel } from '../lib/stats.js'
import { IconChart, IconEye, IconGithub, IconLock, IconRefresh, IconUsers } from '../components/Icons.jsx'

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const fmtNum = (n) => Number(n || 0).toLocaleString('zh-CN')

function dayOf(dayStr) {
  const [y, m, d] = String(dayStr || '').split('-').map(Number)
  if (!y || !m || !d) return null
  return new Date(Date.UTC(y, m - 1, d))
}

function dayLabel(dayStr, today) {
  const dt = dayOf(dayStr)
  const wd = dt ? WEEKDAYS[dt.getUTCDay()] : ''
  const md = String(dayStr || '').slice(5)
  if (dayStr === today) return `今天 ${md} ${wd}`
  return `${md} ${wd}`
}

function deltaText(cur, prev) {
  const diff = Number(cur || 0) - Number(prev || 0)
  if (diff === 0) return '与昨日持平'
  return diff > 0 ? `较昨日 +${diff}` : `较昨日 ${diff}`
}

/* y 轴步长：取 1/2/3/4/5/6/8/10 × 10^k，保证 4 条刻度线都是整数 */
function niceStep(v) {
  if (v <= 1) return 1
  const mag = 10 ** Math.floor(Math.log10(v))
  for (const m of [1, 2, 3, 4, 5, 6, 8, 10]) {
    const s = m * mag
    if (s >= v - 1e-9) return Math.max(1, Math.round(s))
  }
  return Math.max(1, Math.round(10 * mag))
}

/* 浏览（柱）+ 访客（线）的按天趋势图，纯 SVG；悬停/点击某天切换上方读数 */
function TrendChart({ series, today }) {
  const last = series.length - 1
  const [active, setActive] = useState(last)
  useEffect(() => {
    setActive(series.length - 1)
  }, [series])

  const idx = Math.min(Math.max(active, 0), last)
  const cur = series[idx] || { day: '', views: 0, visitors: 0 }

  const W = 640
  const H = 236
  const pad = { top: 14, right: 10, bottom: 34, left: 42 }
  const plotW = W - pad.left - pad.right
  const plotH = H - pad.top - pad.bottom
  const n = series.length
  const slot = plotW / Math.max(n, 1)
  const barW = Math.max(2, Math.min(20, slot * (n > 14 ? 0.52 : 0.44)))

  const maxValue = Math.max(1, ...series.map((d) => Math.max(Number(d.views) || 0, Number(d.visitors) || 0)))
  const step = niceStep(maxValue / 4)
  const top = step * 4
  const ticks = [0, 1, 2, 3, 4].map((i) => i * step)
  const y = (v) => pad.top + plotH - (v / top) * plotH
  const xCenter = (i) => pad.left + slot * i + slot / 2
  const baseline = pad.top + plotH
  const linePoints = series.map((d, i) => `${xCenter(i)},${y(Number(d.visitors) || 0)}`).join(' ')
  const labelEvery = n <= 10 ? 1 : 5

  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[12px] text-zinc-500 dark:text-zinc-400">
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-sm bg-indigo-500" />
          浏览
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-0.5 w-3.5 rounded bg-amber-500" />
          访客
        </span>
        <span className="ml-auto font-mono text-[11.5px] text-zinc-500 dark:text-zinc-400" data-testid="chart-readout">
          {dayLabel(cur.day, today)} · 浏览{' '}
          <b className="font-semibold text-ink dark:text-white">{fmtNum(cur.views)}</b> · 访客{' '}
          <b className="font-semibold text-ink dark:text-white">{fmtNum(cur.visitors)}</b>
        </span>
      </div>

      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="mt-2 h-auto w-full select-none overflow-visible"
        role="img"
        aria-label={`近 ${n} 天浏览与访客趋势`}
      >
        <defs>
          <linearGradient id="stats-bar-grad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#6366f1" stopOpacity="0.95" />
            <stop offset="100%" stopColor="#a5b4fc" stopOpacity="0.55" />
          </linearGradient>
        </defs>

        {/* 网格线与 y 轴刻度 */}
        <g className="text-black/[0.07] dark:text-white/[0.1]">
          {ticks.map((v) => (
            <line
              key={v}
              x1={pad.left}
              x2={W - pad.right}
              y1={y(v)}
              y2={y(v)}
              stroke="currentColor"
              strokeWidth="1"
              strokeDasharray={v === 0 ? undefined : '3 4'}
            />
          ))}
        </g>
        <g
          className="fill-zinc-400 text-[20px] sm:text-[11px] dark:fill-zinc-500"
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
        >
          {ticks.map((v) => (
            <text key={v} x={pad.left - 7} y={y(v) + 3.5} textAnchor="end">
              {v}
            </text>
          ))}
        </g>

        {/* 浏览柱 */}
        {series.map((d, i) => {
          const views = Number(d.views) || 0
          const h = Math.max(0, baseline - y(views))
          return (
            <rect
              key={`bar-${d.day}`}
              x={xCenter(i) - barW / 2}
              y={baseline - h}
              width={barW}
              height={h}
              rx={Math.min(3, barW / 2)}
              fill="url(#stats-bar-grad)"
              opacity={i === idx ? 1 : 0.72}
              pointerEvents="none"
            />
          )
        })}

        {/* 访客折线 */}
        <polyline
          points={linePoints}
          fill="none"
          stroke="#f59e0b"
          strokeWidth="2"
          strokeLinejoin="round"
          strokeLinecap="round"
          pointerEvents="none"
        />
        {series.map((d, i) => (
          <circle
            key={`dot-${d.day}`}
            cx={xCenter(i)}
            cy={y(Number(d.visitors) || 0)}
            r={i === idx ? 4 : 2.4}
            fill="#f59e0b"
            stroke={i === idx ? '#fff' : 'none'}
            strokeWidth={i === idx ? 1.5 : 0}
            pointerEvents="none"
          />
        ))}

        {/* 悬浮 / 点击热区 */}
        {series.map((d, i) => (
          <rect
            key={`hit-${d.day}`}
            x={pad.left + slot * i}
            y={pad.top}
            width={slot}
            height={plotH}
            fill="transparent"
            className="cursor-pointer"
            onMouseEnter={() => setActive(i)}
            onFocus={() => setActive(i)}
            onClick={() => setActive(i)}
            tabIndex={-1}
            aria-hidden="true"
          >
            <title>{`${d.day} · 浏览 ${d.views} · 访客 ${d.visitors}`}</title>
          </rect>
        ))}

        {/* x 轴日期 */}
        <g
          className="fill-zinc-400 text-[22px] sm:text-[11px] dark:fill-zinc-500"
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
        >
          {series.map((d, i) => {
            const show = (last - i) % labelEvery === 0 || i === 0
            if (!show) return null
            return (
              <text key={`x-${d.day}`} x={xCenter(i)} y={H - 10} textAnchor="middle">
                {i === last ? '今天' : String(d.day).slice(5)}
              </text>
            )
          })}
        </g>
      </svg>
    </div>
  )
}

function KpiCard({ label, value, sub, icon: Icon, accent }) {
  const accents = {
    indigo: 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-300',
    fuchsia: 'bg-fuchsia-500/10 text-fuchsia-600 dark:text-fuchsia-300',
    emerald: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-300',
    amber: 'bg-amber-500/10 text-amber-600 dark:text-amber-300',
  }
  return (
    <div className="rounded-2xl border border-black/8 bg-white/70 p-4 shadow-soft backdrop-blur dark:border-white/10 dark:bg-white/[0.04]">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] font-medium text-zinc-500 dark:text-zinc-400">{label}</span>
        <span className={`grid h-7 w-7 place-items-center rounded-lg ${accents[accent] || accents.indigo}`}>
          <Icon className="h-4 w-4" />
        </span>
      </div>
      <p className="mt-2 text-[1.65rem] font-semibold leading-none tracking-tight tabular-nums">{fmtNum(value)}</p>
      <p className="mt-2 text-[11.5px] leading-snug text-zinc-400 dark:text-zinc-500">{sub}</p>
    </div>
  )
}

function StatsSkeleton() {
  return (
    <div className="animate-pulse space-y-5" aria-hidden="true">
      <div className="mt-8 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="h-[104px] rounded-2xl border border-black/8 bg-white/60 dark:border-white/10 dark:bg-white/[0.04]" />
        ))}
      </div>
      <div className="h-[300px] rounded-3xl border border-black/8 bg-white/60 dark:border-white/10 dark:bg-white/[0.04]" />
      <div className="h-[220px] rounded-3xl border border-black/8 bg-white/60 dark:border-white/10 dark:bg-white/[0.04]" />
    </div>
  )
}

export default function Stats() {
  const [session, setSession] = useState(() => getSession())
  const [authError, setAuthError] = useState('')
  const [days, setDays] = useState(7)
  const [stats, setStats] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [updatedAt, setUpdatedAt] = useState('')

  useEffect(() => {
    const result = consumeAuthRedirect()
    if (result.session) setSession(result.session)
    if (result.error) setAuthError(result.error)
  }, [])

  const isOwner = isSiteOwnerSession(session)

  const load = useCallback(async (range) => {
    setLoading(true)
    setError('')
    try {
      const data = await fetchStatsSummary(range)
      setStats(data)
      setUpdatedAt(
        new Date().toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      )
    } catch (err) {
      const cause = err?.cause || err
      if (cause?.code === 'stats_auth_required') {
        clearSession()
        setSession(null)
        setStats(null)
        setAuthError('expired')
      } else if (cause?.code === 'stats_forbidden') {
        setStats(null)
      }
      setError(describeStatsError(cause))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (isOwner) load(days)
  }, [isOwner, days, load])

  const totals = stats?.totals || {}
  const pages = Array.isArray(stats?.pages) ? stats.pages : []
  const series = Array.isArray(stats?.series) ? stats.series : []

  return (
    <main className="relative px-5 pb-24 pt-28 sm:px-8 sm:pt-36">
      <div className="pointer-events-none absolute inset-0 -z-10 overflow-hidden">
        <div className="grid-bg absolute inset-0" />
        <div className="blob -left-24 -top-16 h-72 w-72 bg-indigo-400/20 dark:bg-indigo-600/15" />
        <div className="blob right-0 top-10 h-72 w-72 bg-fuchsia-400/20 dark:bg-fuchsia-600/15" />
      </div>

      <div className="mx-auto max-w-4xl">
        <header className="stagger flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.22em] text-indigo-500">Analytics</p>
            <h1 className="mt-3 text-3xl font-semibold tracking-tight sm:text-[2.6rem]">数据看板</h1>
            <p className="mt-4 max-w-xl text-[15px] leading-[1.85] text-zinc-600 dark:text-zinc-400">
              只给自己看的访问统计：每天来了多少人、看了哪些页面。
            </p>
          </div>
        </header>

        {authError && (
          <p role="alert" className="mt-4 text-[12.5px] text-rose-500">
            {authErrorMessage(authError)}
          </p>
        )}

        {!session ? (
          <div className="mt-10 rounded-3xl border border-dashed border-black/10 px-6 py-14 text-center dark:border-white/15">
            <span className="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-indigo-500/10 text-indigo-500 dark:text-indigo-300">
              <IconLock className="h-6 w-6" />
            </span>
            <h2 className="mt-4 text-[15px] font-medium text-zinc-700 dark:text-zinc-200">站长专属页面</h2>
            <p className="mx-auto mt-2 max-w-sm text-[13.5px] leading-relaxed text-zinc-500 dark:text-zinc-400">
              用站长 GitHub 账号登录后查看；其他账号和未登录访客看不到这里的数据。
            </p>
            <a
              href={loginUrl('#/stats')}
              className="mt-5 inline-flex items-center gap-2 rounded-full bg-ink px-5 py-2.5 text-sm font-medium text-white transition hover:-translate-y-0.5 hover:shadow-lg hover:shadow-ink/20 dark:bg-white dark:text-ink"
            >
              <IconGithub className="h-4 w-4" />
              使用 GitHub 登录
            </a>
          </div>
        ) : !isOwner ? (
          <div className="mt-10 rounded-2xl border border-amber-500/25 bg-amber-500/[0.08] px-4 py-3 text-[13px] text-amber-700 dark:text-amber-300">
            当前登录的是 @{session.login}，只有站长账号可以查看访问数据。
            <a href="#/guestbook" className="ml-1 underline underline-offset-2">
              去留言板切换账号
            </a>
          </div>
        ) : (
          <>
            <div className="mt-8 flex flex-wrap items-center justify-between gap-3">
              <div
                role="tablist"
                aria-label="统计时间范围"
                className="inline-flex rounded-full border border-black/8 bg-white/60 p-1 backdrop-blur dark:border-white/10 dark:bg-white/[0.04]"
              >
                {STATS_RANGES.map((r) => (
                  <button
                    key={r}
                    type="button"
                    role="tab"
                    aria-selected={days === r}
                    onClick={() => setDays(r)}
                    className={`rounded-full px-3.5 py-1.5 text-[12.5px] font-medium transition ${
                      days === r
                        ? 'bg-ink text-white shadow-sm dark:bg-white dark:text-ink'
                        : 'text-zinc-500 hover:text-ink dark:text-zinc-400 dark:hover:text-white'
                    }`}
                  >
                    近 {r} 天
                  </button>
                ))}
              </div>
              <span className="flex items-center gap-3 text-[11.5px] text-zinc-400 dark:text-zinc-500">
                {updatedAt && <span className="font-mono">更新于 {updatedAt}</span>}
                <button
                  type="button"
                  onClick={() => load(days)}
                  disabled={loading}
                  aria-label="刷新数据"
                  className="inline-flex items-center gap-1.5 rounded-full border border-black/10 bg-white/60 px-3 py-1.5 text-[12px] font-medium text-zinc-600 transition hover:border-black/20 hover:text-ink disabled:opacity-50 dark:border-white/15 dark:bg-white/[0.04] dark:text-zinc-300 dark:hover:border-white/25 dark:hover:text-white"
                >
                  <IconRefresh className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                  刷新
                </button>
              </span>
            </div>

            {!stats && loading && <StatsSkeleton />}

            {!stats && !loading && error && (
              <div className="mt-6 rounded-3xl border border-rose-200 bg-rose-50/60 px-6 py-10 text-center dark:border-rose-500/20 dark:bg-rose-500/[0.06]">
                <p className="text-[14.5px] text-rose-600 dark:text-rose-300">{error}</p>
                <button
                  type="button"
                  onClick={() => load(days)}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-full border border-rose-300 px-4 py-2 text-[13px] font-medium text-rose-600 transition hover:bg-rose-500/10 dark:border-rose-400/30 dark:text-rose-300"
                >
                  重新加载
                </button>
              </div>
            )}

            {stats && (
              <div className={loading ? 'opacity-60 transition-opacity' : 'transition-opacity'}>
                {error && (
                  <p role="alert" className="mt-4 text-[12.5px] text-rose-500">
                    {error}
                  </p>
                )}

                <div className="mt-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
                  <KpiCard
                    label="今日浏览"
                    value={totals.today_views}
                    sub={deltaText(totals.today_views, totals.yesterday_views)}
                    icon={IconEye}
                    accent="indigo"
                  />
                  <KpiCard
                    label="今日访客"
                    value={totals.today_visitors}
                    sub={deltaText(totals.today_visitors, totals.yesterday_visitors)}
                    icon={IconUsers}
                    accent="fuchsia"
                  />
                  <KpiCard
                    label={`近 ${stats.range_days} 天浏览`}
                    value={totals.window_views}
                    sub={`访客 ${fmtNum(totals.window_visitors)} 人`}
                    icon={IconChart}
                    accent="emerald"
                  />
                  <KpiCard
                    label="累计浏览"
                    value={totals.all_views}
                    sub={`累计访客 ${fmtNum(totals.all_visitors)} 人${totals.first_day ? ` · 自 ${totals.first_day}` : ''}`}
                    icon={IconChart}
                    accent="amber"
                  />
                </div>

                <section className="mt-5 rounded-3xl border border-black/8 bg-white/70 p-4 shadow-soft backdrop-blur sm:p-6 dark:border-white/10 dark:bg-white/[0.04]">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <h2 className="text-sm font-medium text-zinc-700 dark:text-zinc-200">浏览趋势</h2>
                    <span className="font-mono text-[11px] text-zinc-400 dark:text-zinc-500">近 {stats.range_days} 天 · 按天汇总</span>
                  </div>
                  {series.some((d) => Number(d.views) > 0) ? (
                    <TrendChart series={series} today={stats.today} />
                  ) : (
                    <p className="py-12 text-center text-[13.5px] text-zinc-400 dark:text-zinc-500">
                      这段时间还没有访问记录，有人来过之后这里就会出现折线。
                    </p>
                  )}
                </section>

                <section className="mt-5 rounded-3xl border border-black/8 bg-white/70 p-4 shadow-soft backdrop-blur sm:p-6 dark:border-white/10 dark:bg-white/[0.04]">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <h2 className="text-sm font-medium text-zinc-700 dark:text-zinc-200">热门页面</h2>
                    <span className="font-mono text-[11px] text-zinc-400 dark:text-zinc-500">
                      近 {stats.range_days} 天 · TOP 12
                    </span>
                  </div>
                  {pages.length === 0 ? (
                    <p className="py-10 text-center text-[13.5px] text-zinc-400 dark:text-zinc-500">这段时间还没有页面访问记录。</p>
                  ) : (
                    <ol className="mt-4 space-y-3.5">
                      {pages.map((page, i) => {
                        const maxViews = Number(pages[0]?.views) || 1
                        const pct = Math.max(4, Math.round(((Number(page.views) || 0) / maxViews) * 100))
                        return (
                          <li key={page.path} data-path={page.path}>
                            <div className="flex items-baseline justify-between gap-3 text-[13px]">
                              <span className="flex min-w-0 items-baseline gap-2">
                                <span className="w-4 shrink-0 font-mono text-[11px] text-zinc-400 dark:text-zinc-500">
                                  {String(i + 1).padStart(2, '0')}
                                </span>
                                <span
                                  className="truncate font-medium text-zinc-700 dark:text-zinc-200"
                                  title={page.path}
                                >
                                  {statsPageLabel(page.path, findPost)}
                                </span>
                              </span>
                              <span className="shrink-0 font-mono text-[11.5px] text-zinc-500 dark:text-zinc-400">
                                {fmtNum(page.views)} 浏览 · {fmtNum(page.visitors)} 访客
                              </span>
                            </div>
                            <div className="ml-6 mt-1.5 h-1.5 overflow-hidden rounded-full bg-black/[0.05] dark:bg-white/[0.07]">
                              <div
                                className="h-full rounded-full bg-gradient-to-r from-indigo-500 to-fuchsia-400"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </li>
                        )
                      })}
                    </ol>
                  )}
                </section>
              </div>
            )}

            <p className="mt-6 text-[11.5px] leading-[1.9] text-zinc-400 dark:text-zinc-500">
              统计口径：每次切换页面记 1 次浏览；访客按「当天 + IP 的不可逆哈希」去重，不保存原始 IP，跨天自动失效；
              站长本人登录后的浏览不计入；本页与接口请求不统计。
            </p>
          </>
        )}
      </div>
    </main>
  )
}
