# star-werewolf · 星光狼人杀

**一套内核、两种部署、四种终端、多层品牌的开源线下狼人杀活动系统。**

线下狼人杀的组织成本不在规则本身，而在流程：谁坐哪个座位、谁该睁眼、票投给了谁、直播画面上的名字对不对、这一局到底发生了什么。star-werewolf 把这些环节收进一套可以自托管的系统，并把「业务判定」「页面呈现」「品牌样式」「部署形态」拆成互不越界的三层——规则只有一份，终端与品牌都只是它的外衣。

[![License](https://img.shields.io/badge/license-MIT-22c55e.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A520-339933.svg)](https://nodejs.org/)
[![Storage](https://img.shields.io/badge/storage-MySQL%20%7C%20JSON-4479A1.svg)](https://lnshenyin.feishu.cn/wiki/CPZywNBFiiaHhvkmPiQcxr6DnVd)
[![Version](https://img.shields.io/badge/version-0.6.0-F0B45A.svg)](./VERSION)

![首页](./docs/preview/home.png)

## 它是什么

主持人要控流程、玩家要只看到自己的身份、大屏要能直播、数据中心要能管房间和赛事。常见做法是把这四件事写进同一份页面与判断里，于是换一个场地就要改配色，接一个新的终端就要复制一套规则。star-werewolf 把被现场验证过的部分（规则、状态机、凭据体系、赛事流程）原样保留，只把它们从页面和部署里剥离出来，变成一份共享内核。

判断这套结构是否成立只有一个标准：**新增一种终端、换一套品牌、切一种部署，都不需要改动内核里的任何一条规则。**

| 维度 | 内容 | 边界 |
|---|---|---|
| 一套内核 | 领域模型、状态机、规则引擎、凭据、赛事、复盘 | 只做判定，不做呈现与品牌 |
| 两种部署 | Edge 现场版（单机）、Cloud 托管版（多租户） | 同一镜像两个档位，代码分支唯一 |
| 四种终端 | 主持、玩家、直播、数据中心 | 薄客户端，判定全在服务端 |
| 多层品牌 | L0 内核、L1 发行主题、L2 租户、L3 活动、L4 物料 | 只换外衣，不改规则与布局 |

## 主要能力

- **建房与入座**：4 位房号、逐座邀请链接、空座命名、换座、踢出、指定选手；凭据存本机，换设备即换身份。
- **规则引擎**：4 档局型、7 种角色（含白痴变体），发牌、夜间合法性、屠边胜负、平票 PK、猎人开枪全在服务端判定。
- **夜间与白天流程**：守卫 → 狼人 → 女巫 → 预言家逐段推进；遗言、按座位计时发言、投票、PK、强制放逐、复盘。
- **直播贴片**：`/stage/:roomId` 透明底只读页面，可直接作为 OBS 浏览器源。
- **赛事模式**：叫号翻牌、选手库、按账号授予赛事权限；房号前缀区分普通 / 赛事 / 测试。
- **数据中心与飞书**：房间筛选、贴片预设、选手库、赛事权限、管理员；飞书 OAuth 登录与选手绑定。

界面按 480px 竖屏优先设计，配色令牌见 [`docs/07 品牌与VI/VI 规范.md`](./docs/07%20品牌与VI/VI%20规范.md)。

## 快速开始

环境要求：**Node.js ≥ 20**，只依赖 `mysql2` 一个第三方包。

```bash
git clone https://github.com/LNShenyin/star-werewolf.git
cd star-werewolf
npm install
STORE_DRIVER=json node apps/edge/server.mjs   # Windows PowerShell：$env:STORE_DRIVER="json"; node apps/edge/server.mjs
```

打开 `http://localhost:8080/`，首页选「我是主持人」即可建房；数据中心 `/DB` 首次打开会引导创建超级管理员（**没有默认口令**）。同一网段的手机可直接用局域网地址访问。

MySQL 模式、宝塔面板生产部署、环境变量、验收与排障，全部在知识库：[快速开始](https://lnshenyin.feishu.cn/wiki/MAe3wailGiCBhvkigq5c40O1nGd) · [部署与运维](https://lnshenyin.feishu.cn/wiki/CPZywNBFiiaHhvkmPiQcxr6DnVd)。

## 文档

详细内容以飞书知识库为准（[公开文档](https://lnshenyin.feishu.cn/wiki/BuuRwCOTCiqp5JkC2EEcq7jPnkf)），仓库里只保留能独立成立的部分。两边同一套口径，改一处要同步另一处。

| 想了解 | 知识库 | 仓库内 |
|---|---|---|
| 项目定位、分层与术语 | [项目介绍](https://lnshenyin.feishu.cn/wiki/DngnwuLRlirJZZkXOjic96FMnaf) | `docs/02 架构方案/` |
| 安装、启动、MySQL 与宝塔部署 | [快速开始](https://lnshenyin.feishu.cn/wiki/MAe3wailGiCBhvkigq5c40O1nGd) | `deploy/宝塔生产部署.md` |
| 页面入口、房号规则、局型与规则口径 | [功能、页面与规则](https://lnshenyin.feishu.cn/wiki/A3BSwD3wDiGUypkAMTzcwWRjnFc) | `docs/05 运行与部署/运行说明.md` |
| 配置项、升级与回滚、现场排障 | [部署与运维](https://lnshenyin.feishu.cn/wiki/CPZywNBFiiaHhvkmPiQcxr6DnVd) | `docs/05 运行与部署/系统手册.md` |
| 插件机制、能力契约、开发约定 | [插件机制与开发](https://lnshenyin.feishu.cn/wiki/LzPBwckRtizeNHkZN2tcWotSn3f) · [插件目录](https://lnshenyin.feishu.cn/wiki/IFF5wFDjeitAYakBhKHcVdQbnGt) | `packages/*/README.md` |
| 房间服务 `ctx.rooms.v1` | [房间服务](https://lnshenyin.feishu.cn/wiki/FSSVwi6wSiPFfnkLCvEcu9lqnju) | `packages/core/room.mjs` |
| 每个版本改了什么 | [版本迭代（内核）](https://lnshenyin.feishu.cn/wiki/NSyvw1hLBiCbdvkVxIVcKLGAngb) | `VERSION` |
| 品牌、配色、字体与物料 | [品牌与 VI 规范](https://lnshenyin.feishu.cn/wiki/KU5Iw7ed7iaIaJkm344ccVdenQb) | `docs/07 品牌与VI/VI 规范.md` |
| 常见问题 | [常见问题](https://lnshenyin.feishu.cn/wiki/NyuJwATP4iFE0Skqo4CcQLNwnub) | — |

## 仓库可见范围

这是一份**对外开源的代码仓库**，只承载「任何人克隆下来都能自己跑一套」的部分。判据只有一条：**这份内容能不能脱离本团队的环境独立成立**——能，就进仓库；不能，就留在团队内部知识库。

| 内容 | 是否公开 |
|---|---|
| 内核与终端源码、启动与自检脚本、通用部署说明、架构与运行文档、VI 规范（品牌标识除外） | 公开，MIT 授权 |
| 线上功能对照清单、资料台账、云更新接口文档、运维手册、云控与商店链路、授权对接、事故记录、生产配置 | 不公开，仅内部知识库 |

完整边界与例外见 [许可与开源边界](https://lnshenyin.feishu.cn/wiki/JVppwnWBtiJ6C7krsGicXHDDnwh)。仓库内不存放任何真实凭据，示例值一律为占位。

## 目录结构

```
star-werewolf/
├── apps/edge/server.mjs        # 部署层：路由、鉴权、静态资源、飞书外发
├── packages/
│   ├── core/                   # 内核：局型、规则、房间状态机、凭据、存储驱动
│   ├── terminals/              # 四终端页面 + 共享 app.js / app.css + 品牌资产
│   └── themes/night/           # L1 发行主题（紫夜金）
├── scripts/                    # 启动、停止、冒烟、页面自检、仓库同步
├── deploy/                     # 部署脚本与宝塔部署说明
├── docs/                       # 架构方案、运行与部署、品牌 VI
├── assets/                     # 主视觉、品牌标识、角色卡
└── README.md · LICENSE · VERSION
```

依赖方向单向：`terminals → server → core`。内核里不出现 HTML 与 `req/res`，页面里不出现规则判断。

## 参与贡献

1. Fork 后新建分支，一个 PR 只做一件事；改动尽量只落在 `packages/core` 或某个终端内。
2. 先补断言、再改代码，提交前跑通 `node scripts/smoke.mjs`（需先启动服务）与 `node scripts/check-pages.mjs`。
3. 规则改动必须补冒烟断言；接口变化同步更新知识库的接口说明与 `docs/05 运行与部署/`。
4. 不要在终端里复制规则判定——那被视为缺陷，而不是优化。
5. 维护者用 `pwsh -File scripts\sync.ps1 "说明"` 提交并推送；凭据走 Windows 凭据管理器，不要在命令行里贴 token。

仓库：<https://github.com/LNShenyin/star-werewolf> · 反馈走 [Issues](https://github.com/LNShenyin/star-werewolf/issues)。

## 版本与许可

当前内核版本 **0.6.0**，以 `/api/health` 返回的 `version` 为准。`0.x` 视为预发布，接口与数据结构仍可能调整；**1.0.0 起才登记发布日期**，此前的版本只记录改了什么，见 [版本迭代（内核）](https://lnshenyin.feishu.cn/wiki/NSyvw1hLBiCbdvkVxIVcKLGAngb)。

[MIT License](./LICENSE)，Copyright (c) 2026 辽宁神音科技有限公司。项目名称「star-werewolf / 星光狼人杀」、标识与默认主题品牌资源（`packages/terminals/assets/brand/`）属商标与品牌资产，不在许可证授权范围内，二次发行请更换名称与标识。
