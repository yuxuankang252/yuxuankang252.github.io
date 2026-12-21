import { useEffect, useRef, useState } from 'react'
import Nav from './components/Nav.jsx'
import Footer from './components/Footer.jsx'
import Home from './pages/Home.jsx'
import Blog from './pages/Blog.jsx'
import Guestbook from './pages/Guestbook.jsx'
import Share from './pages/Share.jsx'
import Stats from './pages/Stats.jsx'
import { findPost } from './lib/posts.js'
import { recordPageView, statsPathForRoute } from './lib/stats.js'

/* 单页 hash 路由。首页和博客在同一个 HTML 里切换，
   这样 MusicPlayer 只挂载一次，切页时 <audio> 不会被销毁，音乐真正不断。

   为什么用 `#/` 前缀而不是占用裸 hash：
   首页的导航用 #about / #skills / #journey / #contact 做锚点跳转，
   裸 hash 必须留给它们，只有 `#/` 开头的才算博客路由。

     #                     首页
     #about                首页 + 滚到「关于」
     #/                    博客列表
     #/tag/机器学习         按标签筛选
     #/post/<slug>         单篇正文
     #/guestbook           留言板
     #/share               分享栏
     #/stats               站长数据看板（仅站长可见）
*/
export function parseHash() {
  const hash = window.location.hash || ''
  const m = /^#\/(.*)$/.exec(hash)
  if (!m) return { view: 'home', slug: '', tag: '', hash }
  const [kind, value] = m[1].split('/')
  if (kind === 'post' && value) {
    return { view: 'post', slug: decodeURIComponent(value), tag: '', hash }
  }
  if (kind === 'tag' && value) {
    return { view: 'list', slug: '', tag: decodeURIComponent(value), hash }
  }
  if (kind === 'guestbook') {
    return { view: 'guestbook', slug: '', tag: '', hash }
  }
  if (kind === 'share') {
    return { view: 'share', slug: '', tag: '', hash }
  }
  if (kind === 'stats') {
    return { view: 'stats', slug: '', tag: '', hash }
  }
  return { view: 'list', slug: '', tag: '', hash }
}

const HOME_TITLE = 'Coco · 个人主页'
const HOME_DESC = 'Coco 的个人主页 —— 数据科学与大数据技术，关注机器学习、数据分析与前端开发。'
const BLOG_TITLE = '博客 · Coco'
const BLOG_DESC = 'Coco 的博客 —— 数据科学、机器学习实验记录与前端笔记。'
const GUESTBOOK_TITLE = '留言板 · Coco'
const GUESTBOOK_DESC = '给 Coco 留言 —— 用 GitHub 登录后留下你的话。'
const SHARE_TITLE = '分享 · Coco'
const SHARE_DESC = 'Coco 的分享栏 —— 一些照片、截图和随手记。'
const STATS_TITLE = '数据看板 · Coco'
const STATS_DESC = 'Coco 的站点访问数据看板。'

function setMeta(name, content) {
  let meta = document.querySelector(`meta[name="${name}"]`)
  if (!meta) {
    meta = document.createElement('meta')
    meta.setAttribute('name', name)
    document.head.appendChild(meta)
  }
  meta.setAttribute('content', content)
}

export default function App() {
  const [route, setRoute] = useState(parseHash)
  const prevView = useRef(route.view)

  useEffect(() => {
    const onHashChange = () => setRoute(parseHash())
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  const isBlog = route.view === 'list' || route.view === 'post'
  const post = route.view === 'post' ? findPost(route.slug) : null

  /* 标题与描述：首页 / 列表 / 正文各自不同，分享出去的预览才对 */
  useEffect(() => {
    if (route.view === 'post') {
      document.title = post ? `${post.meta.title} · Coco` : '文章找不到 · Coco'
      setMeta('description', post?.meta.summary || BLOG_DESC)
    } else if (route.view === 'guestbook') {
      document.title = GUESTBOOK_TITLE
      setMeta('description', GUESTBOOK_DESC)
    } else if (route.view === 'share') {
      document.title = SHARE_TITLE
      setMeta('description', SHARE_DESC)
    } else if (route.view === 'stats') {
      document.title = STATS_TITLE
      setMeta('description', STATS_DESC)
    } else if (route.view === 'list') {
      document.title = BLOG_TITLE
      setMeta('description', BLOG_DESC)
    } else {
      document.title = HOME_TITLE
      setMeta('description', HOME_DESC)
    }
  }, [route.view, route.slug, post])

  /* 滚动定位。
     视图变了就立刻跳（从博客点「关于」不该从页面顶部慢慢滚过去），
     同一视图内换锚点才用平滑滚动。 */
  useEffect(() => {
    const changed = prevView.current !== route.view
    prevView.current = route.view

    if (route.view !== 'home') {
      window.scrollTo({ top: 0, behavior: 'instant' })
      return
    }

    const id = route.hash.replace(/^#/, '')
    if (!id || id === 'top') {
      window.scrollTo({ top: 0, behavior: 'instant' })
      return
    }
    const el = document.getElementById(id)
    if (el) el.scrollIntoView({ behavior: changed ? 'instant' : 'smooth', block: 'start' })
    else window.scrollTo({ top: 0, behavior: 'instant' })
  }, [route.view, route.hash])

  /* 访问统计：切换页面时静默记一次浏览（首页锚点变化不重复记） */
  useEffect(() => {
    const path = statsPathForRoute(route)
    if (path) recordPageView(path)
  }, [route.view, route.slug, route.tag])

  return (
    <>
      <Nav
        current={
          route.view === 'guestbook'
            ? 'guestbook'
            : route.view === 'share'
              ? 'share'
              : route.view === 'stats'
                ? 'stats'
                : isBlog
                  ? 'blog'
                  : 'home'
        }
      />
      {/* 视图转场：换 key 才会重放进场动画。
          首页↔列表↔正文↔留言板 都算换视图；列表里换标签不算（不重放，交给列表自己错峰）。
          导航和页脚留在外面，所以切页时它们不跟着动画，不会整屏闪。 */}
      <div key={route.view === 'post' ? `post:${route.slug}` : route.view} className="view-anim">
        {route.view === 'share' ? (
          <Share />
        ) : route.view === 'stats' ? (
          <Stats />
        ) : route.view === 'guestbook' ? (
          <Guestbook />
        ) : isBlog ? (
          <Blog route={route} post={post} />
        ) : (
          <Home />
        )}
      </div>
      <Footer />
    </>
  )
}
