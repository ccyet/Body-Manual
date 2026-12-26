<script setup lang="ts">
// 替换 VitePress 1.6.4 自带的 VPDocAsideOutline（config.mts 里用 alias 指过来）。
// 模板和样式照抄原版；改的是「本页目录」高亮那段：
// 原版 useActiveAnchor 在 onMounted 里排一个 requestAnimationFrame，滚动处理又用 setTimeout 做节流，
// 组件卸载时只摘掉 scroll 监听，没有取消已经排上的 rAF 和 setTimeout。
// 慢机器上从条目页切走（SPA 跳转、整页导航）时，这些回调在卸载后才执行，marker 已经是 null，
// 读 marker.value.style 抛 TypeError（CI run 49492211311 的两条 RUNTIME_EXCEPTION）。
// 这里卸载时取消所有排队的回调，并在每次改样式前确认 container / marker 还挂在页面上。
import { getScrollOffset, onContentUpdated, useData } from 'vitepress'
import { onMounted, onUnmounted, onUpdated, ref, shallowRef } from 'vue'
import { getHeaders, resolveTitle } from 'vitepress/dist/client/theme-default/composables/outline.js'
import { useAside } from 'vitepress/dist/client/theme-default/composables/aside.js'
import VPDocOutlineItem from 'vitepress/dist/client/theme-default/components/VPDocOutlineItem.vue'

interface MenuItem {
  element: HTMLElement
  link: string
  children?: MenuItem[]
}

const { frontmatter, theme } = useData()

const headers = shallowRef<MenuItem[]>([])

onContentUpdated(() => {
  headers.value = getHeaders(frontmatter.value.outline ?? theme.value.outline)
})

const container = ref<HTMLElement | null>(null)
const marker = ref<HTMLElement | null>(null)

const { isAsideEnabled } = useAside()
let alive = false
let rafId = 0
let throttleTimer: ReturnType<typeof setTimeout> | undefined
let debounceTimer: ReturnType<typeof setTimeout> | undefined
let throttled = false
let prevActiveLink: HTMLAnchorElement | null = null

// 与原版 throttleAndDebounce(setActiveLink, 100) 行为一致，但计时器可在卸载时取消
function onScroll() {
  if (debounceTimer) clearTimeout(debounceTimer)
  if (!throttled) {
    setActiveLink()
    throttled = true
    throttleTimer = setTimeout(() => { throttled = false }, 100)
  } else {
    debounceTimer = setTimeout(setActiveLink, 100)
  }
}

onMounted(() => {
  alive = true
  rafId = requestAnimationFrame(setActiveLink)
  window.addEventListener('scroll', onScroll)
})

onUpdated(() => {
  // sidebar update means a route change
  activateLink(location.hash)
})

onUnmounted(() => {
  alive = false
  window.removeEventListener('scroll', onScroll)
  cancelAnimationFrame(rafId)
  if (throttleTimer) clearTimeout(throttleTimer)
  if (debounceTimer) clearTimeout(debounceTimer)
  prevActiveLink = null
})

function flatHeaders(items: MenuItem[], out: { element: HTMLElement; link: string }[] = []) {
  for (const item of items) {
    out.push({ element: item.element, link: item.link })
    if (item.children?.length) flatHeaders(item.children, out)
  }
  return out
}

function getAbsoluteTop(element: HTMLElement | null): number {
  let offsetTop = 0
  while (element !== document.body) {
    if (element === null) return NaN
    offsetTop += element.offsetTop
    element = element.offsetParent as HTMLElement | null
  }
  return offsetTop
}

function setActiveLink() {
  if (!alive || !isAsideEnabled.value) return

  const scrollY = window.scrollY
  const innerHeight = window.innerHeight
  const offsetHeight = document.body.offsetHeight
  const isBottom = Math.abs(scrollY + innerHeight - offsetHeight) < 1

  const list = flatHeaders(headers.value)
    .map(({ element, link }) => ({ link, top: getAbsoluteTop(element) }))
    .filter(({ top }) => !Number.isNaN(top))
    .sort((a, b) => a.top - b.top)

  if (!list.length || scrollY < 1) {
    activateLink(null)
    return
  }
  if (isBottom) {
    activateLink(list[list.length - 1].link)
    return
  }
  let activeLink: string | null = null
  for (const { link, top } of list) {
    if (top > scrollY + getScrollOffset() + 4) break
    activeLink = link
  }
  activateLink(activeLink)
}

function activateLink(hash: string | null) {
  if (prevActiveLink) prevActiveLink.classList.remove('active')
  const box = container.value
  const bar = marker.value
  if (!alive || !box || !bar) {
    prevActiveLink = null
    return
  }
  prevActiveLink = hash == null
    ? null
    : box.querySelector<HTMLAnchorElement>(`a[href="${decodeURIComponent(hash)}"]`)
  if (prevActiveLink) {
    prevActiveLink.classList.add('active')
    bar.style.top = prevActiveLink.offsetTop + 39 + 'px'
    bar.style.opacity = '1'
  } else {
    bar.style.top = '33px'
    bar.style.opacity = '0'
  }
}
</script>

<template>
  <nav
    aria-labelledby="doc-outline-aria-label"
    class="VPDocAsideOutline"
    :class="{ 'has-outline': headers.length > 0 }"
    ref="container"
  >
    <div class="content">
      <div class="outline-marker" ref="marker" />

      <div
        aria-level="2"
        class="outline-title"
        id="doc-outline-aria-label"
        role="heading"
      >
        {{ resolveTitle(theme) }}
      </div>

      <VPDocOutlineItem :headers="headers" :root="true" />
    </div>
  </nav>
</template>

<style scoped>
.VPDocAsideOutline {
  display: none;
}

.VPDocAsideOutline.has-outline {
  display: block;
}

.content {
  position: relative;
  border-left: 1px solid var(--vp-c-divider);
  padding-left: 14px;
  font-size: var(--fs-sm, 13px);
  font-weight: 400;
}

.outline-marker {
  position: absolute;
  top: 32px;
  left: -1px;
  z-index: 0;
  opacity: 0;
  width: 2px;
  border-radius: 2px;
  height: 18px;
  background-color: var(--vp-c-brand-1);
  transition:
    top var(--dur-panel, 220ms) var(--ease-out, cubic-bezier(0.22, 1, 0.36, 1)),
    background-color var(--dur-state, 160ms),
    opacity var(--dur-panel, 220ms);
}

.outline-title {
  line-height: 30px;
  font-size: var(--fs-xs, 12px);
  font-weight: 600;
  letter-spacing: 0.06em;
  color: var(--vp-c-text-3);
}
</style>
