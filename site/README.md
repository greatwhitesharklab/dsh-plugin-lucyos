# LucyOS 站点（site/）

这是 LucyOS 子域站点 `https://lucyos.greatwhitesharklab.com` 的源代码，基于 [VitePress](https://vitepress.dev) 1.x，全站双语（英文为默认语言，`/zh/` 为中文镜像）。站点与开源包同仓版本化：本目录位于 `greatwhitesharklab/dsh-plugin-lucyos` 仓库的 `site/` 下。

## 目录结构

```text
site/
├── .vitepress/
│   ├── config.mts            # 站点 / 双语 / 导航 / 侧栏 / 本地搜索 / 页脚配置
│   └── theme/
│       ├── index.ts          # 自定义主题入口
│       └── lang-redirect.mjs # 浏览器语言自动跳转（仅客户端）
├── index.md                  # 英文首页
├── guide/                    # 英文文档
│   ├── overview.md
│   └── packages/session-persistence-postgres/
│       ├── overview.md
│       ├── install-config.md
│       └── switch-limitations.md
├── zh/                       # 中文镜像（与英文页面一一对应）
│   ├── index.md
│   └── guide/...
├── package.json              # 独立 npm 项目（不加入根 workspace）
├── package-lock.json         # 锁定依赖（npm lockfile，随站点提交）
└── README.md
```

根仓库的 `package.json` workspace 只包含 `packages/*`，`site/` 不被收编；它有自己的 `package.json` 和 `package-lock.json`，在 `site/` 目录用 npm 独立安装与构建。选择提交 `site/package-lock.json`（而不是 pnpm lock）是因为 Cloudflare Pages 的构建命令使用 npm，lockfile 用来锁定 VitePress 1.x 的确切依赖树，避免构建漂移。

## 本地开发

```bash
cd site
npm install
npm run docs:dev       # 本地开发
npm run docs:build     # 构建到 site/.vitepress/dist
npm run docs:preview   # 预览构建产物
```

站点 `node_modules/`、`.vitepress/cache/`、`.vitepress/dist/` 均不入库（见 `site/.gitignore`）。页面内容全部依据仓库真实资料整理：根 `README.md` / `README.zh-CN.md` 的理念口径，以及 `packages/session-persistence-postgres/` 下的 README 与 `docs/switch-sqlite-to-postgres(.zh).md`。

## 语言行为

- 默认英文；浏览器语言以 `zh` 开头且访客未手动选过语言时，客户端自动跳到 `/zh/` 对应页面。
- 手动通过导航栏语言菜单切换后，选择会记在 `localStorage`（`lucyos.lang.choice`），之后不再自动跳转。
- 跳转脚本只在客户端运行；禁用 JS 时（以及爬虫抓取时）访问到的是静态构建的英文默认页。

## Cloudflare Pages 部署配置

在 Cloudflare Pages 面板创建项目并连接仓库，按下表配置：

| 配置项 | 值 |
|---|---|
| Provider | Cloudflare Pages |
| 连接仓库（Connect repo） | `greatwhitesharklab/dsh-plugin-lucyos` |
| Production branch | `main` |
| Root directory | `site` |
| Build command | `npm run docs:build` |
| Output directory | `.vitepress/dist` |
| 环境变量 | `NODE_VERSION=22` |
| 自定义域 | `lucyos.greatwhitesharklab.com`（在 CF Pages 面板 → Custom domains 绑定） |

说明：

- Root directory 设为 `site` 后，Build command 与 Output directory 都相对于 `site/` 解析；VitePress 默认输出目录是 `.vitepress/dist`。
- `NODE_VERSION=22` 按 Cloudflare Pages 构建环境设置。仓库根 `package.json` 的 `packageManager` 是 `pnpm@11.28.5`，Cloudflare Pages 的 corepack 会使用 pnpm 11，需要 Node ≥22.13；设置成 Node 20 会因缺少 `node:sqlite` 导致构建失败（`ERR_UNKNOWN_BUILTIN_MODULE: node:sqlite`）。`site/.nvmrc` 也同步为 `22`，本地开发建议使用 Node 22+（与仓库根 `engines` 要求一致）。
- Cloudflare Pages 会用 pnpm 11.28.5 安装 `site/` 的依赖（来自仓库根 `packageManager`）；pnpm 11 默认不执行依赖的 build scripts，`site/pnpm-workspace.yaml` 里已用 `allowBuilds` 允许 `esbuild`（pnpm 11 起 `onlyBuiltDependencies` 已移除，`package.json` 的 `pnpm` 字段不再读取），否则 `pnpm install` 会因 `[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: esbuild@0.21.5` 失败。
- 自定义域 `lucyos.greatwhitesharklab.com` 在 Cloudflare Pages 面板的 **Custom domains** 中绑定；若域名托管在 Cloudflare DNS，面板会自动创建对应 DNS 记录并签发/续期 TLS 证书。**不要在仓库里放 `CNAME` 文件**。
- **PR preview**：Cloudflare Pages 对非 production 分支的 PR 自动生成 Preview 部署；无需额外配置。
- 不包含统计、联系表单或其它项目内容。

### 需在 Cloudflare 面板完成的步骤（仓库代码无法代做）

1. Workers & Pages → Create → Pages → Connect to Git，选择 `greatwhitesharklab/dsh-plugin-lucyos`。
2. 按上表填写 production branch、Root directory、Build command、Output directory，并添加环境变量 `NODE_VERSION=22`。
3. 部署成功后，在项目 → Custom domains 添加 `lucyos.greatwhitesharklab.com`，等待 CF DNS 自动记录与 TLS 生效。
4. 如默认分支保护/构建权限需要，确认 CF Pages 的 GitHub App 对该仓库有读取权限。

## 许可

站点内容与仓库一致，遵循根仓库 [MIT License](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/LICENSE)（© 2026 greatwhitesharklab）。
