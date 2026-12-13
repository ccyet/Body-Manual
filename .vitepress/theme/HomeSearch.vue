<script setup lang="ts">
// 首页大号搜索入口：点一下打开站内搜索
function open() {
  const btn = document.querySelector<HTMLButtonElement>('.VPNavBarSearch button, #local-search button')
  if (btn) btn.click()
  else window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, metaKey: true }))
}
</script>

<template>
  <button class="home-search" type="button" @click="open">
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2"/><path d="M20 20l-3.5-3.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
    <span>搜：骨盆前倾、富贵包、腰酸……</span>
  </button>
</template>
