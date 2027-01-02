# Contributing / 参与开发

Thanks for looking. 这个插件不大 —— 一个应用、六个模块、一个测试文件，**没有构建步骤**。

## 环境

```
Node  ≥ 22.15.0   （tls.getCACertificates 等 Node 22 API；22.13.0 实测 CA 合并用例失败，22.15.0 起全绿）
DSH   ≥ 0.2.1-rc.1 （engines 声明的最低版本；已从 0.2.1-rc.5 起实测）
```

**注意版本差**：仓库里的注释按 0.2.2 写，但很多人跑的是 0.2.1。涉及 storage API 的地方以**实际安装版本**为准 —— 0.2.1 的 `KvTable` 没有 `deleteMany`，`lib/queue.js` 里是手工循环的，别改回批量调用。

**DSH 版本要求默认不封顶**：`engines.dsh` 只写最低版本（如 `>=0.2.1-rc.1`），不再追加 `<0.x.0-0` 上限。DSH 升级后先核对官方 upgrade guide 与 DLS 用到的接口，并跑一次真实宿主冒烟；若真有破坏性变更，发修复版本，而不是用上限把整个新版本挡在门外。

**运行时依赖也别重复封顶**：`undici` 保持 `^7.30.5`（DSH 0.4 宿主自带 7.30.5；8.x 要求 Node ≥22.19，高于我们的 22.15 下限），`zod` 允许 `>=3.25.0 <5`。`@deepseek-ai/dsh-storage-domain` 的声明辅助函数已内联到 `lib/domain.js`，不再是 peer/dev 依赖。改版本声明前先跑全量测试和一次干净安装的 `import` 冒烟。

## 跑起来

```sh
# 装依赖（运行时依赖是 undici 和 zod，其余由宿主提供）
pnpm install

# 语法检查（没有构建，只有这一道）
node --check lib/index.js

# 单元测试（完全离线，起本地 HTTP 服务器）
npm test
```

**测试不需要联网、不需要 DSH、不需要 aria2** —— `test/edge.test.mjs` 自己起服务器，自己造 Range 请求。

## 装进一个真实 profile

```sh
dsh plugin --profile <你的 profile> add link:<这个目录的绝对路径>
```

⚠️ **`link:` 装法不会自动登记到 `dsh.profile.bundles`**，需要手动把 `"dsh-dl-server"` 加进 profile 的 `package.json`，否则装了不挂载（这是真机踩过的坑）。

## 代码在哪

| 文件 | 职责 |
| --- | --- |
| `lib/index.js` | `apply()`：开 domain → 起 transport → 恢复队列 → 注册工具 |
| `lib/tools.js` | 七个工具的定义。**`output` 字段是必填的**，缺了注册会抛 |
| `lib/queue.js` | 队列、状态机、归属校验、检查点、清理 |
| `lib/transport.js` | aria2 优先，Node 单流兜底（含 Range 续传） |
| `lib/domain.js` | storage domain 定义（`defineDomain`） |
| `lib/types.js` | 状态枚举与 `J#1042` 这类 job id 的编解码 |
| `test/edge.test.mjs` | 兜底通道、断点续传、盘满拒绝 |

## 改之前请先看这些

```
lib/tools.js 的 CANONICAL_OUTPUT   每个工具都必须带 output（schema + render）
lib/queue.js 的 storageKeyOf       `J#1042` 落盘时会转成 `j1042`，因为
                                   per-record 布局要求 key 匹配 [a-zA-Z0-9_-]+
lib/queue.js 的 recover()          同时处理 running 和 paused(host_restart)
                                    两种中断状态
```

## 提交

- 一个 PR 一件事，别混
- commit message 用 `type(scope): summary`，例如 `fix(queue): 保断点前先校验归属`
- 改行为的 PR 请带一条能跑通的验证方式（命令输出、文件校验、截图都行）
- **别在 PR 里改版本号**，发版由维护者做

## Contributors

`CONTRIBUTORS.md` lists the people whose pull requests have been merged,
starting with the project's author and maintainer. After your pull request is
merged, add one line there: your GitHub handle, what you contributed, and a
link to the PR. Issue reports and independent community work stay in the
README's Thanks section.

## 别人来提 issue / PR

**格式不限，想怎么写就怎么写。** 空白 issue 是开着的，模板只是参考、字段都不必填 ——
一句话加一张截图，比填满十个输入框有用。

欢迎的两种：

```
issue   装不上、下载卡住、文件不对、行为跟文档不符、想问个为什么 —— 都提
PR      修 bug、补测试、改文档、加镜像源、换实现 —— 都收
         一个 PR 一件事；是不是能跑过 npm test，比代码风格重要
```

不确定的话先提 issue 聊两句，不用先写代码。

## 提 issue（我们自己测出来的）


自己测出来的问题，**照常提 issue**——它是回归记录，不是给别人看的 bug 报告。但**打上
`found-by-agent` 标签**，跟用户报的分开：

```
found-by-agent  我们自己（或另一个 agent）测出来的
bug             确实是缺陷；不是缺陷的用 question / invalid / wontfix
```

没有这个区分，半年后翻 issue 列表分不清「用户踩到的」和「我们自己发现的」，
用户看到一条自测 issue 也会以为是官方已知问题。

自测 issue 也要写清**环境、复现步骤、期望**，并且**结论要回填**：复现了哪几条、
哪几条不成立、修在哪个版本。关掉之前先在 issue 里留下判定——没有结论的报告比没有报告更糟。

## 发版

**用脚本，别手搓。** 2026-12-06 一天发了十个版本，两次出错都不是代码问题，是流程问题：

```
Release 正文写成了中文     仓库对外是英文 —— README 中英各一份，Release 只有英文
0.4.x 之后忘了挂 .tgz     0.1.0–0.3.1 都挂过，之后就断了
```

两条都已做成机械检查：

```sh
node scripts/release.mjs 0.6.0 --notes notes/0.6.0.md --dry-run   # 只检查，不动任何东西
node scripts/release.mjs 0.6.0 --notes notes/0.6.0.md             # 真发
```

它按顺序做四件事：跑测试 → 改号（`package.json` 与两份 README 里的安装行）→ 提交 →
打 tag `v0.9.4` 并推。**本地就到此为止**，后面全在 CI。

### 剩下的全在 CI 里

推 tag 会触发 `.github/workflows/publish.yml`，它做：测试（Linux）→ `npm publish
--provenance` → 打三个包 → 建 Release → 挂附件。本地脚本随后等 npm 认账并打链接。

**顺序是故意的：先发 npm，成功之后才建 Release。** 反过来的话，一次失败的发布会留下
一个空 Release —— 2026-12-07 的 v0.9.2 就是这么废掉的（最后删掉重发 0.9.3）。

`npm publish --provenance` 需要一个 OIDC 令牌，只有 GitHub 托管的 runner 签得出来。
换来的是一份 Sigstore 签名，把 tarball 和 commit/workflow 钉在一起，用户能自己验：

```sh
npm audit signatures
```

认证走 **Trusted Publishing**，仓库里不存 npm token。一次性设置（网页上点）：

```
npmjs.com → dsh-dl-server → Settings → Trusted publishing
  Publisher           GitHub Actions
  Owner               Jestions-dev
  Repository          dsh-download-server
  Workflow filename   publish.yml
```

CI 挂了就重跑那个 workflow —— tag 和提交都在，不需要重新发版。

会直接拒绝的情况：

```
正文含任何中日韩字符      这个仓库对外是英文
正文短于 80 字符          写清楚这一版做了什么
notes/<版本>.md 不存在    CI 的 Release 正文就是它
tag 与 package.json 不一致 CI 里会红
工作区不干净 / 不在 main / tag 已存在 / 版本不比当前新 / npm 上已有这个版本
```

`--notes` 文件的第一行 `# 标题` 就是 Release 标题。**正文要人写**，脚本不生成。

**为什么挂两个 tgz**：`dsh-dl-server-0.6.0.tgz` 是给人下载的；`dsh-dl-server.tgz` 是给
**链接**用的 —— `latest/download/` 只解析 `latest`，文件名照字面取，带版本号的话下次发版就 404，
而且不会有人察觉。

引擎本体随插件发布（在 `lib/engine/` 里）。要单独一份就挂到 Release：发版脚本会自动
把 `dist/dsh-dl-engine-<版本>.tgz` 一起上传，也可以手动 `node scripts/pack-engine.mjs` 后
`gh release upload`。**不要发 npm** —— 独立的 `dsh-dl-engine` 包已经 deprecate，指向主包。

## 发现安全问题

**不要开公开 Issue**，走 [SECURITY.md](./SECURITY.md) 里的私密通道。
