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

优先级沿用 PAC：内网 IP、代理域名、直连域名、默认代理。规则表以唯一的 `MATCH,PROXY` 结尾，注入订阅后其原有的后续规则不会再被求值，判定完全由本仓库决定；`--group` 只改目标策略组名，不改变判定。这里的 `PROXY` 是订阅配置里已有的策略组，CatNet 只被用作规则书写格式的参照。

## 订阅服务端

规则不写进任何一台客户端机器，而是写进服务器上的订阅文件。`server/refresh-sub-rules.sh` 从本仓库拉取 `clash/newpac-rules.yaml`，替换订阅配置里 `rules:` 之后的内容，`proxies` 和 `proxy-groups` 原样保留：

```sh
sh server/refresh-sub-rules.sh /srv/caddy/sub/<token>/clash.yaml          # 写回
sh server/refresh-sub-rules.sh /srv/caddy/sub/<token>/clash.yaml --check  # 只报漂移
```

拉取失败、载荷头部不符、规则数低于 1000、MATCH 目标组不存在、或 `rules:` 之前的部分丢失，都会保留原文件不改。写回时留一份 `<file>.bak-newpac`。

配合计划任务，例如下面这行在每天 02:00 拉一次（晚于本地 01:00 的合并推送）：

```cron
0 2 * * * /usr/bin/sh /opt/newpac/refresh-sub-rules.sh /srv/caddy/sub/<token>/clash.yaml >> /var/log/newpac-sub.log 2>&1
```

如果订阅文件本身还被别的过程按小时重新生成，把本脚本挂在那个过程之后（或整点后 5 分钟）即可，重复执行是幂等的。

本机的 Windows 计划任务在 01:00 检查两个上游、重跑合并、重生成 `clash/newpac-rules.yaml` 并推送 GitHub，入口是 `D:\Code_Project\NewPAC-sync\sync.ps1`。任一上游下载或校验失败时保留上一份结果，规则数量骤降超过 10% 也会中止。

## 搬到服务器上的同一件事

`server/newpac-sync.mjs` 是这条流水线的 Node 实现，覆盖 Windows 版的全部判定：查两个上游发布、下载并核对字节数与 SHA-256、复用 `tools/render_pac.mjs` 合并、检查 `FindProxyForURL`/`%mixed-port%`/LF/规则数、骤降保护、按同一格式提交并推送。它只依赖 Node 18+ 和 git，不依赖 jq 或 Swift。

设 `NEWPAC_SUB_FILE` 后，同一次运行还会把订阅文件里 `rules:` 之后的内容换成新生成的规则，`proxies` 与 `proxy-groups` 原样保留，并留一份 `.bak-newpac`。设 `NEWPAC_RULES_EXPORT` 则把规则复制到一个本地路径，供订阅生成器直接读取，这样每 30 分钟一次的生成不需要联网。

```sh
git clone https://github.com/qqhaodong/NewPAC /opt/newpac/NewPAC
git -C /opt/newpac/NewPAC remote set-url origin git@github.com:qqhaodong/NewPAC.git
git -C /opt/newpac/NewPAC config core.sshCommand 'ssh -i /root/.ssh/newpac_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new'
cp /opt/newpac/NewPAC/server/newpac-sync.example.env /opt/newpac/newpac.env
install -m 644 /opt/newpac/NewPAC/server/newpac-sync.{service,timer} /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now newpac-sync.timer
node /opt/newpac/NewPAC/server/newpac-sync.mjs --dry-run   # 先空跑一次
```

单元以 root 运行，因为要写的 `/opt/sub`、`/var/log` 都是 root 属主；推送用 `/root/.ssh/newpac_deploy` 这把 deploy key（在仓库 Settings → Deploy keys 里勾选 Allow write access）。

推送需要这台机器上的 GitHub 凭据（PAT 走 `git credential approve`，或给 `git@github.com` 配 deploy key 并把 remote 改成 SSH）。空跑通过、确认无误后再启用定时器；如果同一个任务还在别的机器上跑，先把那边停用，避免两边互相覆盖式重推。

## 修改说明与许可

2026 年 12 月 5 日开始，NewPAC 对 `cn-pac` 发布文件的直连和代理后缀数组做增量合并。合并文件按 GPLv3 分发。各上游的署名和原许可见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) 和 [`LICENSE`](LICENSE)。
