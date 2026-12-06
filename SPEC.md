# dsh-dl-server · 规格 v0.1

> **DLS** — DSH Download Server
> 大肥鱼自己的下载服务器插件
>
> *DLS is all you need*

---

## 0. 定位

一个挂在 DSH 上的**全局下载服务**：跨会话可见、按会话归属、持久化队列、可暂停恢复。

### 现在有谁在做这件事

目前能找到的、跟下载直接相关的 DSH 插件，一共四个：

| 插件 | 做对了什么 | 缺什么 |
| --- | --- | --- |
| **dsh-mt-download** | 16 路 aria2c 并发；aria2 不在时退回 Node 单流；按域名自动补 `Referer`（抖音 / B站 / 小红书 / 微博 / GitHub）；零运行时依赖 | 一次只下一个文件，调用阻塞到结束；没有队列、没有暂停、没有跨会话续传 |
| **dsh-rayburst** | 直接接 Rayburst（aria2-next 内核），断点续传 + 多线程 | 16 KB 薄壳，能力全在外置内核；没有队列、没有归属、没有权限 |
| **dsh-motrix-download** | 复用本机 Motrix，把下载转手给现成的下载器 | 依赖外部 App 常驻；没有队列，没有状态 |
| **dsh-ops-guard** | 在 `tools/pre-execute` 上把 shell 下载命令拒掉，强制统一走 aria2；顺手把文件搜索也换成了 Everything | 只有"拦截"没有"实现" —— 拒掉之后不给替代命令，也没有逃生门；用户被卡住就只能自己绕 |

### 它们的共同形状

```
download_file(url, path)  →  阻塞，等到下完才返回
```

**都是"一次调用、一个文件、一个回合"。** 没有人做队列。

### 四个共同的缺口

```
① 会话结束 / 回合结束  →  下载就断了
② 不能排队、不能暂停、不能恢复
③ 别的会话看不见你在下什么
④ 重启之后什么都没了
```

### DLS 做什么：融于一炉

```
传输      借 dsh-mt-download 的通道策略（aria2 优先，Node 兜底），不重写
编排      借 PCL2 的下载引擎设计（见下）
常驻      队列活在插件生命周期里 —— 活过回合、活过会话、活过重启
全局      所有会话看得见全部任务；只有 owner 能操作进行中的
权限      按会话归属 + 状态分级，没有超级管理员
策略      借 dsh-ops-guard 的 pre-execute 钩子（v2），但留一道逃生门
```

### 从 PCL2 借了什么

PCL2（Plain Craft Launcher 2）的下载器是这个领域里被打磨得最久的实现。抄的是**设计**，不是代码（C# → JS）：

```
片段链表 + 从最大碎片尾部切 40%            而不是均分 N 份
下载源三态：正常 / 只能单线程 / 已禁用       区分「讨厌并发」和「真的坏了」
自适应超时  clamp(平均连接时间,15s,30s) × (1+失败次数)
慢速判死    间隔 > 5s 且速度 < 1 KB/s
镜像 = 字符串替换，但按 URL 特征分支         注定失败的源不去试
超时切换 + 失败提速                          两条触发线
ProgressWeight 的单位是「秒」                进度条在时间维度上匀速
进度曲线 1-(1-p)^0.9                        不卡在 99%
```

### 从 PCL2 没借到的（也就是我们存在的理由）

PCL2 下载器的生命周期止于进程退出 ——

```
它的临时目录在下次启动时会被整个删掉
续传只到「文件级」：下完的跳过，半截的重来
```

对"一次下 500 个库文件"这已经够用；对"下一个 8 GB 的模型"，半截的东西全废。

**DLS 补的就是这一段。**

### DLS 自己的东西（不是借来的）

上面写的都是"站在谁肩上"。**但只堆别人的东西，就只是个拼盘。** 下面这些是这轮设计里新做的：

**① 跨会话的全局视图 + 按会话归属的权限**

DSH 里没人做过。现有下载插件都是"这个会话下的东西，只有这个会话知道"。

```
所有会话看得见全部任务
进行中只有 owner 能操作
完成之后放开（删记录 / 重下）
子代理发起的下载，owner 记父会话，另存 origin 做展示
没有超级管理员
```

**② 跨重启的字节级续传**

```
PCL      会话内字节级；跨会话只有文件级，临时目录下次启动直接清掉
现有插件  没有续传
DLS      状态落库 + 周期性检查点，重启后从断点接着下
```

**③ 暂停要区分原因**

```ts
pauseReason: 'user' | 'session_closed' | 'host_restart'
```

不是"暂停"一个状态，而是**为什么暂停决定要不要自动恢复**：

```
session_closed  会话重开 → 自动续
host_restart    启动之后 → 自动续
user            你亲手停的 → 只能你亲手开
```

**④ `J#1042` —— 短、可读、可排序的 job id**

```
UUID       a3f9c8b1-2c47-...    没法说出口、没法排序、每次调用都吃 token
J#1042     "1042 那个还没完"      能排序、能写日志、能贴进对话
```

序号存在 domain 的 global slot 里，重启不倒退。

**⑤ 清理默认不删文件**

```
allWithoutFiles   记录 + 缓存          ←  默认值
all               记录 + 缓存 + 成品文件  ←  必须显式说出这个词
```

清理是日常动作，删文件是不可逆动作。**两者不该共用一个默认值。**

**⑥ `WaitNoJest` —— 带语义的逃生门**

```
普通 bypass 参数   模型学会一次，以后每次都会加    拦截退化成装饰
WaitNoJest        说出来会显得难为情，而且每次记日志
```

还配一个副产品：**统计这扇门被用了几次**。一个月 30 次，说明主路径有系统性缺陷 —— 那比多加几条提示有用得多。

**⑦ `takeover(reason)` —— 允许破例，但必须留痕**

会话 A 的下载卡死，会话 B 只能干看着。允许接管，但 `reason` 必填、进审计。

**⑧ 生命周期分两层，不假装平台能持久化**

```
运行期   ctx.jobs        白拿控制工具、完成通知、owner 清理、并发上限
持久层   自有 domain     状态机、重启恢复、检查点
```

既不重复实现平台已经做好的部分，也不指望它做它做不到的部分。

### 一句话

> 四个插件各解决了一角，PCL 解决了"下得又快又对"。
> 但这不只是把它们拼起来 ——
> **队列、归属、续传、暂停语义、逃生门**，这些是新的。
>
> DLS：能排队、能续、能看见、有归属，而且知道自己该做什么、不该做什么。
>
> 做到这一步，你只需要这一个 —— 大肥鱼自己的下载插件。
>
> ***DLS is all you need***

---

## 1. 范围

### v1 做

| 项 | 说明 |
|---|---|
| 持久化队列 | 重启后任务还在，能续 |
| 分段 + 断点 | 靠 aria2c；没有就退回 Node 单流 |
| 多会话可见 | 所有会话能看到全部任务 |
| 按会话归属 | 只有 owner 能操作进行中的任务 |
| 暂停 / 恢复 / 取消 | 真正的队列控制 |
| 清理 | 按作用域清记录和缓存 |

### v1 不做

| 项 | 放到 |
|---|---|
| 用户 UI 面板 | v3 |
| 用户操作回传 agent | v3 |
| `pre-execute` 拦截 shell 下载 | v2 |
| 种子 / magnet | v2 |
| 自己的分段引擎（不依赖 aria2） | v2 |
| 内容寻址 / 引用计数 | v2 |

---

## 2. 包结构

**v1 单包**，不做 monorepo 拆分。

```
dsh-dl-server/
├ package.json
├ cordis.patch.yml
├ README.md
└ src/
  ├ index.ts          插件入口：export name / inject / apply
  ├ tools.ts          七个工具的注册
  ├ queue.ts          队列引擎：调度、并发、状态迁移
  ├ transport.ts      传输抽象 + aria2 通道 + Node 兜底
  ├ domain.ts         defineDomain 声明
  └ types.ts          JobRecord / JobState
```

依赖注入声明：

```ts
export const name = 'dsh-dl-server'
export const inject = ['tools', 'storageDomain', 'jobs']
```

---

## 3. 数据模型

### JobRecord

```ts
interface JobRecord {
  /** J#1042 */
  readonly id: string
  /** 单调序号，与 id 中的数字一致 */
  readonly seq: number

  /** 归属：父会话 */
  readonly ownerWorkspace: string      // WorkspaceId (uuid)
  readonly ownerSession: string        // SessionId (uuid)，父会话
  /** 谁发起的（子代理名），仅展示与审计 */
  readonly origin?: string

  /** 下载目标 */
  readonly urls: readonly string[]
  readonly destPath: string

  state: JobState

  readonly createdAt: number
  updatedAt: number

  /** 已知总字节；未知为 -1 */
  bytesTotal: number
  /** 检查点字节（不是实时进度） */
  bytesCheckpoint: number

  /** 最近一次失败原因 */
  lastError?: string
  /** 重试次数 */
  attempts: number

  /** 校验（可选） */
  readonly expectSha256?: string
  /** 完成后的真实大小 */
  finalBytes?: number
}
```

### 状态机

```
queued ──start──▶ running ──done──▶ completed
                    │  ▲
              fail  │  │ resume
                    ▼  │
                  paused
                    │
                    └─cancel──▶ canceled
                    ▲
              cancel └────────┘
```

| 迁移 | 触发 |
|---|---|
| `queued → running` | 调度器取到槽位 |
| `running → paused` | 用户暂停 / 会话关闭 / DSH 重启 |
| `running → completed` | 下载完成且校验通过 |
| `running → failed` | 超过重试上限 |
| `running → canceled` | 用户取消 / owner 会话被删除 |
| `paused → running` | 用户恢复 / 会话重开（可配置） |
| `paused → canceled` | 用户取消 / owner 会话被删除 |

**终态**：`completed` / `failed` / `canceled`。终态不可再迁移（重下 = 新建 job）。

---

## 4. 存储

```ts
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

export const JobDomain = defineDomain({
  name: 'dsh-dl-jobs',
  version: 1,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    jobs: domainTable<JobId, JobRecord>(JobRecordSchema),
  },
  global: {
    initial: { nextSeq: 1 },
    schema: z.object({ nextSeq: z.number().int().positive() }),
  },
})
```

### 为什么是 `per-record`

> 一条 job 坏掉不该让整个队列打不开。

用 `single` 布局时，任何一条记录 schema 校验失败 → **整个 domain 打不开** → 插件废掉。

### 进度不落库

```
状态变化        立即写
字节进度        不写（内存 + 事件）
检查点          每 30 秒写一次
```

理由：进度每秒变几次，每次写都是一个事务；而且 `domain/changed` 事件会被进度刷屏。

---

## 5. 工具清单

### `download_enqueue`

```ts
{
  urls:       string[]          // 多个候选源，按顺序试
  dest:       string            // 绝对路径或目录
  sha256?:    string
  connections?: number          // 默认 16，aria2 上限
  headers?:   Record<string,string>
}
→ { jobId: 'J#1042', state: 'queued' }
```

### `download_status`

```ts
{ id?: string }        // 省略 = 列出全部可见任务
→ {
    jobs: Array<{
      id, state, owner, origin?,
      dest, bytesTotal, bytesDone, speedBps, etaSeconds?,
      url, lastError?, createdAt, updatedAt
    }>
  }
```

### `download_wait`

```ts
{ id: string, timeoutSeconds?: number }    // 默认 60，上限 600
→ { state, bytesTotal, finalBytes?, error? }
```

### `download_pause` / `download_resume` / `download_cancel`

```ts
{ id: string }
→ { id, state }
```

**仅 owner 可调用。**

### `download_cleanup`

```ts
{ scope: 'records' | 'cache' | 'allWithoutFiles' | 'all' }
→ {
    scope,
    removedRecords: number,
    removedCacheFiles: number,
    removedFiles: number,
    freedBytes: number
  }
```

**默认 `allWithoutFiles`。`all` 才删成品文件。**

---

## 6. 权限

```
状态        读       owner 写      非 owner 写
queued      ✅       ✅             ❌
running     ✅       ✅             ❌
paused      ✅       ✅             ❌
completed   ✅       ✅（删记录）    ✅（删记录 / 重下）
failed      ✅       ✅             ✅
canceled    ✅       ✅             ✅
```

**没有超级管理员。** 面板（v3）上的按钮 = 这套规则的另一入口。

### 错误码

| code | 情形 |
|---|---|
| `not-found` | job 不存在 |
| `not-owner` | 非 owner 试图操作 |
| `bad-state` | 状态不允许该操作 |
| `disk-full` | 目标盘空间不足 |
| `url-invalid` | URL 解析失败 |
| `transport-unavailable` | aria2 和 Node 通道都不可用 |

---

## 7. 生命周期与 `ctx.jobs`

**两层分工：**

```
运行期    ctx.jobs.start({ kind: 'download', owner: exec.agent, run })
          → 白拿控制工具、完成通知、owner dispose 清理、并发上限

持久层    自己的 dsh-dl-jobs domain
          → 状态机、重启恢复、检查点
```

### 会话事件的对应

| 事件 | 动作 | 缓存 |
|---|---|---|
| 会话关闭（可重开） | `running → paused`，`reason: session_closed` | 保留 |
| 会话被删除 | `running/paused → canceled` | 清空 |
| DSH 重启 | 启动时把所有 `running` 改成 `paused`，`reason: host_restart` | 保留 |
| 启动扫描 | owner 已不存在的 → `canceled` | 清空 |

**默认行为：暂停。只有 owner 真的不存在了才取消。**

### 恢复

```
paused(session_closed)  →  会话重开时自动恢复（可配置关闭）
paused(host_restart)    →  启动后自动恢复（可配置关闭）
paused(user)            →  只能手动恢复
```

---

## 8. 传输层（v1）

```
① 探测 aria2c
   PATH → MT_ARIA2C_PATH / ARIA2C_PATH → 常见安装位置

② 有 aria2c
   JSON-RPC，多连接分段、断点续传、限速
   由 DLS 拉起，随插件退出而关闭

③ 没有 aria2c
   Node fetch 单流落盘
   慢，但能下完
```

**v1 不自己写分段引擎。** 传输层的差异点不在"多线程"，在"队列和持久化"。

### 为什么分段不是"锦上添花"，而是某些线路上的唯一出路

（2026-11-14 实测，一次路由器排查里量出来的）

同一条家宽、同一个源（清华 TUNA）、同一台电脑，只改并发数：

```
1 条连接    11.88 MB/s   95 Mbps
2 条连接    15.73 MB/s  126 Mbps
4 条连接    27.72 MB/s  222 Mbps   ← 每路仍稳定在 6~7.6 MB/s
```

**总带宽没变，但单条 TCP 被压到了 95 Mbps。** 这是路由器 QoS / 运营商单流整形
的典型特征：**按连接限速，不按总量限速**。

对照：同一台电脑换一个没开 QoS 的 AP，同一源单流就能跑到 **24.80 MB/s（198 Mbps）**
—— 所以不是 TUNA 限流，是那条线路在压单连接。

**这条对传输层选型有直接后果**：

```
单流能跑满时     分段只带来边际收益（aria2 的启动成本反而要摊进去）
单连接被限速时   单流兜底会卡死在限速值上，分段是唯一能突破的手段
```

所以 §11.1 ⑥ 的「按文件大小分档」不只是省开销，它同时是**在这种线路上的逃生通道**：
文件够大才分段，而分段恰好能绕开单连接整形。

反过来说，**单流兜底那条路在限速线路上是没有出路的** —— 这不是实现缺陷，
是"一条 TCP 一条管"的物理现实。检测不到 aria2 时应该在 `download_status` 里
把"只跑单流"这件事讲明白，别让调用方以为下载慢是 DLS 的问题。

---

## 9. 配置

```yaml
dsh-dl-server:
  # 并发
  maxConcurrentJobs: 3
  connectionsPerJob: 16

  # 传输
  aria2Path: ""                  # 留空自动探测
  aria2Port: 16801
  speedLimitKbps: 0              # 0 = 不限
  proxy: ""                      # 例 http://127.0.0.1:65532

  # 存储
  defaultDownloadDir: ""         # 留空 = 工作区下 .dls/
  checkpointSeconds: 30

  # 生命周期
  autoResumeOnSessionReopen: true
  autoResumeOnHostRestart: true

  # 清理
  keepCompletedRecords: 200      # 超过就自动裁剪最老的
```

---

## 10. 挂接点

| 位置 | 用途 |
|---|---|
| `ctx.tools.register(defineTool(...))` | 七个工具 |
| `ctx.storageDomain.open(JobDomain)` | 队列持久化 |
| `ctx.jobs.start({ owner: exec.agent })` | 运行期任务 |
| `ctx.on('domain/changed')` | 队列变更 → 触发调度 |
| `ctx.tools.guard(...)` | **v2**：拦 shell 下载命令 |

---

## 11. 路线

```
v1    队列 + 持久化 + 七个工具 + aria2 传输       ← 已发布
v1.1  余量 / 静默失败 / 会话公平 / 镜像 / 分档     ← 已实现
v1.2  队列去重 / 镜像自证同源                     ← 见 §11.2
v1.3  自定义请求头                                ← 见 §11.3
0.4.1 aria2 缺失必须说出来                        ← 见 §11.4
v2    自研分段引擎 / 代理 / 种子磁力               ← **契约已冻结，见 `SPEC-v2.md`**
v3    用户面板 + 操作回传（agent.inject）
```

> **v2 起以 `SPEC-v2.md` 为准。** 本文 §11 以下记录的是 v1 系列的契约，不再更新；
> v2 重新排过需求（旧的「拦截钩子 / 种子 / 自研分段 / 内容寻址」四项已被 11 路研究改判，
> 理由见 `research/笔记-v2方向评估-重算版.md`）。

**npm 版本与里程碑的对应（给用户看的换算表也在 README 里）：**

```
0.1.x  → v1      0.2.x  → v1.1    0.3.x  → v1.2
1.0.0  → v2      1.1.x  → v3
```

1.0.0 留给 v2：那时才动传输层和工具集合，「工具名与配置项不再破坏性变更」的承诺才立得住。

---

## 11.1 v1.1（已实现）

六项。前两项修 v1 的缺陷，后四项是新增能力。**`transport.js` 只动了「选通道 + 选连接数」这一处，传输逻辑本身没碰。**

### ① 磁盘余量累加检查

入队时不再只看「当前剩余 ≥ 512 MB」，而是：

```
需要 = 512 MB 保底
     + 所有非终态作业还差多少（已知大小用真值，未知按 256 MB 估）
     + 本次作业（expectedBytes 或 256 MB 估）
```

不够就 `QueueError('disk-full')`，错误信息带上 `512 MB 保底 + N MB 已在队列 + M MB 本次 / 只剩 X MB，差 Y MB`。

**为什么**：一次入 20 个任务，每个单看都「够」，加起来写满盘。

### ② 静默失败改成显式

**(a) 断点写失败** —— 原来 `.catch(() => {})` 吞掉，断点没落盘却无人知情，下次续传从旧位置重来，文件就坏了。现在累加 `storage.errors`、记 `lastError`，第 3 次时打一条 `error` 日志，并通过 `download_status` 暴露：

```json
"storage": { "errors": 3, "lastError": "J#12: storage is read-only", "lastAt": 1794283232002 }
```

**(b) 生命周期写失败不再炸** —— `#fail` / `#stopAs` / `#finish` / 孤儿清理 / 启动恢复这些路径改用 `#persist()`，写失败只计数不抛。**这条是测试逼出来的**：存储坏掉时 `close()` 会抛异常，把整个关闭流程打断。

**(c) 目标目录不可写** —— 入队在下载**开始前**就验：从 `destPath` 往上找到第一个存在的目录，`fs.access(W_OK)`。`EACCES/EPERM` → `QueueError('permission-denied')`。`ENOENT` 时继续往上（父目录不存在是正常的，传输时会 `mkdir -p`）。

### ③ 会话级公平（争用才限额）

原来 `#pump()` 是全局 FIFO，只限总数。一个会话占满 3 个槽，别人的小任务干等半小时。

现在：

```
只有 1 个会话在排队   不限额，独占全部槽位（不牺牲单人速度）
≥ 2 个会话在排队     每会话上限 = max(1, floor(maxConcurrentJobs / 2))
                     按会话轮转取，而不是按 seq 全局排队
```

### ④ 镜像表

新文件 `lib/mirrors.js`，纯函数、无网络、无状态。

| URL 特征 | 追加的镜像 |
| --- | --- |
| `huggingface.co/<path>` | `hf-mirror.com/<path>` |
| `github.com/<o>/<r>/releases/download/…` | `ghproxy.net/https://github.com/…` |
| `raw.githubusercontent.com/<path>` | `raw.gitmirror.com/<path>` |
| `files.pythonhosted.org/packages/…` | `pypi.tuna.tsinghua.edu.cn/packages/…` |

约束：**原地址永远排第一**（镜像只是兜底）；**只追加不替换**；已是镜像域名的不再展开；展开结果写进作业记录的 `mirrors` 字段，`download_status` 里能看见用了哪条规则。

> **它证明不了同源。** 第三方镜像可以返回旧版本、HTML 错误页甚至被投毒的字节 —— 只有 `expectSha256` 能证明。⑤ 的冷却只是把「明显坏的」排到后面，防的是无心之失，不是投毒。要更强的保证得做「长度 + ETag 自证同源」（HEAD 两次），留给后续版本。

### ⑤ 失败的镜像冷却

传输层每试完一个 URL 就报 `onUrlResult(url, ok)`，队列按 **host** 记账：

```
同一 host 连续失败 2 次 → 冷却 10 分钟
冷却期内          #orderUrls 把含该 host 的 URL 排到最后
成功一次          计数清零
不持久化          重启归零，避免把临时故障记成永久拉黑
```

`download_status` 暴露 `mirrorHealth: [{ host, fails, cooldownUntil }]`，只列正在冷却的。

### ⑥ 并发按文件大小分档

`transport.js` 的 `planTransfer()`：

```
未知大小    8 连接         ← 保守中间值
< 1 MB     不走 aria2，直连
1–8 MB     4 连接
≥ 8 MB     16 连接（受 connectionsCap 约束）
```

大小从哪来：`transfer()` 先发一次 HEAD 探 `Content-Length`（5 秒超时，失败不算错）。探不到就退回「未知」档 —— 不探就永远分不了档，探失败也不能阻塞下载。

> 依据：同类插件 dsh-smart-dl 的实测（每连接限速 2MB/s，3 轮取中位数）——
> 8MB 文件 x=4 是 6.26 MB/s、x=8 是 11.99；32MB 同样翻倍；2MB 文件 x=2 就到顶。
> 它还记录了不引入 16 的理由：x=16 更快，但容易触发服务器按 IP 限并发。

### 验收（`test/v11.test.mjs`，10 例）

```
镜像展开        原地址在前 / 四条规则 / 幂等 / 未知 host 不动
分档            500KB→直连、4MB→4、50MB→16、未知→8、受 cap 约束
余量累加        1200MB 空闲时，第二条 900MB 任务被拒
目录不可写      EACCES → permission-denied，且发生在传输之前
断点失败        存储只读时 storage.errors 增长并带 lastError
会话公平        单会话可用满槽位；两会话时各拿一个
镜像冷却        失败两次进冷却、成功清零、health 可见
```

---

## 11.2 v1.2 契约（定稿）

两项。**① 是补 v1 留下的口子，② 是把 v1.1 的镜像从「纯字符串替换」升级成「先证明再使用」。**

### ① 队列去重

现在：`enqueue()` 完全不查重。两个会话下同一个文件，各起一条任务，同时往同一个路径写，aria2 还会抢同一个 `.aria2` 控制文件。

#### 判据

**主键是落地路径 `destPath`（归一化后），不是 URL。**

```
归一化 = path.resolve() + Windows 下转小写 + 去掉末尾分隔符
```

为什么不拿 URL 当主键：同一个文件可以有多个 URL（镜像、备用源），URL 不同不代表目标不同；而**两个任务写同一个路径一定是冲突**。

#### 三种情况

| 情况 | 处理 |
| --- | --- |
| dest 相同 + 首个 URL 相同 + **有非终态任务** | **返回已有任务**，`deduplicated: true`，不新建 |
| dest 相同 + 首个 URL 不同 + 有非终态任务 | `QueueError('dest-in-use')` —— 两个源写同一个文件必须由调用方决定谁赢 |
| dest 相同 + 首个 URL 相同 + **已完成且文件还在盘上** | **返回已完成任务**，`deduplicated: true` |
| dest 相同 + 首个 URL 相同 + 已完成但文件没了 | 照常新建 —— 文件被删了就得重下 |
| dest 不同（URL 同或不同） | 照常新建 —— 用户就是要两份副本，这不是重复 |

#### 为什么已完成的也要去重

这是评论区 `宿醉的黑猫` 提的原始问题：「两个会话下同一个文件会不会各下一份」。

只在「非终态」去重的话，A 下完了、B 再要一次，还是会重下一遍 —— 而这时候文件就在盘上，重下纯属浪费。

所以：**已完成 + 同源 + 文件仍然存在（是文件且非零字节）→ 直接返回那条任务。** 文件不在就老老实实重下，不用旧路径糊弄人。

失败和已取消的任务不参与去重：它们没有可交付的结果。

#### 返回值

`download_enqueue` 命中已有任务时，返回里多一个字段：

```json
{ "ok": true, "jobId": "J#12", "state": "running", "dest": "D:\\a.bin", "deduplicated": true }
```

**注意归属**：命中的任务属于发起它的那个会话。去重方**看得见、等得了**（`download_wait`），但**不能暂停/取消** —— 这是 v1 的归属模型，去重不改变它。

### ② 镜像自证同源

v1.1 的镜像是纯字符串替换：`huggingface.co/x` → `hf-mirror.com/x`，直接就当备用地址用。**它证明不了镜像返回的是同一个文件** —— 镜像可以给旧版本、给 HTML 错误页、给被投毒的字节。

#### 规则

传输开始前，对每个候选镜像做一次 HEAD，与原始地址的探测结果比对：

```
原始地址的长度已知时：
  ① 镜像长度必须与原始完全一致
  ② 原始给了 ETag 时，镜像必须也给出 ETag，且归一化后相等
     （归一化 = 去掉弱校验前缀 W/ 、去掉引号、转小写）
  ③ 不满足任一条 → 丢弃该镜像，只用原始地址

原始地址探测失败时（比如被墙，这正是需要镜像的场景）：
  保留镜像但标记 unverified —— 没有基线可比，只能尽力而为
```

#### 代价（如实记录）

- 每个镜像多一次 HEAD 请求（通常 100–300 ms）
- 有些镜像会剥掉 ETag，对这类镜像一律不采用，于是自动镜像在那些站上不生效 —— **有意的取舍，不是遗漏**
- 只对 `urls.length > 1` 的作业做，没有展开镜像的作业零开销

#### 强度说明（必须写进 README）

**ETag 是镜像自己声明的。** 恶意镜像可以照抄原始 ETag 再返回等长但不同的内容，此时长度与 ETag 都对得上，本检查会放行。

所以这道证明防的是**「缓存了旧版本 / 返回了错误页」这类无心之失**，不是防投毒。要防投毒只有 `sha256` —— 调用方从官方文档拿到的摘要，镜像无法伪造。

#### 观测

被丢弃的镜像打一条 `warn` 日志；`download_status` 的 `mirrors` 字段仍列出**入队时展开的全部候选**，另加一个运行期字段说明实际采用情况：

```json
"mirrors": {
  "candidates": [{ "from": "...", "to": "...", "rule": "huggingface" }],
  "verified": ["https://hf-mirror.com/..."],
  "rejected": [{ "url": "...", "reason": "length 1234 != 5678" }]
}
```

### 验收（`test/v12.test.mjs`）

```
去重       同 dest 同 URL 返回同一 jobId；不同 source 报 dest-in-use；
           dest 不同允许两份；终态任务不参与去重
归一化     Windows 大小写 / 结尾分隔符 / .. 折叠后视为同一路径
同源判定   长度不等拒绝；ETag 不等拒绝；ETag 缺失拒绝；都相等通过；
           原始探测失败时保留并标记 unverified
传输        只有通过验证的镜像进入候选列表
```

---
## 11.3 v1.3 契约：自定义请求头（定稿）

**为什么要有这一节**：v1.2 之前 `download_enqueue` 只收 `urls` / `dest` / `sha256`。
可有一类直链，**URL 完全正确也下不了** —— B站媒体 CDN 对不带 `Referer` 的请求一律 403，
某些私有端点要 `Cookie`，个别站点嗅 `User-Agent`。缺这一项，镜像再多也没用。

### ① 参数

`download_enqueue` 增加一个可选参数，**不传就是 v1.2 的行为**：

```json
{
  "urls": ["https://.../43577773026-1-30080.m4s"],
  "dest": "D:/Downloads/video.m4s",
  "headers": {
    "Referer": "https://www.bilibili.com",
    "User-Agent": "Mozilla/5.0"
  }
}
```

同一组 header 对该 job 的**全部候选 URL** 生效（一组镜像共用一套，不支持逐 URL 覆盖）。

### ② 校验：入队时就失败

坏 header 不能等到传到一半才炸。以下一律拒绝，错误码 `header-invalid`，**不建立 job**：

```
名字    必须是 RFC 7230 token（[!#$%&'*+-.^_`|~0-9A-Za-z]+），最长 64
值      必须是字符串，最长 4096
换行    值里出现 \r \n 直接拒绝 —— 否则可以伪造出额外的 header 行
控制符  \u0000-\u0008 \u000B \u000C \u000E-\u001F \u007F 拒绝
重复    同名不同大小写视为重复
数量    最多 32 条
保留名  Host / Content-Length / Transfer-Encoding / Connection /
        Content-Encoding / Range / Accept-Encoding 拒绝
        —— 前六个会破坏传输层的记账，Range 由续传独占
```

`Range` 那条不是洁癖：调用方自己塞 `Range` 会让续传的偏移和实际写入错位，文件静默损坏。

### ③ 透传：三处都要带

```
探测      #probeHead 的 HEAD 请求
aria2     aria2.addUri 的 options.header = ["Name: Value", ...]
单流      fetch 的 headers（Range 由续传负责，不与用户头冲突）
```

**探测那条最容易漏**：镜像同源校验（§11.2）先发 HEAD 再决定收不收。
如果 HEAD 不带 header，镜像会 403 → 长度未知 → 被当成「无法证明同源」丢掉，
于是一个完全正常的镜像在下载前就被排除，错误信息还看不出原因。

### ④ 持久化与脱敏

- header **写进 job 记录**：重启后 resume 还得靠它（签名 URL 没有 `Referer` 就是废纸）
- 但它可能装着 cookie 或 token，所以 **`download_status` / `download_wait` / 入队回执一律只列名字**：

```json
"requestHeaders": ["Referer", "User-Agent"]
```

值只存在于传输层和本地存储，不进日志、不进工具输出。

### 验收（`test/v13.test.mjs`，13 例）

```
校验      换行注入 / 控制符 / 非法名 / 非字符串 / 超量 / 保留名 / 大小写重复
透传      单流通道带 header（HEAD 探测 + GET 下载都验）
          无 header 的同一服务器仍 403（证明用例真的在测 header）
          aria2 通道转成 "Name: Value" 列表；无 header 时不出现该字段
脱敏      输出只有名字；序列化结果里搜不到值
持久化    坏 header 不留下记录；重启后 header 仍在、输出仍脱敏
```

**不做**：不内置站点规则（不硬编码 bilibili 的 Referer）、不做 cookie 管理、不猜 Referer。

---

## 11.4 补丁 0.4.1：aria2 缺失必须说出来

**问题**：没装 aria2 时传输层静默降级到单流。功能正常，速度约 1/10。用户的结论不是"我没装 aria2"，而是"DLS 就这速度"，然后卸载。

**这不是性能问题，是信息问题**：降级本身是对的（必须能下），沉默是错的。

```
检测     findAria2 已经会在 config / 环境变量 / PATH / 常见安装位置里找
行为     找不到 → aria2Missing = true，log 用 warn 级（不是 info）
文案     带上按平台分的安装命令：winget / apt / dnf / pacman / brew
出口     modeInfo() → { mode, aria2Missing, hint }
         由 Queue.health() 带进 download_status 的输出
```

**约束**：

```
不抛错        缺 aria2 不能挡住任何下载
不改行为      仍然降级到单流，只是现在说清楚了
不改体积      不把 aria2 打进 npm 包
              （win-x64 / linux-x64 / linux-arm64 / mac-x64 / mac-arm64 六份，
               压缩约 15 MB；且 aria2 是 GPLv2，混进 MIT 包要连带源码与许可）
```

**验证**：`test/aria2-hint.test.mjs` 五个用例 —— 平台文案、降级不抛错、warn 级别、hint 透出、health 带出、旧桩不崩。

**后续可选**：首次运行时用 DLS 自己下载 aria2 到插件家目录（平台对应的静态构建 + 校验和）。留到 0.5 再说，先把"说出来"做到。

---
## 12. 验收标准（v1）

```
1. enqueue 一个大文件 → status 能看到进度 → 完成
2. 下到一半 pause → resume → 接着下（不重头）
3. 下到一半关 DSH → 重开 → 任务还在，变 paused
4. 重开后 resume → 从检查点继续
5. 会话 A 的 job，会话 B 调 pause → not-owner
6. 会话 B 调 status → 能看到 A 的 job
7. cleanup(allWithoutFiles) → 记录没了，文件还在
8. cleanup(all) → 文件也没了
9. 没装 aria2c → 自动退回 Node 单流，仍能完成
10. 目标盘空间不足 → 入队时直接 disk-full
```

---

## 附：已核实的 API

```ts
// @deepseek-ai/dsh-tools
ctx.tools.register(definition: ToolDefinition, options?): () => void
ctx.tools.guard(guard: ToolGuard): () => void
defineTool(spec)                                   // packages/core/tools/src/schema.ts:555

// @deepseek-ai/dsh-jobs
ctx.jobs.start(spec: JobSpec): JobId

// @deepseek-ai/dsh-storage-domain
defineDomain(spec): S                              // packages/storage/storage-domain/src/spec.ts:107
domainTable<K, V>(schema)                          // 同文件:91

// 会话与工作区
ctx.sessions.scopeOf(ctx): SessionId | undefined
ctx.sessions.subagentAddress(id) → { kind:'subagent', parentSessionId, ... }
```

---

*SPEC v0.1 · 2026-11-08*