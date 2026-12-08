# Trae Admin

Trae 本地积分与项目管理后台：账号、套餐、积分一屏概览，用量自动同步并缓存到本地 SQLite，按「项目 → 会话」浏览与搜索。

> 仅本机运行：官网 <http://127.0.0.1:8791/> ，管理后台 <http://127.0.0.1:8791/dashboard/> ，由 PM2 托管，Trae 重启不影响。
>
> 在线主页：<https://flameleo11.github.io/trae_jifen/site/>

## 功能

- 账号、套餐、额度、余额展示（官方接口）
- 积分用量同步，缓存到本地 SQLite（近 90 天）
- 近 14 天积分趋势 + 最近 200 条消耗明细
- 本地 Trae 项目列表，展开查看会话（讨论）
- 搜索项目名 / 会话标题，命中即定位
- 登录态复用、自动同步（10 分钟检查）、一键复制 ID / 路径

## 快速开始

```bash
npm install
npm start                 # 后台 http://127.0.0.1:8791/dashboard/
```

需要登录时：

```bash
npm run login             # 打开浏览器窗口登录并同步
```

PM2 常驻：

```bash
pm2 start ecosystem.config.cjs
pm2 save
```

## 目录

```
server.mjs        HTTP 服务、接口、数据聚合
lib/              数据源与存储（state / logs / collector / store）
public/           后台页面与官网宣传页
scripts/          命令行同步工具
doc/              开发文档、设计文档、接手文档
data/             运行时数据（SQLite、登录态、日志，不进 Git）
```

## 文档

- [开发文档](doc/开发文档.md)
- [功能与界面设计文档](doc/功能和界面设计文档.md)
- [开发接手文档](doc/开发接手文档.md)

## 官网

- 线上主页：<https://flameleo11.github.io/trae_jifen/site/>
- 本地主页：<http://127.0.0.1:8791/>
- 后台入口：<http://127.0.0.1:8791/dashboard/>

## 技术栈

Node.js 24 · node:http · node:sqlite · playwright-core · 原生 HTML/CSS/JS · PM2

## License

[MIT](LICENSE) © 2026 flameleo11
