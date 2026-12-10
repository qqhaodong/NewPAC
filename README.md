# NewPAC

FlClash PAC 文件。合并结果见 [`proxy.pac`](proxy.pac)。

## 在 FlClash 中使用

1. 下载 [`proxy.pac`](https://raw.githubusercontent.com/qqhaodong/NewPAC/main/proxy.pac)。
2. 进入 **工具 → 进阶配置 → 网络**，开启「系统代理」和「PAC 模式」，把文件内容写入「PAC 脚本」。
3. 保留 `%mixed-port%`。FlClash 会在提供脚本时替换为当前混合代理端口。

## 来源与合并

- 以 `proxy-metacubex.pac` 为底稿，沿用其 PAC 格式、匹配顺序和端口占位符。[zed76r/cn-pac Releases](https://github.com/zed76r/cn-pac/releases)
- 从 `gfw.pac` 读取直连域名、代理域名和本地后缀。去重后把可补充的后缀添加到原数组。底稿的显式规则在冲突时优先，例如 `storage.live.com` 继续直连。[yangmengli/pac Releases](https://github.com/yangmengli/pac/releases)

合并范围是域名和本地后缀。中国 IP 网段及 DNS 判定属于上游 `gfw.pac` 自身的匹配逻辑。

## 更新与复现

维护者的 macOS 登录任务在登录时和登录后每 6 小时检查两个仓库的正式发布。任务校验两个文件的 SHA-256，再生成同一份 PAC 分别用于 FlClash 和本仓库。每次更新提交记录两个上游版本和校验值。若任一上游下载或校验失败，任务会保留上一份结果。

复现某次提交时，用提交记录里的两个具体版本下载 `proxy-metacubex.pac` 和 `gfw.pac`，再从仓库根目录运行以下命令。

```sh
swiftc -parse-as-library tools/PACMerge.swift tools/RenderPAC.swift -o /tmp/newpac-render
/tmp/newpac-render proxy-metacubex.pac gfw.pac proxy.pac
```

没有 Swift 工具链时可用等价的 Node 实现，输出与上面逐字节一致：

```sh
node tools/render_pac.mjs proxy-metacubex.pac gfw.pac proxy.pac
```

## 派生的 Clash 规则

`clash/newpac-rules.yaml` 由 `proxy.pac` 生成，格式参照 CatNet 订阅的内联规则表：

```sh
node tools/pac_to_clash.mjs proxy.pac clash/newpac-rules.yaml --group PROXY
```

优先级沿用 PAC：内网 IP、代理域名、直连域名、默认代理。规则表以唯一的 `MATCH,PROXY` 结尾，注入到订阅最前时后续订阅规则不会再被命中，判定完全由本仓库决定；`--group` 只改目标策略组名，不改变判定。这里的 `PROXY` 是本机自建订阅里已有的策略组，CatNet 只被用作规则书写格式的参照。

维护它的 Windows 机器用 `D:\Code_Project\NewPAC-sync\sync.ps1` 作为计划任务入口，每天 01:00 检查两个上游、重跑合并、重生成 Clash 规则并推送，然后用 `install-clash-profile.mjs` 刷新本机 Clash Verge 里那个复用自建订阅 URL、规则由本仓库接管的订阅节点。任一上游下载或校验失败时保留上一份结果，规则数量骤降超过 10% 也会中止。

## 修改说明与许可

2026 年 12 月 5 日开始，NewPAC 对 `cn-pac` 发布文件的直连和代理后缀数组做增量合并。合并文件按 GPLv3 分发。各上游的署名和原许可见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) 和 [`LICENSE`](LICENSE)。
