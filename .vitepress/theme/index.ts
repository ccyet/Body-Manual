import DefaultTheme from 'vitepress/theme-without-fonts'
import { h, nextTick, onMounted, onUnmounted, provide, watch } from 'vue'
import { useData, useRoute } from 'vitepress'
import mediumZoom from 'medium-zoom'
import MetaBar from './MetaBar.vue'
import BodyLocator from './BodyLocator.vue'
import DocNote from './DocNote.vue'
import BodyMapHome from './body-map/BodyMapHome.vue'
import HomeHot from './HomeHot.vue'
import NotFound from './NotFound.vue'
import SiteBeian from './SiteBeian.vue'
import { onDocClick, pageEnter, revealHashTarget, warmSearch } from './interactions'
import 'lxgw-wenkai-webfont/lxgwwenkai-regular.css'
import './custom.css'
import './body-map/body-map.css'

export default {
  extends: DefaultTheme,
  Layout: () => {
    const { theme } = useData()
    return h(DefaultTheme.Layout, null, {
      'doc-footer-before': () => h(DocNote),
      'aside-top': () => h(BodyLocator, { place: 'aside' }),
      'home-hero-before': () => h(BodyMapHome),
      'home-features-after': () => h(HomeHot),
      'not-found': () => h(NotFound),
      // 备案号：设了 ICP_NUMBER / GONGAN_NUMBER 才渲染，所有页面底部都显示；不设时不输出任何东西
      'layout-bottom': () => ((theme.value as any).beian ? h(SiteBeian) : null),
    })
  },
  enhanceApp({ app }) {
    app.component('MetaBar', MetaBar)
    app.component('BodyLocator', BodyLocator)
  },
  setup() {
    const route = useRoute()
    const { isDark, site } = useData()

    // 深浅色切换：整页交叉淡入，不是一下子翻过去；浏览器不支持或开了「减少动态效果」时直接切
    provide('toggle-appearance', async () => {
      const flip = () => { isDark.value = !isDark.value }
      const vt = (document as any).startViewTransition
      if (!vt || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return flip()
      await vt.call(document, async () => { flip(); await nextTick() }).ready
    })

    // 正文图片点开放大（手机上看标注小字）
    let z: ReturnType<typeof mediumZoom> | null = null
    const warmOnIntent = (e: Event) => {
      if ((e.target as HTMLElement | null)?.closest?.('.VPNavBarSearch, .home-search')) warmSearch()
    }
    const onHash = () => revealHashTarget()
    onMounted(() => {
      z = mediumZoom('.vp-doc img', { background: 'rgba(10,10,10,0.92)', margin: 16 })
      document.addEventListener('click', onDocClick, true)
      document.addEventListener('pointerover', warmOnIntent, { passive: true })
      document.addEventListener('touchstart', warmOnIntent, { passive: true })
      document.addEventListener('focusin', warmOnIntent)
      window.addEventListener('hashchange', onHash)
      // 首页的主要动作就是搜：空闲时先取好索引
      if (route.path.replace(/index(\.html)?$/, '') === site.value.base || document.querySelector('.home-search')) {
        ;((window as any).requestIdleCallback ?? ((f: () => void) => setTimeout(f, 1200)))(() => warmSearch())
      }
      nextTick(() => revealHashTarget())
    })
    onUnmounted(() => {
      document.removeEventListener('click', onDocClick, true)
      document.removeEventListener('pointerover', warmOnIntent)
      document.removeEventListener('touchstart', warmOnIntent)
      document.removeEventListener('focusin', warmOnIntent)
      window.removeEventListener('hashchange', onHash)
    })
    watch(() => route.path, () => nextTick(() => {
      z?.detach(); z?.attach('.vp-doc img')
      pageEnter()
      // 等 VitePress 自己滚到锚点后再提示落点
      setTimeout(() => revealHashTarget(), 60)
    }))
    watch(() => route.hash, () => nextTick(() => revealHashTarget()))
  },
}
