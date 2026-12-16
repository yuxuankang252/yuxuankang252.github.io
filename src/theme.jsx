import { createContext, useCallback, useContext, useEffect, useState } from 'react'
import { flushSync } from 'react-dom'

const ThemeContext = createContext({ theme: 'light', toggle: () => {} })

function readInitialTheme() {
  try {
    const saved = localStorage.getItem('theme')
    if (saved === 'dark' || saved === 'light') return saved
  } catch (e) {
    /* localStorage 可能被禁用，忽略 */
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

export function ThemeProvider({ children }) {
  const [theme, setTheme] = useState(readInitialTheme)

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    try {
      localStorage.setItem('theme', theme)
    } catch (e) {
      /* 忽略写入失败 */
    }
  }, [theme])

  /* 切主题：支持 View Transitions 就从按钮位置铺开一个圆。
     不支持的浏览器、或用户开了「减少动态效果」，直接换色。
     注意必须用 flushSync —— 否则 React 把状态更新放到下一帧，
     浏览器截「新画面」时会截到旧主题，圆扩散出来还是原来的颜色。 */
  const toggle = useCallback(
    (event) => {
      const next = theme === 'dark' ? 'light' : 'dark'
      const apply = () => flushSync(() => setTheme(next))

      const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      if (reduce || typeof document.startViewTransition !== 'function') {
        apply()
        return
      }

      const x = Number.isFinite(event?.clientX) ? event.clientX : window.innerWidth - 44
      const y = Number.isFinite(event?.clientY) ? event.clientY : 44
      const radius = Math.hypot(
        Math.max(x, window.innerWidth - x),
        Math.max(y, window.innerHeight - y)
      )
      const root = document.documentElement
      root.style.setProperty('--vt-x', `${x}px`)
      root.style.setProperty('--vt-y', `${y}px`)
      root.style.setProperty('--vt-r', `${radius}px`)

      try {
        document.startViewTransition(apply)
      } catch (e) {
        apply()
      }
    },
    [theme]
  )

  return <ThemeContext.Provider value={{ theme, toggle }}>{children}</ThemeContext.Provider>
}

export function useTheme() {
  return useContext(ThemeContext)
}
