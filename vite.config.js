import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'
import markdownPlugin from './plugins/markdown.mjs'

// base: './' -> 资源使用相对路径，
// 这样同一份 dist 既能放在 https://<user>.github.io/<repo>/ 也能放在自定义域名根目录。
// 云服务发布（WorkBuddy App Publishing）会在沙箱里用 PORT 环境变量启动服务并反代域名，
// 因此 dev/preview 都要认 PORT、绑 0.0.0.0，并放开 Host 校验（否则 Vite 报 Blocked request）。
const devPort = Number(process.env.PORT) || 5173

export default defineConfig({
  plugins: [markdownPlugin(), react()],
  base: './',
  server: { host: '0.0.0.0', port: devPort, strictPort: true, allowedHosts: true },
  preview: { host: '0.0.0.0', port: devPort, strictPort: true, allowedHosts: true },
  build: {
    outDir: 'dist',
    // 单页：首页与博客在同一个 index.html 里用 hash 切换，播放器因此只挂载一次。
    // 旧的 blog.html 由 public/blog.html 兜底跳转。
    rollupOptions: {
      input: { main: resolve(process.cwd(), 'index.html') },
    },
  },
})
