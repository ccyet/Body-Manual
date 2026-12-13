import DefaultTheme from 'vitepress/theme-without-fonts'
import { h, nextTick, onMounted, watch } from 'vue'
import { useRoute } from 'vitepress'
import mediumZoom from 'medium-zoom'
import MetaBar from './MetaBar.vue'
import DocNote from './DocNote.vue'
import HomeSearch from './HomeSearch.vue'
import HomeHot from './HomeHot.vue'
import 'lxgw-wenkai-webfont/lxgwwenkai-regular.css'
import './custom.css'

export default {
  extends: DefaultTheme,
  Layout: () =>
    h(DefaultTheme.Layout, null, {
      'doc-footer-before': () => h(DocNote),
      'home-hero-actions-after': () => h(HomeSearch),
      'home-features-after': () => h(HomeHot),
    }),
  enhanceApp({ app }) {
    app.component('MetaBar', MetaBar)
  },
  setup() {
    // 正文图片点开放大（手机上看标注小字）
    const route = useRoute()
    let z: ReturnType<typeof mediumZoom> | null = null
    onMounted(() => { z = mediumZoom('.vp-doc img', { background: 'rgba(10,10,10,0.92)', margin: 16 }) })
    watch(() => route.path, () => nextTick(() => { z?.detach(); z?.attach('.vp-doc img') }))
  },
}
