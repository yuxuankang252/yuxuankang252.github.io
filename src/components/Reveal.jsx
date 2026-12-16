import { useEffect, useRef, useState } from 'react'

/**
 * 滚动到视口时淡入。
 * 首屏元素在挂载时就判定，避免打开页面先空白一下。
 *
 * 注意「先画一帧 opacity:0 再进场」：如果挂载时直接把 shown 置 true，
 * React 会在同一帧里就渲染成可见状态，浏览器根本没有 0 → 1 的起止差，
 * 过渡等于没发生。所以用双 rAF 保证中间至少渲染过一次初始态。
 */
export default function Reveal({ children, delay = 0, className = '', style, as: Tag = 'div' }) {
  const ref = useRef(null)
  const [shown, setShown] = useState(false)

  useEffect(() => {
    const el = ref.current
    if (!el) return

    let raf1 = 0
    let raf2 = 0
    const show = () => {
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => setShown(true))
      })
    }
    const cancel = () => {
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
    }

    if (!('IntersectionObserver' in window)) {
      show()
      return cancel
    }

    const rect = el.getBoundingClientRect()
    if (rect.top < window.innerHeight * 0.92) {
      show()
      return cancel
    }

    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            io.unobserve(entry.target)
            io.disconnect()
            show()
          }
        })
      },
      { threshold: 0.12, rootMargin: '0px 0px -40px 0px' }
    )

    io.observe(el)
    return () => {
      io.disconnect()
      cancel()
    }
  }, [])

  return (
    <Tag
      ref={ref}
      className={`reveal ${shown ? 'in' : ''} ${className}`}
      style={{ transitionDelay: `${delay}ms`, ...style }}
    >
      {children}
    </Tag>
  )
}
