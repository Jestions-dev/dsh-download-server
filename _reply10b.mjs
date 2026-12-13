import { execFileSync } from 'node:child_process'
import fs from 'node:fs'

const body = [
  '@GT66691 你那份数据很有用，尤其是 **Node 24 读得到用户级 Root** 这一条 —— 我原来担心的缺口不存在，可以放下了。',
  '',
  '## 可以复测了',
  '',
  '**装 0.10.4**（npm latest 已经是它）。顺便说明一下版本关系，免得你以为两次都是同一件事：',
  '',
  '```',
  '0.10.3   npm 包是完整的，TLS 修复在里面；但 GitHub Release 的附件没挂上',
  '         （引擎子包白名单漏了 lib/ca.js，Pack 步失败）',
  '0.10.4   同样的修复 + 引擎包修好，附件齐全 —— 装这个',
  '```',
  '',
  '复测时看三处：',
  '',
  '```',
  '1. 启动日志（如果系统库真的多出根证书，会有一行）',
  '      trust: N CA roots (M from the system store)',
  '2. download_status 的 health.trust',
  '      { baseline: 145, total: 506, systemAdded: 361 }   ← 你这台应该是这个量级',
  '3. 那条 raw.githubusercontent 的 URL，默认通道再跑一次',
  '   —— 成功的话 lastError 是空的；失败请把原文贴回来',
  '```',
  '',
  '## 关于 Steam++ / Watt Toolkit',
  '',
  '这条信息帮我确认了场景的普遍性：**Watt Toolkit 本身就是「装根证书 + 本地 MITM」**，叠加 mitmproxy 之后系统库里会有好几条自签根。',
  '我们是把 `getCACertificates("system")` 返回的**全部**根都并进去，不是只认某一条，所以叠几个都无所谓。',
  '',
  '但它也提醒一个边界：如果某个工具在运行中**动态替换**证书链（比如只对 Steam 域名做 MITM、同时又用 PAC 劫持别的域名），',
  '那 `system` 里有的根和**当前正在被使用的那条链**可能不一致 —— 这种情况只靠合并根证书解决不了，得看浏览器和命令行是不是同一个出口。',
  '届时 `health.trust` 能帮我们快速排除「根证书缺失」这个方向。',
  '',
  '## 关于 NODE_EXTRA_CA_CERTS 那条',
  '',
  '你说「单独塞根仍然失败」—— 跟我这边的实测一致：`ca` 是**替换**默认列表，不是追加。',
  '只给 extra 等于把 Node 自带那 145 条扔了，公共站反而会挂。所以最终是 `default + bundled + system + extra` 合并，',
  '而且只在真的多出证书时才覆盖；你这台会真正走到覆盖分支（506 > 145）。',
  '',
  '等你结果。修好了我把这个场景写进 README 的排障一节（mitmproxy / Fiddler / Charles / Watt Toolkit 这几个点名）。',
].join('\n')

const file = 'D:/ForDeepseek/DLS/server/_issue10b.md'
fs.writeFileSync(file, body, 'utf8')
const out = execFileSync('gh', ['issue', 'comment', '10', '--repo', 'Jestions-dev/dsh-download-server', '--body-file', file], { encoding: 'utf8' })
fs.unlinkSync(file)
console.log(out.trim())
