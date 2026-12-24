import { defineConfig } from 'vitepress'

const REPO_URL = 'https://github.com/greatwhitesharklab/dsh-plugin-lucyos'
const PACKAGE_DOCS = '/guide/packages/session-persistence-postgres'
const PACKAGE_DOCS_ZH = '/zh/guide/packages/session-persistence-postgres'

const enSidebar = {
  '/guide/': [
    {
      text: 'Guide',
      items: [{ text: 'Overview', link: '/guide/overview' }]
    },
    {
      text: 'Open-source packages',
      items: [
        {
          text: 'Session persistence (PostgreSQL)',
          collapsed: false,
          items: [
            { text: 'Overview', link: `${PACKAGE_DOCS}/overview` },
            { text: 'Install & configuration', link: `${PACKAGE_DOCS}/install-config` },
            { text: 'Switch & limitations', link: `${PACKAGE_DOCS}/switch-limitations` }
          ]
        }
      ]
    }
  ]
}

const zhSidebar = {
  '/zh/guide/': [
    {
      text: '指南',
      items: [{ text: '概览', link: '/zh/guide/overview' }]
    },
    {
      text: '开源包',
      items: [
        {
          text: '会话持久化（PostgreSQL）',
          collapsed: false,
          items: [
            { text: '概览', link: `${PACKAGE_DOCS_ZH}/overview` },
            { text: '安装与配置', link: `${PACKAGE_DOCS_ZH}/install-config` },
            { text: '切库与限制', link: `${PACKAGE_DOCS_ZH}/switch-limitations` }
          ]
        }
      ]
    }
  ]
}

const footerHtml =
  'Built with <a href="https://vitepress.dev" target="_blank" rel="noreferrer">VitePress</a>' +
  ' · <a href="https://github.com/greatwhitesharklab/dsh-plugin-lucyos" target="_blank" rel="noreferrer">GitHub</a>' +
  ' · <a href="https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/LICENSE" target="_blank" rel="noreferrer">MIT License</a>'

export default defineConfig({
  title: 'LucyOS',
  description:
    'An AI-native organization OS on DeepSeek Harness: roles as configuration, the ledger as the single source of truth, and human interventions as the completeness metric.',
  base: '/',
  appearance: false,
  head: [['link', { rel: 'icon', href: '/mark.png' }]],
  cleanUrls: true,
  srcExclude: ['README.md'],

  // VitePress uses a non-root locale key as the URL prefix, so the key is `zh`
  // to serve the Chinese mirror under `/zh/`; the language tag stays `zh-CN`.
  locales: {
    root: {
      label: 'English',
      lang: 'en-US',
      title: 'LucyOS',
      description:
        'An AI-native organization OS on DeepSeek Harness: roles as configuration, the ledger as the single source of truth, and human interventions as the completeness metric.'
    },
    zh: {
      label: '简体中文',
      lang: 'zh-CN',
      title: 'LucyOS',
      description:
        '运行在 DeepSeek Harness 之上的 AI 原生组织操作系统：角色即配置，账本是唯一事实源，人的介入是完成度的度量。',
      themeConfig: {
        nav: [
          { text: '首页', link: '/zh/' },
          { text: '文档', link: '/zh/guide/overview' }
        ],
        sidebar: zhSidebar,
        sidebarMenuLabel: '文档菜单',
        outline: { label: '本页目录' },
        docFooter: { prev: '上一页', next: '下一页' },
        footer: {
          message: footerHtml,
          copyright: '© 2026 greatwhitesharklab'
        }
      }
    }
  },

  themeConfig: {
    logo: '/mark.png',
    siteTitle: 'LucyOS',
    nav: [
      { text: 'Home', link: '/' },
      { text: 'Docs', link: '/guide/overview' }
    ],
    sidebar: enSidebar,
    socialLinks: [{ icon: 'github', link: REPO_URL }],
    search: { provider: 'local' },
    footer: {
      message: footerHtml,
      copyright: '© 2026 greatwhitesharklab'
    }
  }
})
