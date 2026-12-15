<script setup lang="ts">
// 页面最底部的备案号。号码来自构建时的环境变量 ICP_NUMBER / GONGAN_NUMBER（见 .vitepress/site-env.mjs），
// 没设时 index.ts 不渲染这个组件
import { computed } from 'vue'
import { useData } from 'vitepress'
import { useSidebar } from 'vitepress/theme-without-fonts'

const { theme } = useData()
const { hasSidebar } = useSidebar()
const beian = computed(() => (theme.value as any).beian as { icp: string; gongan: string; gonganCode: string })
const gonganHref = computed(() =>
  beian.value.gonganCode ? `https://beian.mps.gov.cn/#/query/webSearch?code=${beian.value.gonganCode}` : '',
)
</script>

<template>
  <footer class="site-beian" :class="{ 'has-sidebar': hasSidebar }">
    <a v-if="beian.icp" class="beian-item" href="https://beian.miit.gov.cn/" target="_blank" rel="noopener">{{ beian.icp }}</a>
    <template v-if="beian.gongan">
      <a v-if="gonganHref" class="beian-item" :href="gonganHref" target="_blank" rel="noopener">{{ beian.gongan }}</a>
      <span v-else class="beian-item">{{ beian.gongan }}</span>
    </template>
  </footer>
</template>

<style scoped>
.site-beian {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 2px 16px;
  padding: 14px 24px calc(14px + env(safe-area-inset-bottom));
  font-size: 12px;
  line-height: 1.7;
  color: var(--vp-c-text-3);
  text-align: center;
}
/* 每个号码整体不断行，两个号码之间可以换行 */
.beian-item {
  white-space: nowrap;
  color: inherit;
  text-decoration: none;
}
a.beian-item:hover {
  color: var(--vp-c-text-2);
  text-decoration: underline;
  text-underline-offset: 3px;
}
/* 宽屏有固定侧栏时让开侧栏，和正文居中对齐 */
@media (min-width: 960px) {
  .site-beian.has-sidebar { padding-left: calc(var(--vp-sidebar-width) + 24px); }
}
@media (min-width: 1440px) {
  .site-beian.has-sidebar {
    padding-left: calc((100vw - var(--vp-layout-max-width)) / 2 + var(--vp-sidebar-width) + 24px);
    padding-right: calc((100vw - var(--vp-layout-max-width)) / 2 + 24px);
  }
}
</style>
