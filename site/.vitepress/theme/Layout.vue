<script setup lang="ts">
import { computed } from 'vue'
import { useData } from 'vitepress'
import DefaultTheme from 'vitepress/theme-without-fonts'

const { lang, page } = useData()
const zh = computed(() => lang.value.startsWith('zh'))
const path = computed(
  () =>
    '/' +
    page.value.relativePath.replace(/^zh\//, '').replace(/(index)?\.md$/, ''),
)
const pkg = computed(
  () =>
    (zh.value ? '/zh' : '') + '/guide/packages/session-persistence-postgres',
)
</script>

<template>
  <DefaultTheme.Layout>
    <template #nav-bar-title-after
      ><span class="version">PG v0.2.13</span></template
    >
    <template #nav-bar-content-after>
      <a
        v-if="!page.isNotFound"
        class="locale"
        :href="(zh ? '' : '/zh') + path"
        :lang="zh ? 'en' : 'zh'"
        >{{ zh ? 'EN' : '中文' }}</a
      >
    </template>
    <template #home-hero-info-before>
      <div class="kicker">
        {{ zh ? '理念阶段' : 'Manifesto phase' }} · DeepSeek Harness
      </div>
    </template>
    <template #home-features-after>
      <section class="release">
        <div class="kicker">
          {{ zh ? '首个开源包' : 'First open-source package' }} · MIT
        </div>
        <h2>
          {{
            zh
              ? 'PostgreSQL 会话持久化与全文检索'
              : 'PostgreSQL session persistence and full-text search'
          }}
        </h2>
        <code
          >@greatwhitesharklab/lucyos-session-persistence-postgres@0.2.13</code
        >
        <p>DeepSeek Harness 0.3.0-rc.2 / 0.4.0-alpha.1 · Node.js ≥ 22.13</p>
        <a :href="pkg + '/install-config'"
          >{{ zh ? '安装与配置' : 'Install & configuration' }} →</a
        >
      </section>
    </template>
    <template #doc-before>
      <div class="kicker">
        {{
          path.includes('/packages/')
            ? 'PostgreSQL · v0.2.13'
            : zh
              ? '指南'
              : 'Guide'
        }}
      </div>
    </template>
  </DefaultTheme.Layout>
</template>
