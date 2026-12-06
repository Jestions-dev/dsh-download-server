# lib/engine — 自研分段引擎

替掉 aria2 的那一半。纯 Node，零运行时依赖，没有外部进程。

## 模块

```
segments.js   进度模型：切法签名 + 每段下了多少          （纯逻辑，不碰 IO）
store.js      part 文件、原子布局、顺序拼接              （只碰磁盘）
fetcher.js    一次 HTTP 请求对不对                       （只碰网络）
quota.js      每 host 连接预算：429 退档、冷静、恢复      （只算配额，不发请求）
index.js      协调器：谁先谁后、失败了怎么办、校验         （不碰字节细节）
```

依赖方向是单向的：`index → {fetcher, store, segments, quota}`，其余互不认识。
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
读超时      idleTimeoutMs 内没有新字节     抓「连接开着但不来」
窗口速率    掉到自己基线的比例            抓「有字节但塌了」
```

前者抓不到变慢，后者抓不到挂死。合并成一个「慢」的判断，就一定会漏掉一种。
**漏掉的那种就是「看起来在跑」。**

速率那一档分两层，是实测逼出来的：

```
collapsed    < 基线的 20%，1 个窗口就动手
             代理实测 17.5 分钟 / 1.2 GB 处塌到 3%，而且停滞窗口是 0 ——
             读超时永远不触发，等下去只是干耗

degraded     < 基线的 60%，且持续 10 分钟
             抓「降了一半但一直不断」：它不触发崩塌阈值，却能把总时长拖到两倍
```

基线是**本次请求内**的最大窗口速率，跨请求不保留 —— 重连之后的连接要重新爬坡
（实测约 340 秒回到稳态），拿旧基线去比会立刻误判成崩塌。

### ⑤ 崩塌是重连，不是失败

`collapsed` / `degraded` 不走 `segmentAttempts`，走 `maxReconnects`（默认 50）。

理由很实在：一个两小时的代理下载塌七八次是常态，如果每次都算一次失败，
第四个崩塌就足以让整个作业失败 —— 而那正是代理线路上最不该发生的事。
重连时**不换源**（同一个源自己的问题，换源没意义），从 part 文件的偏移接着取，
退避 1s 起、每次加 1s、最多 5s。

## 错误码与处置

`SegmentError.code` 决定协调器怎么做，**不要靠 message 匹配**。

| code | 含义 | 协调器处置 |
|---|---|---|
| `range-ignored` | 服务器回 200，但我们有已下数据 | 清掉该段，从 0 重来 |
| `range-mismatch` | Content-Range 起点/416/多给 | 清掉该段，换源重来 |
| `total-mismatch` | 总长变了，文件被替换 | 整个 job `file-changed`，不用旧段拼新文件 |
| `stall` | 读超时 | 重试（可能换源） |
| `collapsed` | 速率塌到基线的 20% 以下 | **重连**，不换源、不算失败 |
| `degraded` | 速率长期低于基线的 60% | **重连**，不换源、不算失败 |
| `http` | 其它状态码，带 `status` | 重试 / 换源；`status === 429` 额外触发配额退档 |
| `content-encoding` | 服务器硬压（gzip/br），不是 identity | 重试 / 换源。**绝不能把这些字节当正文写** |

## 代理（`lib/http.js` + `lib/proxy.js`）

引擎本身不知道代理，它只接受一个 `dispatcher`；**探测与传输必须拿到同一个**。

```
构造      new ProxyAgent(url) / EnvHttpProxyAgent（读 env 与 NO_PROXY）
传入      Engine({ dispatcher })、Transport({ dispatcher })
每处请求   probeSource、fetchSegment、transport 的 HEAD 与直连兜底
```

两条踩过的坑，都写进了 `lib/http.js` 的注释：

```
① 不能用全局 fetch
   Node 把 undici 编译进内核，那是另一份；用户态 dispatcher 传给它
   会得到 "invalid onRequestStart method" —— 只在配了代理时才炸，平时看不出来
② http 目标走 absolute-form，https 目标才走 CONNECT
   只实现 CONNECT 的测试代理会回 400，看起来像"代理坏了"
```

## 压缩与 Range 不兼容（`content-encoding`）

**每个请求都必须带 `accept-encoding: identity`。** 这不是优化，是正确性要求。

实测 `raw.githubusercontent.com`（2026-12-06）：

```
HEAD  + gzip        → Content-Length: 222528, Content-Encoding: gzip
HEAD  + identity    → Content-Length: 956452
GET   + Range + gzip→ Content-Range: bytes 0-99/222528
```

分母变小了，说明 **Range 的偏移落在压缩流上**。按偏移取回来顺序拼接，
得到的是一个 `.bin` 文件名的 gzip 正文：长度对、内容错，正是三条底线里的第一条。

Node 的 `fetch` 默认发 `accept-encoding: gzip, deflate`，所以这条得显式压掉，
三处都要：`fetcher.js`（取段）、`index.js` 的 `probeSource`（探测）、
`transport.js` 的 `#probeHead` 与直连兜底。**探测端和取段端必须一致** ——
否则两边算出的总长不同，会被误判成「远端换了文件」。

发现它的经过：GitHub raw 的下载一直报 `file-changed`，
而那个 URL 的 HEAD / Range 单独看都是标准的 956452。

协调器级错误：`segment-exhausted`（某段试满次数）、`file-changed`、`content-mismatch`（sha256 不符）、`stream-failed`（单流兜底也失败）。

## 续传门（`sameSource`）

问的是「这次的源头，和上次记下的，还是同一个文件吗」。

```
比什么   总长 / ETag / Last-Modified
跟谁比   跟**上一次探到的**比，不是跟磁盘上的比 ——
         part 是按 job 存的，它自己是哪个版本的文件说不出来
缺一边   放行。镜像常常不吐 ETag，不该因为对方少给一个头就把好源判死
判出来   抛 file-changed。队列收到后清掉 part、清掉校验值，从零重下，
         而且**不算一次失败**（重试同一个断点没有意义）
```

为什么必须有：远端把文件换成等长的新版本，续传会把新尾巴接在旧头上，
长度对、内容错。**长度抓不到等长替换，那种只有 sha256 能证明**（那是调用方的事）。

## 源归因（`sources`）

每条 host 交付了多少字节、成功几次、失败几次。

```
为什么记   分段并发时「谁在干活」不是看得出来 ——
           8 条并发可能来自 3 个镜像，其中一条只贡献了几百 KB。
           出事时得能回答「该怀疑谁」
什么时候写  实时随 onProgress 上报；checkpoint 与成功返回时各落一次盘
重启之后    还在。能回答「这个文件是从哪来的」
```

## per-host 配额（quota.js）

起因是实测：**服务器按 IP 限并发**。Hetzner 对 8 条并发区间回了 6 个 429，OVH 回了 5 个。无脑开满等于白丢请求。

```
全局信号量    3 个 job × 8 条 = 24，没有全局上限时更多 job 就是更多连接
每 host 池    每条 host 一个上限，被 429 教过就记住
```

三条不能动的规矩：

```
① 先占 host 槽，再占全局槽
   反过来，一个被限流的 host 上排队的请求会握着全局槽把别的站点饿死

② 429 折半，但同一个冷静期内只折一次
   一次开满会同时回来好几个 429；每个都折的话 8 会一路掉到 1，比真实上限还低

③ 恢复是每过一个窗口加一格，不是冷静期一过就加满
   否则就是「撞限流 → 退 → 加满 → 再撞」
```

学到的上限**不持久化**，重启归零 —— 临时故障不该变成永久拉黑，和镜像冷却是同一个取舍。
`download_status` 的 `quota` 字段能看到每条 host 当前的上限、占用和冷静剩余。

## 两个容易踩的坑（都踩过）

**并发认领。** 多 worker 同时调 `set.next()` 会拿到同一个段，各写一份、各 advance 一次，
簿记翻倍并越过段长。`index.js#drain` 里用 `claimed` 集合挡这个 —— **别删**。

**探不到总长时走单流。** `probeTotal` 返回 -1 就没法切段，改走一条流。
两套检测仍然生效，只是没有分段收益。这条路径同样会写 `.part` 再改名。

## 测试

```
test/engine-segments.test.mjs     18 例   切段、进度、恢复、垃圾判定
test/engine-store.test.mjs        16 例   原子写、偏移核对、拼接拒绝残缺
test/engine-fetcher.test.mjs      18 例   六种坏服务器 + 两套检测（含崩塌与慢性降级）
test/engine-quota.test.mjs        17 例   配额规则 + 端到端退档 + 显式请求抬高上限
test/engine-coordinator.test.mjs  12 例   端到端、重试、续传、换文件、单流
test/engine-reconnect.test.mjs     2 例   崩塌后重连、重连上限
test/engine-encoding.test.mjs      3 例   压缩与 Range 不兼容
test/engine-gate.test.mjs         11 例   校验值归一化、判定、等长替换拦截（需插件侧 queue）
test/engine-sources.test.mjs       4 例   归因计数与落盘（需插件侧 queue）
```

前七个属于引擎本身，可以单独发成 `dsh-dl-engine`；后两个测的是和插件队列的集成，
只在本仓库里跑。

跑：`node --test test/engine-*.test.mjs`

## 还没做

```
代理（env proxy）                     v2.1
失败原因的汇总（现在散在 lastError 与 segment-error 事件里）
```
