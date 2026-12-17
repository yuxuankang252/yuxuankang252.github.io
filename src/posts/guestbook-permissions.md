---
title: 从 GitHub Pages 到自己的域名：个人站与留言板的域名和部署全记录
date: 2026-12-17
tags: [Web, 部署, 踩坑记录]
summary: 站点从 github.io 搬到自己的域名 yuxuankang.cv，留言板又接入了 api.yuxuankang.cv 上的 Cloudflare Worker。这篇记录域名、DNS、HTTPS、GitHub Pages、Worker 自定义域、OAuth 回调和发布验证的完整链路，以及中途踩过的坑。
---

这个个人站最初挂在 `yuxuankang252.github.io`，后来换成了自己的域名 `yuxuankang.cv`；留言板加上 GitHub 登录之后，又多了一个 `api.yuxuankang.cv` 的 Cloudflare Worker。功能本身不复杂，真正反复折腾的是**域名和部署**：域名指向哪、证书谁签、跨域怎么过、回调地址填什么、推完代码怎么确认线上真的生效。

这篇按「域名 → 静态站点 → 接口子域 → 发布验证」的顺序，把整条链路和踩过的坑记下来。

## 先看全貌

```text
                    ┌─ 浏览器访问 ─────────────────────────────┐
                    │                                          │
        https://yuxuankang.cv                    https://api.yuxuankang.cv
                    │                                          │
                    ▼                                          ▼
        GitHub Pages（纯静态）                  Cloudflare Worker（coco-cloud-proxy）
        Actions 构建 dist/ 后发布              校验会话 / 签名 / 代理只读查询
        · 首页 + 博客（单页 hash 路由）                      │
        · 留言板前端静态资源                                 ▼
                                                  WorkBuddy 云数据库（PostgreSQL + PostgREST）
                                                  RLS / 触发器 / 数据库函数
```

两个域名，两种部署方式：

| 域名 | 托管 | 部署方式 | 职责 |
| --- | --- | --- | --- |
| `yuxuankang.cv` | GitHub Pages | push 到 `main` → Actions 构建 → Pages 发布 | 静态页面（首页、博客、留言板 UI） |
| `api.yuxuankang.cv` | Cloudflare Workers | `wrangler deploy` / Cloudflare API | 数据库代理、GitHub OAuth 回调、写接口 |

## 域名与 DNS：先把名字定下来

域名 `yuxuankang.cv` 的 NS 托管在 Cloudflare（`chloe.ns.cloudflare.com` / `scott.ns.cloudflare.com`）。这样做好处很直接：DNS 解析、后面的 Worker 自定义域、HTTPS 证书都在同一个面板里，不用在域名注册商和 Cloudflare 之间来回切。

典型的记录配置是：

- 根域名 `yuxuankang.cv`：`A` 记录指向 GitHub Pages 的四个 IP（`185.199.108.153`、`.109.153`、`.110.153`、`.111.153`）；
- `www`：`CNAME` 指到 `yuxuankang252.github.io`；
- `api`：不是手动配的 A/CNAME，而是绑定 Worker 自定义域时由 Cloudflare 自动生成的记录。

一个和静态托管相关的注意点：如果给 GitHub Pages 的记录开了 Cloudflare 代理（橙云），Pages 做自定义域名校验和签发证书时容易出问题。**最省事的做法是这些记录先保持「仅 DNS」（灰云）**，HTTPS 交给 GitHub Pages 自己签发；Cloudflare 的代理能力留给 `api` 子域上的 Worker。

### 切域名的收益和代价

换到自定义域名之后：

- 旧地址 `https://yuxuankang252.github.io/` 会自动 301 跳到新域名，老分享链接不失效；
- `vite.config.js` 里本来就设了 `base: './'`，所有资源都是相对路径，所以从 `/<repo>/` 子路径搬到根域名**一行构建配置都不用改**；
- 代价是任何写死旧域名的外部配置都要跟着改：最典型的就是 **GitHub OAuth App 的回调地址**（后面会讲），以及云服务的 Origin 白名单。

## GitHub Pages：静态站点怎么部署

仓库是 `yuxuankang252/yuxuankang252.github.io`，Pages 的 Source 选的是 **GitHub Actions**，由 `.github/workflows/deploy.yml` 负责构建和发布：

```yaml
on:
  push:
    branches: [main]

permissions:
  contents: read
  pages: write
  id-token: write

concurrency:
  group: pages
  cancel-in-progress: true

jobs:
  build:
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: npm }
      - run: npm ci
      - run: npm run build
      - uses: actions/configure-pages@v5
      - uses: actions/upload-pages-artifact@v3
        with: { path: dist }

  deploy:
    needs: build
    steps:
      - uses: actions/deploy-pages@v4
```

几个部署相关的细节：

- **`concurrency: pages`**：同一时间只跑一个 Pages 部署，新推送会取消排队中的旧任务，避免两次构建互相覆盖。
- **自定义域名不需要 `CNAME` 文件**：Source 是 GitHub Actions 时，域名是在仓库 Settings → Pages 里填的，由 Pages 的配置管理；我在 `public/` 下没有放 `CNAME`，线上依然正常。
- **`public/.nojekyll`**：告诉 GitHub Pages 不要用 Jekyll 处理产物，避免下划线开头的文件被忽略。
- **`base: './'` + hash 路由**：GitHub Pages 是纯静态托管，没有服务端 rewrite，刷新 `/post/xxx` 这类真实子路径会 404。所以整站只有一个 `index.html`，用 `#/post/<slug>`、`#/guestbook` 这样的 hash 路由；`public/blog.html` 留作旧地址的兜底跳转。
- **单页还有一个副作用收益**：首页和博客在同一个 HTML 里切换，音乐播放器只挂载一次，切页时音乐不会断。

## 发布流程：一条命令，但要确认真的上线了

日常发文章只需要：

```bash
npm run publish
```

`scripts/publish.mjs` 会做三件事：暂存改动 → 提交（如果动了 `src/posts/*.md`，自动用文章标题生成 commit message）→ 推送。这台机器的网络环境有个坑：**代理只放行 `api.github.com`，`git push` 会报 502**，所以脚本在 `git push` 失败后会自动切到 `scripts/push-api.mjs`，走 GitHub 的 Git Data API 把文件提交到远端。副作用是远端 commit 的 sha 和本地不一样，网络恢复后需要重新对齐一次。

推送成功不等于线上生效。Actions 大约要跑 1~2 分钟，再加上 Pages 的 CDN 缓存，**验证线上版本最可靠的办法是看构建产物文件名或包里的特征字符串**：

```js
// 轮询线上 index.html → 取 assets/main-*.js → 检查新代码里的字符串是否出现
const html = await (await fetch('https://yuxuankang.cv/?t=' + Date.now())).text()
const js = await (await fetch('https://yuxuankang.cv/assets/' + match[1])).text()
js.includes('新功能里的某段文案') // true 才算上线
```

这次每加一个功能都是这么确认的，比只看 Actions 绿勾踏实。

## 留言板带来的新问题：跨域和接口子域

留言板的数据在 WorkBuddy 云服务上，前端通过 `publishableKey` 直连数据库接口。部署到线上后遇到一个硬限制：

> 云服务只放行 `localhost` 和预留域名 `https://coco-site.app.workbuddy.host` 的精确 `Origin`，其他来源的预检直接 403。

实测 `https://yuxuankang.cv`、`https://www.yuxuankang.cv`、旧 `github.io` 域名预检全部 403。也就是说**换自定义域名并不能解决跨域**——云服务根本不知道 `yuxuankang.cv` 是谁。

于是加了一层自己的代理：Cloudflare Worker `coco-cloud-proxy`，绑定在 `api.yuxuankang.cv` 上。它做四件事：

1. 只代理 `/.cloud/database/rest/**` 的只读 GET 请求，校验请求头里的 `x-wb-webapp-access-key` 等于本应用的 `publishableKey`；
2. 转发上游时把 `Origin` 换成云服务认识的预留域名；
3. 对 `https://yuxuankang.cv`、`https://www.yuxuankang.cv` 和 `http://localhost:*` 自己回 CORS 预检 204；
4. 写操作（发留言、回复、删除、点赞、OAuth）走 Worker 自己新增的 `/guestbook/*`、`/auth/github/*` 路由，由 Worker 校验登录会话后签名再写库。

前端只需要在 `src/lib/cloud.js` 里按环境切 endpoint：开发环境直连预留域名，生产环境走 `https://api.yuxuankang.cv`，需要时用 `VITE_CLOUD_ENDPOINT` 覆盖。

## Cloudflare Worker 的部署与自定义域

`cloudflare/wrangler.toml` 很薄：

```toml
name = "coco-cloud-proxy"
main = "worker.js"
compatibility_date = "2026-12-01"
workers_dev = true
```

部署通过 wrangler（本机用 `node <wrangler>/bin/wrangler.js`）或 Cloudflare API 完成。有几个和域名相关的坑值得记下来：

- **自定义域是「面板/API 绑定」的，配置里没写 `routes`**。这意味着重新 `wrangler deploy` 之后，最好去 Workers & Pages → `coco-cloud-proxy` → 域和路由确认 `api.yuxuankang.cv` 还绑着；如果掉了，需要重新绑定。
- **`workers_dev = true` 给的 `*.workers.dev` 地址只当备用**：国内网络经常打不开，线上不要指向它。
- **HTTPS 证书不用管**：自定义域绑定后由 Cloudflare 自动签发并续期。
- **Secrets 不要进仓库**：`SESSION_SECRET`、`GUESTBOOK_SIGN_SECRET`、`GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET` 用 `wrangler secret put` 写到 Worker 环境变量；本地调试用 `cloudflare/.dev.vars`，已加进 `.gitignore`。

### OAuth 回调地址跟着接口域名走

GitHub OAuth App 里唯一要填的回调地址是：

```text
https://api.yuxuankang.cv/auth/github/callback
```

注意它挂在 **api 子域**，不是站点域名。登录链路是：

1. 站点跳 `https://api.yuxuankang.cv/auth/github/start`，Worker 生成带签名的 `state` 并种一个 HttpOnly cookie nonce；
2. GitHub 授权后回 `https://api.yuxuankang.cv/auth/github/callback`；
3. Worker 用 `code` 换 token、取 GitHub 用户、校验 `state` 和 cookie nonce，签发 7 天会话 token；
4. 302 跳回 `https://yuxuankang.cv/#/guestbook?gh_session=...`，前端把 token 存进 localStorage 并清掉地址栏参数。

回跳地址不是随便传的：Worker 用 `sanitizeReturn()` 只允许跳回 `yuxuankang.cv`、`www.yuxuankang.cv` 和 `localhost`，防止被当成开放重定向。另外要在 GitHub 后台选 **OAuth Apps** 而不是 GitHub Apps——我第一次建错了类型，回调配置完全对不上。

## 权限为什么仍然要落在数据库

域名和代理解决的是「请求怎么进来」，但**代理不是安全边界**。前端代码里带着公开的 `publishableKey`，任何人绕过页面和 Worker 都能直接调数据库接口，所以「谁能做什么」必须在数据库里判断：

- **RLS + 列级授权**决定能碰哪些行、哪些列；客户端直连 `UPDATE content` 会直接 `42501 permission denied`。
- **服务端该管的字段写入时直接覆盖，而不是校验**：`BEFORE INSERT` 触发器里强制 `NEW.created_at := now()`、`reply := NULL`、`is_pinned := false`，因为之前只靠 `WITH CHECK` 漏掉了客户端伪造 `created_at` 把自己置顶的洞。
- **Worker 用服务端密钥给业务字段 + 时间戳做 HMAC 签名**，数据库触发器和 `SECURITY DEFINER` 函数重新算一遍，验签不过、时间戳超过 ±300 秒、或签名合法但偷改正文都会被拒绝；签名和时间戳验完即清零，不留痕迹。
- 点赞、删除、回复这些「读旧数据再判断」的操作写成数据库函数，PostgREST 自动暴露成 `/rpc/<函数名>`，由函数内部校验操作者身份（站长 / 管理员 / 作者本人）。

这块的完整细节（签名协议、多回复表、管理员表、攻击测试）比部署部分更偏安全，这里只保留结论：**按钮藏不藏只影响体验，真正挡住绕过页面的人的是数据库里的规则**。

## 踩坑清单

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 自定义域名上线后留言板 403 | 云服务只认预留域名 Origin | 加 Cloudflare Worker `api.yuxuankang.cv` 代理并回填 Origin |
| `*.workers.dev` 打不开 | 国内网络访问不稳定 | 只当备用，线上用自定义域 |
| 重新 deploy 后担心自定义域掉了 | `wrangler.toml` 没写 `routes` | 部署后到面板「域和路由」确认绑定 |
| `git push` 报 502 | 本机代理只放行 `api.github.com` | `scripts/push-api.mjs` 走 Git Data API 推送 |
| 推完代码线上还是旧版 | Actions 构建 + Pages CDN 缓存需要时间 | 轮询线上 bundle 里的特征字符串确认 |
| 分页 `count` 永远是 `null` | 云服务网关不回 `Content-Range` | 每次多取一条判断 `hasMore` |
| 点赞后按钮要等一两秒才变 | Worker 到云数据库单次往返约 1~2 秒 | 正常延迟，UI 测试改轮询等待 |
| 刷新 `/post/xxx` 404 | GitHub Pages 没有服务端路由 | 全站 hash 路由 `#/post/<slug>` |
| 建成了 GitHub App 而不是 OAuth App | 两个入口在设置页挨得很近 | 用 `github.com/settings/developers` 的 OAuth Apps，回调填 `api` 子域 |
| 改完 Markdown 线上没变化 | 文章是构建时编译的 | 必须重新 build + 发布 |

## 三条可以带走的经验

1. **域名规划提前想一步**：主站用一个域名，接口/登录回调用独立的 `api.` 子域。跨域、证书、Cookie 作用域、OAuth 回调地址都能一次理顺，后面加接口不用再动主站。
2. **静态托管的能力边界要在部署前想清楚**：GitHub Pages 没有服务端 rewrite，就用 hash 路由；资源可能挂在子路径下，就用相对 `base`；别等上线刷新 404 才回头改。
3. **部署完要验证线上产物**：Actions 绿了不等于用户看到新版，拿线上 bundle 的特征字符串或真实浏览器冒烟一遍，才算真正发布完成。

后面还可以继续做的：留言先审后发、可疑内容自动隐藏、给登录和点赞加频率限制、访客之间的楼中楼回复。这些等真正需要了再说。
