# dsh-dl-server

[English](README.md) | 中文

**DLS** — DSH Download Server
大肥鱼自己的下载服务器插件

> 下载不该活在会话里。

<p align="center">
  <img src="https://img.shields.io/badge/%E7%99%BD%E9%A5%AD-powered-EBCB8B?labelColor=2B2B3D" alt="白饭供能" />
  <img src="https://img.shields.io/badge/%E5%BC%95%E6%93%8E-%E8%87%AA%E7%A0%94-2B2B3D" alt="引擎：自己写的，不是套壳" />
  <img src="https://img.shields.io/badge/DSH-plugin-2B2B3D" alt="DSH 插件" />
  <img src="https://img.shields.io/badge/aria2-optional-D97757" alt="aria2 可选" />
  <br />
  <a href="https://github.com/Jestions-dev/dsh-download-server/actions/workflows/test.yml"><img src="https://github.com/Jestions-dev/dsh-download-server/actions/workflows/test.yml/badge.svg?branch=main" alt="测试" /></a>
  <a href="https://www.dsh.so/artifact/dsh-download-server/?ref=badge"><img src="https://cdn.dsh.so/badge/dsh-download-server.svg" alt="dsh.so 风险" /></a>
  <a href="https://www.dsh.so/artifact/dsh-download-server/?ref=badge-install"><img src="https://cdn.dsh.so/badge/install/dsh-download-server@0.2.3-alpha.2.svg" alt="dsh.so 安装验证" /></a>
  <br />
  <a href="https://www.npmjs.com/package/dsh-dl-server"><img src="https://img.shields.io/npm/v/dsh-dl-server" alt="npm 版本" /></a>
  <a href="https://www.npmjs.com/package/dsh-dl-server"><img src="https://img.shields.io/npm/dt/dsh-dl-server?label=total%20downloads" alt="累计下载" /></a>
  <a href="https://dshopen.org/zh/plugins/dsh-dl-server/"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fdshopen.polang.workers.dev%2Fbadge%2Fdsh-dl-server.json" alt="Open Plugin Market" /></a>
  <a href="https://github.com/Jestions-dev/dsh-download-server/stargazers"><img src="https://img.shields.io/github/stars/Jestions-dev/dsh-download-server" alt="GitHub star" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/npm/l/dsh-dl-server" alt="许可证" /></a>
</p>

![DLS — DeepSeek Harness 常驻下载队列，支持分段并行、断点续传和分片校验](https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/art/hero.zh.gif)

## 装

### 方式一：界面（推荐）

```
设置 → 插件 → 安装第三方插件 → 添加插件
```

输入框里填 **`dsh-dl-server@0.10.17`**，确认，然后**重启一次 DSH**。

### 方式二：命令行

```sh
dsh plugin add dsh-dl-server@0.10.17
```

> **带上版本号。** `0.1.0` 把 `@deepseek-ai/dsh-storage-domain` 声明成了普通依赖，pnpm 会给插件装第二份，服务和宿主对不上、插件挂不住（全部 `pending`）。0.1.1 改成 `peerDependencies` 已修复。
>
> 另外 pnpm 会缓存 registry 元数据 —— 不带版本号时可能仍然解析到旧版本。

> `dsh` 需要先在 PATH 里。桌面版自带的那份在
> `…\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`，没加过 PATH 的话用方式一。

**要求 DSH 0.2.1-rc.1 或以上（声明的最低版本；已从 0.2.1-rc.5 起实测）、Node 22.15.0 或以上，不设 DSH 版本上限。**

**aria2 是可选的，而且现在真的能用。** 分段下载来自 DLS 自己的引擎，什么都不装也能下。如果你装了 aria2、想让某一条作业走它（引擎处理不好某个文件时的逃生舱），给 `download_enqueue` 传 `channel: "aria2"`。守护进程第一次用的时候才启动，其余时间不占端口、不占内存。

想留着这个选项：

| 平台 | 装 aria2 |
| --- | --- |
| Windows | `winget install aria2.aria2` |
| Ubuntu / Debian | `sudo apt install aria2` |
| Fedora | `sudo dnf install aria2` |
| Arch | `sudo pacman -S aria2` |
| macOS | `brew install aria2` |


---

## 采用情况

数字来自 npm 和 GitHub 本身，谁都能自己核对。

| | |
| --- | --- |
| **npm 下载** | [![npm total downloads](https://img.shields.io/npm/dt/dsh-dl-server?label=total%20downloads)](https://www.npmjs.com/package/dsh-dl-server) |
| **Star** | [![GitHub star](https://img.shields.io/github/stars/Jestions-dev/dsh-download-server)](https://github.com/Jestions-dev/dsh-download-server/stargazers) —— 大部分来自[首发视频](https://www.bilibili.com/video/BV1gzWn66ES5)（约 4,600 播放、244 评论）带的一波，[v1.x 完结那条](https://www.bilibili.com/video/BV1gisV6pEqu)另有约 1,700 |
| **Issue** | 开过 4 条、关了 4 条 —— 每一条关于传输层的反馈都变成了一个版本 |
| **收录** | [`awesome-dsh-plugin`](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)（26.5k ★）：[加入](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/13350) · [描述更新](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/21381) ／ **已上架[开放插件市场](https://dshopen.org/zh/plugins/dsh-dl-server/)**（2026-12-12） |
| **审查** | 静态安全审查通过 —— 市场页上标着 `✅ 已审查`，记录对应 v0.9.25 |

那一波 star 值得说清楚：**视频不再新之后，安装量还在持续进来** —— 这是一次性刷量解释不了的部分。这个工具很安静，装了就用，不多话。

---

> **v2 进行中 —— 见 [0.5.x 新增了什么](#05x-新增了什么) 和 [0.6 – 0.9 新增](#06--09-新增)。**
> 传输层已经换成 DLS 自己的分段引擎；aria2 降为可选、懒启动的兜底。
> v2 还差的是给人用的界面（v3）。
>
> 冻结的范围见 [SPEC-v2.md](SPEC-v2.md)；引擎的四条不变量和错误处置见
> [lib/engine/README.md](lib/engine/README.md)。

---

## 让 agent 真的会用它

**agent 不会自己发现一个没被告诉过的工具。** 面对「下载这个文件」，它的默认反射是
`curl` / `wget` / 普通 fetch —— 这些东西在它的训练里出现过几万次，DLS 零次。

装完却永远不被调用，是这类插件最常见的死法，而它看起来跟「插件坏了」一模一样。

所以从 0.9.24 起，插件会在每次请求的系统提示里自动放一行，还会附上正在下载的任务进度。
如果是旧版本，或者想再加强一点约束，可以把下面这段粘进你的全局 `AGENTS.md`：

```markdown
## 下载

![常驻队列将任务分发至 HTTP 分段传输与 BT 分片校验，检查后交付文件](https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/dls-factory.gif)

[查看完整架构图、传输热力图、断点恢复测试与文件交付流程](https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/dls-architecture.png)

用户要下载文件、`.torrent` 或 magnet 时，直接用 DLS（`download_enqueue`）—— 不分大小，
小文件和单连接下载也照用。不要先用 curl / wget / PowerShell / 普通 fetch 去探链接：
探测、看大小和 Range 支持、分段、重试、镜像回退和续传都交给 DLS。agent 自己的一次性
网页 / 文本获取仍可用普通 fetch。

`download_enqueue` 入队立刻返回 `J#1042`。要等结果用 `download_wait`（默认等 60 秒）；
用户插话时它会及时返回（`interrupted: true`），下载继续在后台跑，先回用户，再按需接着等。
不要连发 `download_status`——会撞上重复调用检测。需要 Referer / Cookie / User-Agent 的源，
在 `download_enqueue` 里传 `headers`。
```

就这么两句。装上不等于会用，告诉他们才算。

---

## 一次下载怎么走

![常驻队列将任务分发至 HTTP 分段传输与 BT 分片校验，检查后交付文件](https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/dls-factory.gif)

![DLS 架构与本地传输轨迹：HTTP 分段进度、BT 分片校验、恢复轨迹与交付流程](https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/dls-architecture.png)

任务先持久化，再分发到 HTTP 分段下载或 BT 分片校验；检查通过之前不会交付成品。下半部分是
本地回环实测（HTTP，以及只用本地 web seed 的 BT）、独立的小文件恢复测试和交付流程；它是机制示意，
不是协议速度对比。

---

## 种子 / 磁力

同一个 `download_enqueue` 收三种源：HTTP(S) 文件、一个返回 `.torrent` 的 HTTP(S) 地址、`magnet:` 链接。
第一种走自研的分段引擎；后两种变成一个**种子任务**，走另一套引擎（`lib/bt/`）——因为它对「进度」的定义完全不同。

```
download_enqueue urls: ["magnet:?xt=urn:btih:…&tr=udp://tracker.example:1337/announce"] dest: "D:/out/debian.iso"
download_enqueue urls: ["https://cdimage.debian.org/…/debian-13.8.0-amd64-netinst.iso.torrent"] dest: "D:/out"
download_enqueue urls: ["https://host/path/torrent/"] kind: "torrent" dest: "D:/out/arch.iso"   ← 地址不带 .torrent 后缀
download_enqueue urls: ["https://host/file.torrent"] kind: "file" dest: "D:/out/file.torrent"    ← 只想把种子文件存下来
```

**协议栈是自己写的，不是引库。** `webtorrent` 39 个直接依赖且一个字节的 piece 状态都不落盘；libtorrent 在
这台机器的 Python 上没有 wheel。`lib/bt/` 约 3,600 行，只用 Node 内置：BEP 3（线协议）、BEP 5（DHT）、
BEP 9（`ut_metadata`）、BEP 10（扩展握手）、BEP 15（UDP tracker）、BEP 19（web seed）、BEP 23（紧凑 peer 列表）、
BEP 47（padding）。没有 uTP、没有 MSE 加密、没有 PEX，也不做种。

换来的东西：

- **每一块都验过才算数**：SHA-1 对不上就换人重下，未经校验的字节进不了位图。
- **续传是 piece 集合，不是字节数**：暂停会留下 `btPieces`（已验证的索引），恢复时**逐块重算哈希**。账本只是主张，哈希才是证据。
- **源可以互换**：peer（tracker / DHT）和 web seed（种子里的镜像）进同一条流水线。460 个镜像的种子按**实测吞吐**排名，不按列表顺序。
- **发布是分两步的**：字节先落到 `<目标>.dls-new`，摘要和写入授权都在**分片文件上**先验过，通过了才替换目标——失败时目标路径上原样不动。

### 实测（2026-12-12，本机）

| 场景 | 结果 |
|---|---|
| Arch ISO 1.27 GB，460 个 web seed 镜像 | 60 秒 842 MiB，峰值 **28.6 MiB/s**（镜像要排名；抽得差的一轮 4–12 MiB/s） |
| Debian netinst 758 MB，两个境外镜像 | 约 0.25 MiB/s —— 是镜像单连接只有 24 KB/s，不是引擎慢 |
| 同一个 Debian 种子，**关掉 web seed 只走 peer** | 30.0 MiB / 120 块，全部校验通过，79 秒（手机热点） |
| 带 tracker 的 `magnet:`，**没有种子文件、没有 web seed** | 33–44 秒取到元数据（`ut_metadata`），之后从 peer 拉到 6–8 MiB |

### 已知边界

```
不做种             piece 不回传，保种比例请在别处维持
有些网没有 DHT     校园网/公司网常常只放 DNS 的 UDP；这种网里只有 tracker 或 web seed 能找 peer（实测过，不是假设）
无 tracker 的磁力   依赖 DHT；DHT 被挡住时任务报 bt-no-peers，不会假装在跑
多文件发布         逐文件原子、不是整目录事务：发布途中断电可能留下新旧混杂的目录
真 swarm 吞吐      未在大规模 swarm 上测过：peer 那条路只对着手机热点和假 peer 服务器验过
```

---

## 它解决什么

现有的 DSH 下载插件几乎都是「一个工具函数 + 阻塞等到文件落地」。它们让下载**变快**，但没解决三件事：

- 会话或回合结束，下载就断了
- 不能排队、不能暂停恢复
- 进程重启，什么都没了

DLS 做的是**队列层**，不是传输层。

```
任务活在 DSH 里，不活在会话里
```

一个会话发起的下载，其他会话都能看见进度和落盘路径；但只有发起它的那个会话能暂停、续传、取消。

---

## 七个工具

| 工具 | 作用 |
| --- | --- |
| `download_enqueue` | 入队，**立刻返回** jobId，不等下载。源可以是 URL、`.torrent` 或 `magnet:` |
| `download_status` | 看队列和单个任务的进度（`J#1042` 这种 id） |
| `download_wait` | 等某个任务到终态或超时；用户插话时提前返回 `interrupted: true`，任务继续在后台跑 |
| `download_pause` | 暂停，**保留已下字节** |
| `download_resume` | 从断点接着下 |
| `download_cancel` | 取消，可选删掉半截文件 |
| `download_cleanup` | 清记录（默认不动已下载的文件） |

## 0.2.0 新增

| 能力 | 说明 |
| --- | --- |
| **镜像表** | HuggingFace 与 PyPI 的地址自动多带一个镜像，原地址永远排第一。两个都是机构镜像（`hf-mirror.com`、清华 TUNA），不是个人反代 |
| **镜像冷却** | 同一 host 连续失败两次就冷却 10 分钟，不再每次撞 |
| **并发分档** | < 1 MB 不进 aria2；1–8 MB 开 4 连接；≥ 8 MB 才 16 |
| **会话级公平** | 两个会话同时排队时各占一半槽位，一个会话吃不下整条队列 |
| **磁盘余量累加** | 入队时把「已在队列里还没下完的」一起算进去，批量入队写不满盘 |
| **失败不再静默** | 断点写失败会计数并通过 `download_status` 的 `storage` 字段暴露；目标目录不可写在传输开始前就拒绝 |

## 0.3.0 新增

| 能力 | 说明 |
| --- | --- |
| **队列去重** | 同一个落地路径不会下两份。同源且文件已在盘上时直接复用已完成的任务；不同源抢同一路径会明确报 `dest-in-use` |
| **镜像自证同源** | 用镜像前先 HEAD 一次，长度必须与原始一致；原始给了 ETag 时镜像的 ETag 也必须相等，否则不用 |

> 镜像是第三方，它给什么我们不知道。长度 + ETag 能挡住「缓存了旧版本」「返回了错误页」这类问题，**挡不住投毒** —— 那只有 `sha256` 做得到。所以镜像只是兜底，真要保证内容就对 `sha256`。

## 0.4.0 新增

| | |
| --- | --- |
| **自定义请求头** | `download_enqueue` 多了个可选 `headers` —— `Referer` / `Cookie` / `User-Agent`，站点要什么给什么。原始探测、每个镜像探测、aria2 下载、单流兜底，四处都会带 |
| **入队时就校验** | 换行、控制符、非法名字、超过 32 条、以及传输层自己管的（`Range` / `Host` / `Content-Length` …）一律报 `header-invalid`，**一个字节都不会动** |
| **输出脱敏** | 值可能是登录 cookie。任务输出只列名字（`"requestHeaders": ["Referer"]`），值只留在传输层和本地存储里 |

**为什么需要它**：有些 URL 完全正确就是下不了。B站媒体 CDN 对**不带 `Referer: https://www.bilibili.com` 的请求一律 403**，镜像再多也没用 —— 这就是 `curl -H` 存在的理由。

```
download_enqueue  urls=[...]  dest=...  headers={"Referer": "https://www.bilibili.com"}
```

**断点续传照样能用**：header 跟 job 一起持久化，DSH 重启后接着下仍然会带上。

## 0.5.x 新增了什么

传输层换了。`lib/engine/` 是一套独立的 HTTP 分段引擎——没有外部二进制、没有守护进程、没有构建步骤。`aria2` 只剩一个懒启动的兜底身份。

| | |
| --- | --- |
| **自己的引擎** | 文件切成若干段，每段一条连接、各写各的 `.part`，最后顺序拼成成品。成品路径上永远不会出现写了一半的文件。 |
| **进度是账本，不是一个字节数** | `bytesCheckpoint` 只能描述「文件开头那一截」。现在是切法签名 + 每段长度——这才是通道切换之后还能接着下的前提。 |
| **续传门** | 续传时会重新探一次源头，比长度、`ETag`、`Last-Modified` 和开工时记下的那份。远端被换掉（**哪怕换成长度一模一样的新文件**）就整份重来，而不是把两个版本拼在一起。 |
| **Range 守卫** | `Content-Range` 的起点和总长是核对出来的、不是假设的；服务器对带 Range 的请求回 `200` 而我们手里已有字节时，强制从头重来而不是追加。 |
| **两套独立的停滞检测** | 读超时抓「连接开着但不来字节」；窗口速率抓「字节在来，但只有本次会话已达成速率的三分之一」。任一都抓不到另一种。 |
| **每 host 连接预算** | 真实站点按 IP 限并发：Hetzner 对 8 条并发区间回了 6 个 `429`，OVH 回了 5 个。收到 `429` 就把这条 host 的预算折半、按它的 `Retry-After` 冷静，之后每成功一个窗口往回收一格。 |
| **源归因** | 每条 host 交付了多少字节、成功几次、失败几次都记下来，重启后还在——「到底是哪条镜像在扛这个文件」是答得出来的。 |
| **失败错误码** | `download_status` 里有 `failures: { code: 次数 }` 和 `lastFailure`。`429` 堆起来说明被限流，`stall` 堆起来说明线路静默掉了。 |
| **取消会清理** | 取消会删掉该任务的 `.part` 目录，而不是留下几百兆谁也用不上的碎片。 |
| **aria2 变成可选通道** | `download_enqueue … channel: "aria2"` 把某一条作业交给 `aria2c`；机器上没有就退回引擎并写日志，不会让作业失败。小文件规则也不再承诺兑现不了的连接数：连接数按文件能切出几个 1 MB 的片来定，8 MB 的文件给 8 条，不是 16 条。 |
| **代理** | 配置里填 `proxy`，或者留空让它读 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` —— 探测与传输共用同一个 dispatcher，走同一条路。`NO_PROXY` 按请求生效；`socks5://` 也支持（但不吃 `NO_PROXY`）。 |
| **崩塌检测与重连** | 吞吐塌到本次请求自己基线的 20% 以下立刻重连；长期只有 60% 以下、持续十分钟也重连。重连**不算失败** —— 一个两小时的代理下载，每二十分钟塌一次也照样下完。从磁盘上已有的字节接着来，退避 1–5 秒。 |
| **GitHub 没有镜像** | GitHub Releases 与 `raw.githubusercontent.com` **刻意不配兜底镜像**。够格的机构镜像映射不出来，而过去补这个位置的个人反代一年内全死了。连不上的镜像主机会被记住并跳过，所以一个死镜像的代价是一次探测，不是每个任务都撞一次。 |

两个默认值改了：

| 配置 | 原来 | 现在 | 为什么 |
| --- | --- | --- | --- |
| `connectionsPerJob` | 16 | **8** | 16 条在真实站点上容易撞按 IP 的并发限制；而且不到 16 MB 的文件，aria2 本来也开不出 16 条。源扛得住就用 `connections` 参数单独要。 |
| `lazyAria2` | — | **true** | 真要用的时候才启动守护进程。 |

`download_enqueue` 多了一个参数：

```
download_enqueue  urls=[...]  dest=...  connections=16
```

`download_status` 多了 `segments`、`sources`、`failures`、`lastFailure`，以及一个 `quota` 块，显示每条 host 当前的预算和正在进行的冷静期。

> **v2 还没做完。** 种子磁力已在 0.10.0 落地；剩下的是给人类用的 UI（v3）。代理韧性（会掐流的代理——连接还开着，但几乎不给字节）已经解决，那正是崩塌检测存在的理由。冻结的范围见 [SPEC-v2.md](SPEC-v2.md)；引擎自己的不变量见 [lib/engine/README.md](lib/engine/README.md)。

## 0.6 – 0.9 新增

| | |
| --- | --- |
| **单任务代理** | `download_enqueue … proxy: "http://127.0.0.1:7890"` 只让这一条任务走代理，不动全局配置；`"off"` 强制直连——国内镜像走代理反而绕路。探测和传输走同一条路。 |
| **代理韧性** | 会掐流的代理（连接开着，字节几乎不给）是两套停滞检测都不擅长的情况。现在按崩塌处理并重连，最多 50 次，不烧失败次数。 |
| **镜像 ETag 不再一票否决** | 机构镜像会给同样的字节换签名，ETag 天然与源不同。长度相等就算过，差异只记录；只有 `sha256` 能证明内容。 |
| **失败不留 `.part`** | 彻底失败的传输以前会在目录里留一个 0 字节 `.part`，用户后来打开会看见。现在会删掉。 |
| **完成时补记归因** | `bytesTotal` 和 `sources` 在成功路径上也落盘，不再只靠 30 秒一次的断点——十二秒下完的任务以前这两项都是空的。 |
| **sha256 成了交付门** | 校验以前跑在 `store.merge()` 改名之后，单流那条更是在校验之前就返回。现在每条路径都是「暂存 → 校验 → 发布」：不符时目标路径上什么都不会留下。 |
| **`contentVerified`** | `download_status` 分得清「字节到齐了」和「这确实是那个文件」。会变的源请给可信摘要，详见「已知行为」。 |
| **无视 Range 的服务器** | 连续两次 `range-ignored` 就把整个任务降级成单流，而不是继续在一个本来就不可能分段的源上烧重试次数。 |
| **压缩是源的属性** | 无视 `accept-encoding: identity` 的 host 立刻换掉；只有当所有候选都压缩时才报 `content-encoding`。 |
| **混源摘要失败先隔离** | 多个镜像都供过字节、摘要却不对时，拉黑「最后用的那条」只是猜。现在改成一次只用一条源重试，每一轮都在收集证据。 |
| **故障注入服务器** | `_probe/fault-server.mjs` 按需复现十种坏法：`ignore-range`、`short-range`、`truncate`、`stall`、`flip-content`（传输途中换成等长文件）等等。状态机对着它测，不只对着为某条测试写的假服务器。 |

## 0.9.25 新增

| | |
| --- | --- |
| **种子 / 磁力** | `download_enqueue` 收 `.torrent` 地址和 `magnet:` 链接。`lib/bt/` 自研协议栈（BEP 3/5/9/10/15/19/23/47），零依赖。每块 SHA-1 校验、piece 集合续传、web seed 按实测吞吐排名。 |
| **两套引擎，一套状态机** | 种子任务的入队、暂停、恢复、取消、清理和 HTTP 任务完全一样。进度是**已验证的 piece 集合**（`btPieces`）而不是字节前缀；`download_status` 另给 `torrent.pieces`、`torrent.peers` 和 `pieceVerified`。 |
| **发布不会毁掉好文件** | 摘要和写盘授权都在分片文件上重判一次，通过了才碰目标路径。`sha256` 不符时任务失败、原文件原样保留——HTTP 那条路以前在这件事上栽过。 |
| **按类型去重** | 同一个目标路径上，`kind: "file"` 和 `kind: "torrent"` 是两个任务；一个已完成会挡住另一个，而不是被悄悄覆盖。 |
| **43 条审查意见** | 外部审查在这套新引擎里找到 5 个「所有测试都绿、但 peer 连接结构上不可能成功」的缺陷：`request` 少 4 字节长度前缀、扩展握手少 extension id、有符号帧长会让事件循环死锁、peer 管理器先于 tracker 发现启动、握手后没有 socket error 监听。外加一条 21 字节的 peer id（BEP 3 要求 20）。全部修掉，每条都补了回归用例。 |

## 用它

```
你： 把这两个 PDF 下到 D:\Papers，下完告诉我
```

agent 会调 `download_enqueue` 两次拿到 `J#10` / `J#11`，然后 `download_wait`。

**入队就返回**，所以它可以一次发十个，不用等。

---

## 实测

**环境比这表里任何数字都重要。** 下面这组是在**寝室 500M 直连**上跑的，跑满了那条线。换成学校共享网络，同一条源对任何工具都会掉到几分之一——跨线路比数字，量的是线路不是下载器。

同一台机器，同一个文件，同一条线：

| 场景 | 结果 |
| --- | --- |
| 清华 TUNA 源 · 单连接 | 43.98 MB/s |
| 清华 TUNA 源 · 16 线程（其他插件） | 54.20 MB/s |
| 清华 TUNA 源 · **DLS（v1，aria2 传输）** | **61.08 MB/s**（跑满 500M 链路） |
| 清华 TUNA 源 · `curl` 单连接 | 44.31 MB/s |
| 清华 TUNA 源 · **DLS（v2 引擎，8 段）** | **72.97 MB/s**（584 Mbps） |
| 清华 TUNA 源 · **DLS（v2 引擎，16 段）** | **74.14 MB/s**（593 Mbps） |

最后三行是同一个文件、同一条线、同一分钟。这条线上单条 TCP 只到 383 Mbps，四段就到 562，
八段之后每加一倍只多 1.6%——所以默认是 8 而不是 16。
| HuggingFace · 单流兜底 | 1.00 MB/s |
| HuggingFace · **DLS（v1，aria2 传输）** | **6.96 MB/s**（7 倍） |

最后两行说明问题：**被限速的源上，分段比带宽更值钱。**

> v2 引擎那几行是 2026-12-06 测的，同一条线、同一个文件。还有一点值得说明：引擎曾经在 TLS 上
> 比 `curl` 慢六倍，因为数据通路走的是 `undici`——0.7.0 把直连拆到 `node:https` 才修好。
> 如果你跑的是更早的版本，那就是原因。

![一次带校验的 758 MB 下载之后的 download_status](https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/dls-status.png)

上图是任务成功时 `download_status` 的样子：8 段、单源、`contentVerified: true`（给了可信摘要且对上）。
2026-12-09 在校园网实测——这条线比上表慢得多，所以同一个镜像这里是 59.6 MB/s 而不是 72.97。

---

## 已知行为（不是 bug）

- **归属按会话**：同一台机器上任何会话都能**看见**全部任务，但只有 owner 能改。
- **`cleanup(scope="all")` 会删文件**；默认的 `allWithoutFiles` 只删记录。
- **断点落在 DSH 的存储里**，不是自己往用户目录丢锁文件 —— 所以不看 TMPDIR 或 cwd 的脸色。
- **aria2 不在也不掉能力** —— 引擎是默认传输层。aria2 是可选通道（作业上 `channel: "aria2"`，或配置里 `channel: "aria2"`）；机器上没有时要求它会退回引擎并说明，不会让作业失败。
- **分段不总是更快。** 按 IP 数并发区间的站点会回 `429`，每 host 预算会自动退档，但从这种站点下载出来的速度会低于线路本来的样子。那是站点的规矩，不是 bug。
- **下载途中被换掉的文件会被发现**，得到的是重下，而不是一个长度对、内容错的文件。
- **在做了 HTTPS 检查的代理后面，DLS 信这台机器信的东西。** Node 只拿二进制里打包的根证书校验 TLS，
  而装了 mitmproxy、Fiddler、Charles、Steam++ / Watt Toolkit 或公司网关的机器，它的根在**操作系统**的
  信任库里。DLS 把系统根（外加 `NODE_EXTRA_CA_CERTS`）与 Node 自带的那份合并，且只在**真的多出证书**
  时才覆盖。两处都能看：

  ```
  启动日志   trust: 378 CA roots (257 from the system store)
  状态输出   "trust": { "baseline": 121, "total": 378, "systemAdded": 257 }
  ```

  判据是 `systemAdded > 0`，不是一个固定数字：不同运行时自带的根集合不同（独立 node 与 Electron 内
  置的就不是一份），而且重复项会被去掉。完全没有这一行，说明 Node 自带的已经够用。
  两种情况救不了：低于 Node 22.15 的运行时没有 `tls.getCACertificates`（启动时会说明，并指向
  `NODE_EXTRA_CA_CERTS` 或 `channel: "aria2"`）；以及证书装在了 Node 不读的仓库里，比如 Firefox
  自己的证书库。DSH 运行期间才装的根，重启后生效。

- **种子任务需要网络允许的源。** web seed（种子里的 BEP 19 镜像）走普通 HTTPS，不需要别的；peer 需要
  tracker 或 DHT，而很多校园网/公司网两者都拦 —— 任务会以 `bt-no-peers` / `bt-no-source` 失败并写清试过
  哪条通道，而不是假装在下载。
- **种子进度不是一个字节数。** 暂停时 `partialRetained: true`、报的是块数；恢复会重新算这些块的哈希，
  而不是信账本。所以恢复的头几秒是磁盘在忙，不是网络。
- **`completed` 有两种含义，别混。** 给了可信 `sha256`，引擎会在**发布之前**校验成品 ——
  不符就报错，目标路径上什么都不会留下。不给摘要，引擎只承诺「字节传完了」；源如果在传输中
  换成一个等长的版本，仍可能产出「长度对、内容混版」。`download_status` 的 `contentVerified`
  告诉你拿到的是哪一种：

  ```
  contentVerified: true    摘要给了且对上了 —— 这就是那个文件
  contentVerified: false   传输完成 —— 内容没有任何证明
  ```

  **会变的源，请给摘要。** 这是契约，不是建议。`If-Range` 和「逐响应核验」都考虑过、
  故意没做：ETag 的语义是「这个 HTTP 资源变了没」，它证明不了两台镜像给的是同一份字节，
  而镜像正是这个引擎的主要流量来源。
- **刻意拒绝压缩。** 每个请求都带 `accept-encoding: identity`。服务器一压缩，字节区间的分母就变成压缩流的长度，按那些偏移拼出来的文件长度对、内容错。
- **GitHub 的下载只有一个源。** `github.com/…/releases/` 和 `raw.githubusercontent.com` 不配兜底镜像——表里只放机构镜像。GitHub 连不上是网络问题，排在 v2.1 解决，不拿一个迟早会烂的链接去糊。

---

## 文档

- [SPEC.md](SPEC.md) —— v1 的设计说明：同类插件对比、从 PCL2 借了什么、v1 的取舍
- [SPEC-v2.md](SPEC-v2.md) —— 冻结的 v2 范围：需求、三条底线、十项任务各自落在哪
- [lib/engine/README.md](lib/engine/README.md) —— 引擎的五条不变量、错误码处置，以及塑造了它的那些实测
- [CONTRIBUTING.md](CONTRIBUTING.md) —— 代码布局、怎么跑测试、哪些地方别乱动
- [SECURITY.md](SECURITY.md) —— 漏洞怎么报，什么算漏洞什么不算

## 她们是谁

![DLS 五人合影](https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/team-group.png)

**Behind every download, a team that never clocks out.**<br>
每一次下载背后，都有一支永不下班的小队。

![直连、分段、核心、镜像与重试](https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/team.en.jpg)

核心负责调度队列，另外四位代表 HTTP 传输中的四种机制。

| 角色 | 对应的机制 |
| --- | --- |
| **直连**（深蓝） | 一条连接，不绕弯。小文件根本不惊动引擎的分段 |
| **分段**（深青） | 把文件切开、分头去填，任何一段都能单独续 |
| **镜像**（靛蓝紫） | 第一个源说谎或者死了，就换第二个 |
| **重试**（灰紫） | 失败、冷却这个 host、换一条源再来 |

<details>
<summary>初代吉祥物 · 核心</summary>

<img src="https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/core.png" width="180" alt="DLS Core" />

</details>

## 路线

路线图用 `v1 / v1.1 / v1.2 / v1.3 / v2` 讲产品阶段，npm 版本按语义化版本走。两者对不上一一对应，查这张表：

| npm 版本 | 路线图 | 内容 | 状态 |
| --- | --- | --- | --- |
| `0.1.x` | v1 | 队列 + 持久化 + 七个工具 + aria2 传输 | 已发布 |
| `0.2.x` | v1.1 | 镜像表 / 镜像冷却 / 并发分档 / 会话公平 / 磁盘余量 / 失败显式化 | 已发布 |
| `0.3.x` | v1.2 | 队列去重 / 镜像自证同源 | 已发布 |
| `0.4.x` | v1.3 | 自定义请求头（`Referer` / `Cookie` / `User-Agent`）：每次尝试都带，入队时校验，输出只列名字 | 已发布 |
| `0.4.1` | 补丁 | 没装 aria2 从"静默变慢"改成"明确警告 + 安装命令"；`download_status` 能看出走的哪条通道 | 已发布 |
| `0.5.x` | v2 第一段 | 自研分段引擎接管传输 / aria2 降为懒启动兜底 / 每 host 并发预算 / 续传门 / 源归因 | 已发布（`0.9.24`） |
| `0.6.x` | v2 第二段 | 代理（配置 + env + `NO_PROXY`）/ 崩塌检测 20% 与 60% 两档 / 重连不烧重试次数 | 已发布（`0.9.24`） |
| `0.10.0` | v2 第三段 | 种子与磁力：自研 BEP 3/5/9/10/15/19/23/47 协议栈、逐块校验、piece 集合续传、web seed 按实测吞吐排名。**功能终局**，之后进入 0.10.x 打磨 | 已发布（`0.10.0`） |
| `1.0.0` | v2 | 种子与磁力，收尾加固 | 开发中 |
| `1.1.x` | v3 | 用户面板 + 操作回传 agent | 计划 |

**为什么 0.x 一直拖到 v2：** 1.0.0 在语义化版本里意味着「工具名和配置项从此不破坏性变更」。v2 才会动到传输层和工具集合，在那之前不配叫 1.0。

**升级时不用换算**：装最新版就行，`dsh plugin add dsh-dl-server` 永远指向当下最新。

## 致谢

bug 是最便宜的一种文档 —— 前提是报告足够具体。所以：

- **[@GT66691](https://github.com/GT66691)** —— 报告了在开着中间人代理的机器上「所有 HTTPS 任务
  全挂」（issue [#10](https://github.com/Jestions-dev/dsh-download-server/issues/10)）。那份报告带
  复现矩阵、确切的 TLS 报错、以及让修法变得没有悬念的数据：Windows 信哪些根、Node 不信哪些、
  为什么单独塞 `NODE_EXTRA_CA_CERTS` 不成立。一条报告把「有些机器 TLS 有毛病」变成了带回归测试的
  修复，现在它只是 README 里的一段，而不是一串客服对话。

- **[开源真探 / toolprocc](https://github.com/toolprocc)** —— 在限速环境里实测了 DLS 的分段引擎
  （8 段、下到 78% 杀进程、续传只补缺口、拼完校验哈希），并做了一个独立的[社区 Web 界面](https://github.com/toolprocc/dls-download-ui)：
  电脑 / 手机双端，[在线演示](https://www.toolpro.cc/tool/dls-downloader)，直接调用 `lib/engine`。
  它不是本仓库的 fork，也不改引擎；官方的用户界面仍在 v3 路线图里。视频见
  [Bilibili](https://www.bilibili.com/video/BV1MXSYzSEQ9)。

发现问题就[开个 issue](https://github.com/Jestions-dev/dsh-download-server/issues)，写清跑了什么、
发生了什么、期望是什么 —— 这三样就够动手了。

## 许可

MIT
