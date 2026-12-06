# dsh-dl-server

[English](README.md) | 中文

**DLS** — DSH Download Server
大肥鱼自己的下载服务器插件

> 下载不该活在会话里。

<img src="https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/promo.zh.jpg" alt="DLS" />

---

> **v2 进行中。**
> `0.5.0` 把 `lib/engine/` 接到了下载路径上——那是一套独立的 HTTP 分段引擎，现在是
> **默认传输层**。aria2 不再是必需：装了就是懒启动的兜底，没装分段照样能跑。
> v2 还差：代理韧性（`0.5.1`）和种子磁力。
>
> 冻结的范围见 [SPEC-v2.md](SPEC-v2.md)；引擎的四条不变量和错误处置见
> [lib/engine/README.md](lib/engine/README.md)。

---

## 装

### 方式一：界面（推荐）

```
设置 → 插件 → 安装第三方插件 → 添加插件
```

输入框里填 **`dsh-dl-server@0.4.0`**，确认，然后**重启一次 DSH**。

### 方式二：命令行

```sh
dsh plugin add dsh-dl-server@0.4.0
```

> **带上版本号。** `0.1.0` 把 `@deepseek-ai/dsh-storage-domain` 声明成了普通依赖，pnpm 会给插件装第二份，服务和宿主对不上、插件挂不住（全部 `pending`）。0.1.1 改成 `peerDependencies` 已修复。
>
> 另外 pnpm 会缓存 registry 元数据 —— 不带版本号时可能仍然解析到旧版本。

> `dsh` 需要先在 PATH 里。桌面版自带的那份在
> `…\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`，没加过 PATH 的话用方式一。

**要求 DSH 0.2.1 或以上。**
**aria2 可选，但强烈建议装** —— 装了走 16 线程分段；没装走单流兜底，功能一个不少，速度大约只有十分之一。没装时插件会在启动日志里明确警告，`download_status` 也会报出原因，不会让你以为"DLS 就这速度"。

| 平台 | 装 aria2 |
| --- | --- |
| Windows | `winget install aria2.aria2` |
| Ubuntu / Debian | `sudo apt install aria2` |
| Fedora | `sudo dnf install aria2` |
| Arch | `sudo pacman -S aria2` |
| macOS | `brew install aria2` |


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
| `download_enqueue` | 入队，**立刻返回** jobId，不等下载 |
| `download_status` | 看队列和单个任务的进度（`J#1042` 这种 id） |
| `download_wait` | 等某个任务到终态，带超时 |
| `download_pause` | 暂停，**保留已下字节** |
| `download_resume` | 从断点接着下 |
| `download_cancel` | 取消，可选删掉半截文件 |
| `download_cleanup` | 清记录（默认不动已下载的文件） |

## 0.2.0 新增

| 能力 | 说明 |
| --- | --- |
| **镜像表** | GitHub Releases / HuggingFace / raw.githubusercontent / PyPI 的地址自动多带一个镜像，原地址永远排第一 |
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

## 用它

```
你： 把这两个 PDF 下到 D:\Papers，下完告诉我
```

agent 会调 `download_enqueue` 两次拿到 `J#10` / `J#11`，然后 `download_wait`。

**入队就返回**，所以它可以一次发十个，不用等。

---

## 实测

同一台机器，同一个文件：

| 场景 | 结果 |
| --- | --- |
| 清华 TUNA 源 · 单连接 | 43.98 MB/s |
| 清华 TUNA 源 · 16 线程（其他插件） | 54.20 MB/s |
| 清华 TUNA 源 · **DLS** | **61.08 MB/s**（跑满 500M 链路） |
| HuggingFace · 单流兜底 | 1.00 MB/s |
| HuggingFace · **DLS** | **6.96 MB/s**（7 倍） |

最后一个说明问题：**被限速的源上，分段比带宽更值钱。**

---

## 已知行为（不是 bug）

- **归属按会话**：同一台机器上任何会话都能**看见**全部任务，但只有 owner 能改。
- **`cleanup(scope="all")` 会删文件**；默认的 `allWithoutFiles` 只删记录。
- **断点落在 DSH 的存储里**，不是自己往用户目录丢锁文件 —— 所以不看 TMPDIR 或 cwd 的脸色。
- **aria2 不可用时自动降级**到 Node 单流，功能不减，速度降。

---

## 文档

- [SPEC.md](SPEC.md) —— 565 行设计说明，含四个同类插件的对比、从 PCL2 借了什么、v1 的取舍
- [CONTRIBUTING.md](CONTRIBUTING.md) —— 代码布局、怎么跑测试、哪些地方别乱动
- [SECURITY.md](SECURITY.md) —— 漏洞怎么报，什么算漏洞什么不算

## 她们是谁

<img src="https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/core.jpg" width="180" alt="DLS" />

<img src="https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/team.en.jpg" alt="DLS 的五个人" />

一个队列，四张脸 —— 中间那个是核心，也就是插件本身；另外四个正好是 DLS 对一次传输做的四件事：

| 角色 | 对应的机制 |
| --- | --- |
| **直连**（深蓝） | 一条连接，不绕弯。小文件根本不惊动 aria2 |
| **分段**（深青） | 把文件切开、分头去填，任何一段都能单独续 |
| **镜像**（靛蓝紫） | 第一个源说谎或者死了，就换第二个 |
| **重试**（灰紫） | 失败、冷却这个 host、换一条源再来 |

## 路线

路线图用 `v1 / v1.1 / v1.2 / v1.3 / v2` 讲产品阶段，npm 版本按语义化版本走。两者对不上一一对应，查这张表：

| npm 版本 | 路线图 | 内容 | 状态 |
| --- | --- | --- | --- |
| `0.1.x` | v1 | 队列 + 持久化 + 七个工具 + aria2 传输 | 已发布 |
| `0.2.x` | v1.1 | 镜像表 / 镜像冷却 / 并发分档 / 会话公平 / 磁盘余量 / 失败显式化 | 已发布 |
| `0.3.x` | v1.2 | 队列去重 / 镜像自证同源 | 已发布 |
| `0.4.x` | v1.3 | 自定义请求头（`Referer` / `Cookie` / `User-Agent`）：每次尝试都带，入队时校验，输出只列名字 | 已发布 |
| `0.4.1` | 补丁 | 没装 aria2 从"静默变慢"改成"明确警告 + 安装命令"；`download_status` 能看出走的哪条通道 | 已发布 |
| `0.5.x` | v2 第一段 | 自研分段引擎接管传输；aria2 降为懒启动的兜底 | 已发布 |
| `1.0.0` | v2 | 自研分段引擎（替掉 aria2）/ 代理韧性 / 种子与磁力 | 开发中 |
| `1.1.x` | v3 | 用户面板 + 操作回传 agent | 计划 |

**为什么 0.x 一直拖到 v2：** 1.0.0 在语义化版本里意味着「工具名和配置项从此不破坏性变更」。v2 才会动到传输层和工具集合，在那之前不配叫 1.0。

**升级时不用换算**：装最新版就行，`dsh plugin add dsh-dl-server` 永远指向当下最新。

## 许可

MIT
