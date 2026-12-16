import { createWorkBuddyCloud } from '@tencent-ai/workbuddy-cloud-sdk'

/* 云服务公开配置（可进前端代码；真正的权限在服务端）。
   - endpoint 的取值：
       dev  → 直连预留域名 https://coco-site.app.workbuddy.host（localhost 在云服务白名单里）
       prod → 走 Cloudflare Worker 同源代理 https://api.yuxuankang.cv
              （云服务只放行预留域名 Origin，自定义域名 yuxuankang.cv 预检会被 403；
                Worker 源码在 cloudflare/worker.js，转发时把 Origin 换回预留域名）
       VITE_CLOUD_ENDPOINT 可覆盖两者，用于本地验证 Worker（如 http://localhost:8787）。 */
const DIRECT_ENDPOINT = 'https://coco-site.app.workbuddy.host'
const PROXY_ENDPOINT = 'https://api.yuxuankang.cv'

export const publicConfig = {
  endpoint: import.meta.env.VITE_CLOUD_ENDPOINT || (import.meta.env.DEV ? DIRECT_ENDPOINT : PROXY_ENDPOINT),
  /* GitHub 登录与发留言统一走 Worker（不随 dev/prod 变） */
  authEndpoint: PROXY_ENDPOINT,
  oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
  publishableKey: 'wbpk_Xz39AVGe7nWDUenONR8hgP_yqRt62WTvFSrNypbbcHQ4MHuDK6tgyS8',
}

let client = null

/* 整个站点只初始化一次 */
export function getCloud() {
  if (!client) {
    client = createWorkBuddyCloud({
      endpoint: publicConfig.endpoint,
      oauthRelayBaseUrl: publicConfig.oauthRelayBaseUrl,
      publishableKey: publicConfig.publishableKey,
    })
  }
  return client
}
