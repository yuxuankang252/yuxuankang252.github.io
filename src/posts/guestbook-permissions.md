---
title: 给留言板加上登录、回复和点赞：权限到底该放在哪一层
date: 2026-12-17
tags: [Web, 安全, 踩坑记录]
summary: 一个静态博客的留言板，两天里长出了 GitHub 登录、站长回复、删除和点赞。功能不难，难的是在「数据库密钥必须公开给浏览器」的前提下，让绕过页面的人什么也做不了。
---

站点的留言板最初是个最简版本：不用登录，填个昵称就能说话。后来陆续加上了 GitHub 登录、站长回复、删除留言、点赞。回头看，真正花时间的不是功能本身，而是一个问题：**当页面代码、请求参数、甚至数据库访问密钥全都暴露在浏览器里时，「谁可以做什么」该由谁来保证？**

这篇记录两天的实现和踩过的坑。所有结论都来自真机测试，包括故意模拟攻击的测试。

## 先把架构摆清楚

整个链路只有三层：

```text
浏览器（React 静态页，GitHub Pages）
   │  ① 登录：跳转 GitHub OAuth → 回调到 Worker
   │  ② 写操作：带会话 token 请求 Worker
   ▼
Cloudflare Worker（api.yuxuankang.cv）
   │  校验会话 → 判断权限 → 用服务端密钥给数据签名
   ▼
云数据库（PostgreSQL + PostgREST + RLS）
      触发器 / 数据库函数再用同一把密钥验签，决定是否落库
```

一个绕不开的事实：前端直连云数据库时用的 `publishableKey` 是**公开的**，浏览器请求里就带着它，而且这个云服务没有提供只给服务端用的 `service_role` 密钥。也就是说，任何看到网页源码的人都能拿着这个 key 直接调数据库接口。

所以一开始我就放弃了一个想法：**靠前端隐藏按钮、或者靠 Worker 当守门人来保护写入**。攻击者根本不需要经过页面，直接 `curl` 数据库就行。

真正的防线只能建在数据库里：行级安全策略（RLS）决定「能碰哪些行」，列级授权决定「能改哪些列」，触发器和数据库函数决定「值合不合法、签名对不对」。

## 第一课：所有「服务端该管的字段」一律覆盖，不要校验

最初的免登录版本允许客户端直接 `POST` 一行数据。当时我给表加了 RLS 的 `WITH CHECK`，禁止客户端把 `reply`、`is_pinned`、`is_hidden` 设成非法值。

后来做攻击测试时随手试了一句：

```js
// 客户端直接 POST，试图把自己置顶
{ nickname: 'x', content: 'hello', created_at: '2099-01-01T00:00:00Z' }
```

**成功了**。留言直接排到了列表最前面。因为 `created_at` 有默认值 `now()`，但我从来没限制过客户端显式传它。`WITH CHECK` 挡了回复、置顶、隐藏，唯独漏了时间。

修复方式不是在 `WITH CHECK` 里再补一条，而是在 `BEFORE INSERT` 触发器里**强行归位**：

```sql
NEW.created_at := now();
NEW.reply := NULL;
NEW.replied_at := NULL;
NEW.is_pinned := false;
NEW.is_hidden := false;
```

这之后学到一条原则：**凡是服务端应该决定的字段，写入时直接覆盖掉，而不是校验客户端传的值**。校验永远有漏网之鱼，覆盖不会。

## 第二课：签名协议——让「绕过页面」也写不进去

开放写入被停掉之后，方案换成了 GitHub 登录。用户点登录 → GitHub 授权 → Worker 回调签发一个 7 天有效的会话 token（payload 里带 GitHub 数字 id、用户名、头像）。写留言时前端只把 token 和内容发给 Worker，Worker 校验 token 后用服务端密钥生成 HMAC 签名，再把数据写进数据库。

数据库这边完全信任签名：

```sql
expected := encode(
  hmac(
    convert_to(
      NEW.github_login || E'\n' || NEW.github_id::text || E'\n' ||
      NEW.nickname    || E'\n' || NEW.auth_ts::text  || E'\n' || NEW.content,
      'UTF8'
    ),
    convert_to(gb_secret, 'UTF8'),
    'sha256'
  ),
  'hex'
);

IF lower(NEW.auth_sig) <> expected THEN
  RAISE EXCEPTION 'guestbook_auth_required' USING ERRCODE = 'P0001';
END IF;

-- 时间戳允许 ±5 分钟，防止截获旧请求重放
IF abs(extract(epoch from now())::bigint - NEW.auth_ts) > 300 THEN
  RAISE EXCEPTION 'guestbook_auth_required' USING ERRCODE = 'P0001';
END IF;
```

几个设计细节：

- **签名内容包含所有业务字段**：换任何一项，签名都对不上，签名不能被「挪用」到另一条内容上。
- **时间戳进签名**，同时限制 ±300 秒，旧请求过期作废。
- **签名和 token 只是过路字段**：触发器验完就 `NEW.auth_sig := NULL; NEW.auth_ts := NULL;` 清掉，不留痕迹。
- 昵称强制等于 GitHub 用户名，前端传什么都会被覆盖。

这样即使攻击者拿到公开的 `publishableKey` 直连数据库，也构造不出合法签名。

## 第三课：站长回复——列级授权 + 守卫触发器

「站长回复某条留言」本质上是一条 `UPDATE`。最容易犯的错是直接给 `anon` 角色整表 `UPDATE` 权限，那等于谁都能改任何字段。

实际做法拆成三层：

1. **RLS 策略**只放行「未隐藏的行」的更新，防止改到隐藏内容；
2. **列级授权**只给四列：

```sql
GRANT UPDATE (reply, replied_at, auth_sig, auth_ts)
  ON guestbook_messages TO anon;
```

3. **BEFORE UPDATE 触发器**检查：除这四列外的字段一个都不许变，变了直接拒绝；回复内容非空且不超过 500 字；重新校验签名——这次的签名内容是 `留言 id + 新回复 + 时间戳`，必须用**数据库里旧行的 id** 来算，防止拿 A 留言的签名去改 B 留言。

实测结果：直连数据库改 `content` 直接报 `permission denied`（`42501`），伪造签名、过期签名、签名合法但偷改正文全部被触发器拒绝。

Worker 侧再加一层：只有 GitHub 数字 id 等于站长 id 的会话才能调用 `/guestbook/reply`。前端只是根据会话里的 `owner` 标记决定要不要显示「回复」按钮，**按钮藏不藏不影响安全，只是体验**。

## 第四课：删除和点赞——该用数据库函数了

删除和点赞比回复多了一步「读旧数据再判断」，放触发器里很别扭，于是改用 PostgreSQL 函数（PostgREST 会自动把它们暴露成 `/rpc/函数名` 接口）：

- `guestbook_toggle_like(target_id, actor_id, actor_login, ts, sig)`：签名内容是 `like + 留言 id + 操作者 id + 用户名 + 时间戳`。先按 `(message_id, github_id)` 删，删掉了就是取消点赞；没删掉就插入，就是点赞。**天然幂等**，连点两次不会重复计数。
- `guestbook_delete_message(target_id, actor_id, actor_login, ts, sig)`：签名内容是 `delete + ...`。函数里先查留言作者：操作者是站长 id，或者 `github_id` 和 `github_login` 都与作者一致才放行，否则抛 `guestbook_forbidden`。

点赞数怎么读？加了一张 `guestbook_likes` 表存「谁赞了哪条」，同时给留言表加一个冗余列 `liked_by text[]`，由 `AFTER INSERT / DELETE` 触发器维护：

```sql
-- 点赞时追加（NOT ... ANY 保证不重复）
UPDATE guestbook_messages
   SET liked_by = array_append(liked_by, NEW.github_login)
 WHERE id = NEW.message_id AND NOT (NEW.github_login = ANY(liked_by));

-- 取消时移除
UPDATE guestbook_messages
   SET liked_by = array_remove(liked_by, OLD.github_login)
 WHERE id = OLD.message_id;
```

前端列表只需要读 `liked_by` 数组就能显示赞数和「我赞过没有」，不用额外查一次表。`guestbook_likes` 表对 `anon` 只开了 `SELECT`，直连写入返回 `permission denied`。

## 踩过的其他坑

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 分页的 `count` 永远是 `null` | 云服务网关不回 `Content-Range` | 每次多取一条，看 `rows.length > pageSize` 判断有没有下一页 |
| 一次执行多条 SQL 报 `42601` | 执行接口只接受单条语句 | 一条一条发，触发器函数整体算一条 |
| 点赞后按钮要等一两秒才变 | Worker 到云数据库单次往返约 1~2 秒 | 正常延迟；UI 测试改成轮询等待，不要固定 `sleep` |
| 浏览器无头测试里 `evaluate` 拿不到 DOM 节点 | `returnByValue` 序列化 DOM 节点得到 `undefined` | 表达式包一层 `!!` 或只返回布尔/字符串 |
| 站长登录后看不到回复按钮 | 线上代码没问题，是浏览器没登录或登录了别的账号 | 按钮只对站长会话渲染；先确认顶部有「站长」徽章 |

## 怎么证明它真的挡住了

安全功能最怕「看起来能用」。这次每一层都写了攻击式测试，而不是只测正常流程：

| 测试 | 预期 |
| --- | --- |
| 未登录调回复 / 删除 / 点赞接口 | 401 |
| 普通用户删别人的留言 | 403，留言仍在库里 |
| 直连数据库无签名写入 | 被触发器拒绝 |
| 伪造签名 / 过期签名（超过 5 分钟） | 被拒绝 |
| 签名合法但偷改正文 | 被拒绝 |
| 直连点赞表 `INSERT` | `permission denied` |
| 伪造 `localStorage` 会话提交留言 | 服务端 401，前端自动清掉登录态 |
| 客户端伪造 `created_at` 置顶 | 被覆盖为当前时间 |

UI 层用无头 Chrome 真实跑了一遍：未登录只显示登录卡片、普通用户只能删自己的、站长能删任意留言、点赞能切换且落库、390px 手机宽度无横向溢出。最后再对线上版本做一遍冒烟测试，确认发布后的页面和接口一致。

## 三条可以带走的经验

1. **信任边界放在数据层，不是前端。** 前端按钮只是体验，真正的权限判断必须在数据库（RLS、列级授权、触发器、函数）里，并且要在「假设密钥已经泄露」的前提下仍然成立。
2. **服务端该管的字段，写入时直接覆盖。** `created_at` 那个洞就是只做了「检查」没做「覆盖」漏出来的。
3. **把权限写成测试。** 「谁能做什么」写在文档里没人看，写成一条条攻击测试，每次改完跑一遍才踏实。

后面还可以继续做的：留言先审后发、可疑内容自动隐藏、给登录和点赞加频率限制、访客之间的楼中楼回复。这些等真正需要了再说。
