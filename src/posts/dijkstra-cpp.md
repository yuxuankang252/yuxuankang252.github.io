---
title: 用 C++ 写透 Dijkstra：从朴素实现到堆优化
date: 2026-12-17
tags: [C++, 算法, 图论]
summary: 用 C++17 从零实现单源最短路 Dijkstra：邻接表存图、朴素 O(V²) 与优先队列 O((V+E)log V) 两版代码、路径还原、常见坑和完整测试用例。
---

最短路是图论里最常用的工具之一：导航算最快路线、网络里算最小延迟、游戏里算寻路，背后都是它。Dijkstra 是最经典的单源最短路算法，思路不复杂，但真正写对、写快、不踩边界坑，还是值得单独梳理一遍。

这篇用 C++17 从零实现两版 Dijkstra：朴素版和堆优化版，最后给出可直接编译运行的完整代码。

## 问题定义与适用条件

给定一张有向图（无向图把每条边拆成两条有向边即可），边权非负，求从起点 `s` 到所有点的最短距离。

Dijkstra 成立的前提是**边权非负**。如果存在负权边，贪心选出的「当前最近点」可能被后面的负边推翻，这时应该用 Bellman-Ford 或 SPFA。

```text
       2        1        1        3
  1 --------> 2 -----> 3 -----> 4 -----> 5
  |                      ^
  |          5           |
  +----------------------+
```

上面这张图里，从 1 出发：到 2 是 2，到 3 是 3（1→2→3），到 4 是 4，到 5 是 7。

## 图的存储：邻接表

竞赛和工程里最常用的是 `vector<vector<Edge>>`：

```cpp
struct Edge {
    int to;
    long long w;
};

vector<vector<Edge>> g(n + 1);
g[u].push_back({v, w});   // 有向边 u -> v，权重 w
// 无向边再加一条 g[v].push_back({u, w});
```

空间复杂度 `O(V + E)`，遍历某个点的所有出边就是扫一遍 `g[u]`，比邻接矩阵省得多。

## 核心思想：贪心 + 松弛

维护一个 `dist` 数组，`dist[u]` 表示从起点到 `u` 的当前最短距离，初始时 `dist[s] = 0`，其余为无穷大。

每一轮从未确定的点里选出 `dist` 最小的点 `u`，此时 `dist[u]` 就已经是最终答案；然后用 `u` 的每条出边去更新邻居：

```text
如果 dist[u] + w(u, v) < dist[v]：
    dist[v] = dist[u] + w(u, v)
```

这个「用 u 更新 v」的动作叫**松弛**。因为边权非负，后面再出现的路径不可能比当前最近的 `dist[u]` 更短，所以每轮选出的点可以放心地标记为已确定。

## 版本一：朴素 O(V²)

适合稠密图，或者点数很小的时候。每一轮用线性扫描找最小值：

```cpp
using ll = long long;
const ll INF = numeric_limits<ll>::max() / 4;

vector<ll> dijkstra_dense(int n, const vector<vector<Edge>>& g, int s) {
    vector<ll> dist(n + 1, INF);
    vector<char> used(n + 1, false);
    dist[s] = 0;

    for (int it = 0; it < n; ++it) {
        int u = -1;
        for (int v = 1; v <= n; ++v) {
            if (!used[v] && (u == -1 || dist[v] < dist[u])) {
                u = v;
            }
        }
        if (u == -1 || dist[u] == INF) break;   // 剩下的点不可达

        used[u] = true;
        for (const auto& e : g[u]) {
            if (dist[e.to] > dist[u] + e.w) {
                dist[e.to] = dist[u] + e.w;
            }
        }
    }
    return dist;
}
```

外层循环 `V` 次，内层找最小点 `O(V)`、松弛所有出边合计 `O(E)`，总复杂度 `O(V² + E)`。当 `V` 到 `5000` 左右还能接受，再大就慢了。

## 版本二：堆优化 O((V+E)log V)

朴素版慢在「每轮都线性扫描找最小 `dist`」。把这一步换成小根堆，就能在 `O(log V)` 内取出当前最近的点：

```cpp
struct Node {
    ll d;
    int u;
    bool operator>(const Node& other) const {
        return d > other.d;
    }
};
```

主循环：

```cpp
vector<ll> dijkstra(int n, const vector<vector<Edge>>& g, int s) {
    vector<ll> dist(n + 1, INF);
    priority_queue<Node, vector<Node>, greater<Node>> pq;

    dist[s] = 0;
    pq.push({0, s});

    while (!pq.empty()) {
        auto [d, u] = pq.top();
        pq.pop();

        if (d != dist[u]) continue;   // 懒惰删除：跳过堆里的过期记录

        for (const auto& e : g[u]) {
            if (dist[e.to] > d + e.w) {
                dist[e.to] = d + e.w;
                pq.push({dist[e.to], e.to});
            }
        }
    }
    return dist;
}
```

这里没有 `used` 数组，靠的是**懒惰删除**：同一个点可能被多次压进堆，弹出时如果 `d != dist[u]`，说明这是之前算出的旧距离，直接丢掉即可。每条边最多触发一次入堆，所以堆里最多 `O(E)` 个元素，总复杂度 `O((V+E) log V)`。

如果不想自定义 `Node`，也可以用 `priority_queue<pair<ll, int>, vector<pair<ll, int>>, greater<>>`，`pair` 会先按距离再按点编号比较。

## 路径还原

只求距离还不够，很多时候要输出具体路线。加一个 `prev` 数组记录「`v` 是从哪个点松弛过来的」：

```cpp
vector<int> prev(n + 1, -1);

// 松弛成功时顺手记录
if (dist[e.to] > d + e.w) {
    dist[e.to] = d + e.w;
    prev[e.to] = u;
    pq.push({dist[e.to], e.to});
}
```

最后从终点倒着往回走，再反转：

```cpp
vector<int> restore_path(int s, int t, const vector<int>& prev) {
    vector<int> path;
    for (int v = t; v != -1; v = prev[v]) {
        path.push_back(v);
        if (v == s) break;
    }
    if (path.empty() || path.back() != s) return {};   // 不可达
    reverse(path.begin(), path.end());
    return path;
}
```

## 完整可运行代码

下面这份代码读入 `n m s`（点数、边数、起点）和 `m` 条有向边 `u v w`，输出起点到每个点的最短距离，并打印到最后一个点的路径：

```cpp
#include <bits/stdc++.h>
using namespace std;

using ll = long long;
const ll INF = numeric_limits<ll>::max() / 4;

struct Edge {
    int to;
    ll w;
};

struct Node {
    ll d;
    int u;
    bool operator>(const Node& other) const {
        return d > other.d;
    }
};

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);

    int n, m, s;
    cin >> n >> m >> s;

    vector<vector<Edge>> g(n + 1);
    for (int i = 0; i < m; ++i) {
        int u, v;
        ll w;
        cin >> u >> v >> w;
        g[u].push_back({v, w});
    }

    vector<ll> dist(n + 1, INF);
    vector<int> prev(n + 1, -1);
    priority_queue<Node, vector<Node>, greater<Node>> pq;

    dist[s] = 0;
    pq.push({0, s});

    while (!pq.empty()) {
        auto [d, u] = pq.top();
        pq.pop();
        if (d != dist[u]) continue;

        for (const auto& e : g[u]) {
            if (dist[e.to] > d + e.w) {
                dist[e.to] = d + e.w;
                prev[e.to] = u;
                pq.push({dist[e.to], e.to});
            }
        }
    }

    for (int i = 1; i <= n; ++i) {
        cout << (dist[i] == INF ? -1 : dist[i]) << (i == n ? '\n' : ' ');
    }

    // 还原起点到 n 的路径
    if (dist[n] != INF) {
        vector<int> path;
        for (int v = n; v != -1; v = prev[v]) {
            path.push_back(v);
            if (v == s) break;
        }
        reverse(path.begin(), path.end());
        for (int i = 0; i < (int)path.size(); ++i) {
            cout << path[i] << (i + 1 == (int)path.size() ? '\n' : ' ');
        }
    }
    return 0;
}
```

用文章开头那张图测试：

```text
5 6 1
1 2 2
1 3 5
2 3 1
2 4 4
3 4 1
4 5 3
```

输出：

```text
0 2 3 4 7
1 2 3 4 5
```

## 常见坑

| 坑 | 说明 | 处理 |
| --- | --- | --- |
| `INF` 设得太小 | 路径和超过 `int` 范围，或者 `INF + w` 溢出 | 用 `long long`，`INF = LLONG_MAX / 4` |
| 忘记跳过过期堆元素 | 同一个点被多次入堆，旧距离也会参与松弛 | 弹出时检查 `d != dist[u]` |
| 负权边 | 贪心结论失效，结果可能错误 | 改用 Bellman-Ford / SPFA |
| 重边与自环 | 同一对点之间有多条边 | 不用特判，松弛自然会取更小值；自环 `w >= 0` 不会更新 |
| 复杂度搞混 | 堆里最多 `E` 个元素，不是 `V` 个 | 复杂度记 `O((V+E) log V)` |
| 只需要最短距离时也存 `prev` | 多占一点内存，问题不大 | 需要输出路径时再维护即可 |

几个延伸：

- **0-1 边权**：把堆换成双端队列，就是 `0-1 BFS`，复杂度降到 `O(V + E)`。
- **多源最短路**：把所有源点距离设为 0 一起入堆即可，等价于建一个超级源点。
- **最短路计数**：松弛成功时 `cnt[v] = cnt[u]`，距离相等时 `cnt[v] += cnt[u]`。

## 小结

Dijkstra 的骨架就三句话：**每轮取当前最近的点、用它松弛所有出边、堆优化时跳过过期记录**。朴素版好写好懂，堆优化版适合稀疏大图；真正写的时候把 `long long`、`INF`、过期元素这三处处理好，基本就不会出问题。
