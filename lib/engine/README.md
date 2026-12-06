# lib/engine — 自研分段引擎

替掉 aria2 的那一半。纯 Node，零运行时依赖，没有外部进程。

## 模块

```
segments.js   进度模型：切法签名 + 每段下了多少          （纯逻辑，不碰 IO）
store.js      part 文件、原子布局、顺序拼接              （只碰磁盘）
fetcher.js    一次 HTTP 请求对不对                       （只碰网络）
index.js      协调器：谁先谁后、失败了怎么办、校验         （不碰字节细节）
```

依赖方向是单向的：`index → {fetcher, store, segments}`，其余互不认识。
**改任何一块之前先看这个方向** —— 跨层调用是这套东西最容易烂掉的地方。

## 四条不变量

这几条不是风格偏好，每一条都对应一种已经付出过代价的失败。

### ① 进度的事实来源是 part 文件的长度，不是簿记

`SegmentSet.parts` 只是随 job 走的簿记。恢复时**必须**走：

```js
set.adoptDiskLengths(await store.lengths(count))   // 磁盘覆盖簿记
```

反例（真实存在）：预分配单文件之后，`stat.size !== total` 恒等于 `false`，
完成判据变成恒真；清单和数据又都没有 fsync 屏障。见 `research/笔记-…ollamadou`。

### ② 拿不到进度记录就整份作废，不猜

`SegmentSet.restore` 只在「布局签名一致 **且** parts 合法」时才复用。
少一样就 `reset: true`，调用方删掉整个 part 目录。**重下比猜便宜。**

### ③ 服务器无视 Range 时，有已下数据就必须从头重来

`fetcher` 遇到 `200 + start > 0` 直接抛 `range-ignored`，一个字节都不写。
按追加处理会产出「长度对、内容错」的文件 —— 这是最阴的失败模式。

### ④ 两套检测独立，不能合并

```
读超时      idlyTimeoutMs 内没有新字节     抓「连接开着但不来」
窗口速率    连续 N 窗低于自己基线的 k 倍    抓「有字节但塌了」
```

前者抓不到变慢，后者抓不到挂死。合并成一个「慢」的判断，就一定会漏掉一种。
**漏掉的那种就是「看起来在跑」。**

## 错误码与处置

`SegmentError.code` 决定协调器怎么做，**不要靠 message 匹配**。

| code | 含义 | 协调器处置 |
|---|---|---|
| `range-ignored` | 服务器回 200，但我们有已下数据 | 清掉该段，从 0 重来 |
| `range-mismatch` | Content-Range 起点/416/多给 | 清掉该段，换源重来 |
| `total-mismatch` | 总长变了，文件被替换 | 整个 job `file-changed`，不用旧段拼新文件 |
| `stall` | 读超时 | 重试（可能换源） |
| `slow` | 窗口速率持续偏低 | 重试（可能换源） |
| `http` | 其它状态码 | 重试 / 换源 |

协调器级错误：`segment-exhausted`（某段试满次数）、`file-changed`、`content-mismatch`（sha256 不符）、`stream-failed`（单流兜底也失败）。

## 两个容易踩的坑（都踩过）

**并发认领。** 多 worker 同时调 `set.next()` 会拿到同一个段，各写一份、各 advance 一次，
簿记翻倍并越过段长。`index.js#drain` 里用 `claimed` 集合挡这个 —— **别删**。

**探不到总长时走单流。** `probeTotal` 返回 -1 就没法切段，改走一条流。
两套检测仍然生效，只是没有分段收益。这条路径同样会写 `.part` 再改名。

## 测试

```
test/engine-segments.test.mjs     18 例   切段、进度、恢复、垃圾判定
test/engine-store.test.mjs        16 例   原子写、偏移核对、拼接拒绝残缺
test/engine-fetcher.test.mjs      16 例   六种坏服务器 + 两套检测
test/engine-coordinator.test.mjs  12 例   端到端、重试、续传、换文件、单流
```

跑：`node --test test/engine-*.test.mjs`

## 还没做

```
per-host 配额（429 探测 + 槽池）      v2.0 第 6 项
源归因（哪条 URL 交付了哪些字节）      v2.0 第 5 项
续传门（length + ETag + Last-Modified）v2.0 第 3 项，部分在 total-mismatch 里
代理（env proxy）                    v2.1
接进 queue.js 替换 transport          v2.0 第 7 项
```
