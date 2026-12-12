# 宝塔部署说明（本机 Windows 面板）

## 本次部署的实际形态

| 项 | 值 |
|---|---|
| 站点根目录 | `D:\wwwroot\star-werewolf` |
| Node 进程 | `C:\Program Files\nodejs\node.exe` 跑 `apps\edge\server.mjs` |
| Node 监听 | `0.0.0.0:8080`（局域网可直接访问，node.exe 已有放行规则） |
| 对外入口 | 首选 `http://192.168.5.83:8080/`；80 端口由宝塔 nginx 反代同一进程 `http://192.168.5.83/`（80 需防火墙放行后才能从其他设备访问） |
| nginx 站点配置 | `D:\BtSoft\nginx\conf\vhost\star-werewolf.conf`（`proxy_pass http://127.0.0.1:8080`） |
| 数据文件 | `D:\wwwroot\star-werewolf\data\db.json` |
| 日志 | `D:\wwwroot\star-werewolf\logs\server.*.log`、nginx 侧 `D:\BtSoft\wwwlogs\star-werewolf*.log` |
| 自启 | Windows 计划任务 `star-werewolf-server`（用户登录时触发） |
| 测试模式 | 启动脚本内 `TEST_MODE=1`；改 `0` 即关闭赛事双门 |

## 启停

```powershell
powershell -ExecutionPolicy Bypass -File D:\wwwroot\star-werewolf\deploy\start-server.ps1
powershell -ExecutionPolicy Bypass -File D:\wwwroot\star-werewolf\deploy\stop-server.ps1
D:\BtSoft\nginx\nginx.exe -s reload      # 改过 vhost 后
```

## 面板侧配置步骤（Nginx 已装好后的实际操作）

1. **先重启 Nginx 清掉重复实例**：软件商店 → 已安装 → Nginx → 重启。当前 80 端口上并存两个 nginx 实例（面板的 + 手起的），`127.0.0.1` 会随机打到没有本站配置的那个实例并返回 404，局域网 IP 则正常。
2. **添加站点**：网站 → 添加站点 → 域名 `192.168.5.83`、端口 `80`、根目录 `D:\wwwroot\star-werewolf\packages\terminals`、PHP 选「纯静态」、不建数据库。
3. **配反向代理**：该站点 → 设置 → 反向代理 → 添加：名称 `star-werewolf`，目标 URL `http://127.0.0.1:8080`，发送域名 `$host`。
4. **放行 80**：安全 → 放行端口 `80`（面板以 SYSTEM 运行，能直接写防火墙；普通账号执行 `New-NetFirewallRule` 会被拒绝）。
5. **删掉手写配置**：`D:\BtSoft\nginx\conf\vhost\star-werewolf.conf` 要删除，否则和面板生成的 server 块重复监听 80。

做完后站点记录会出现在「网站」列表里，SSL、日志切割、备份都由面板接管。Node 进程仍由计划任务 `star-werewolf-server` 与 `deploy\start-server.ps1` 管理（面板不托管这个 Node 进程）。

## 常见问题

- 页面 502：Node 进程没起来，先看 `logs\server.err.log`，再跑启动脚本。
- 页面 403/404：nginx 起错目录，确认 `-WorkingDirectory D:\BtSoft\nginx` 再 reload。
- 端口冲突：8080 被占时改 `deploy\start-server.ps1` 的 `$env:PORT`，同时改 vhost 里的 `proxy_pass`。
- 升级代码：覆盖 `D:\wwwroot\star-werewolf` 下除 `data`、`logs` 外的文件，然后跑一次启动脚本。
