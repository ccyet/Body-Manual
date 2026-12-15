<script setup lang="ts">
// 首页第一屏：人体地图。文字（标题、说明、搜索、常被问到的 8 条、署名）全部服务端渲染，
// 搜索引擎、读屏和没开脚本的读者都拿得到；三维和交互由 app.js 在挂载后接管（懒加载分块）。
// 这里的模板不依赖任何会变的状态，挂载后不会重渲染，app.js 改动其中的节点是安全的。
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useData, withBase } from 'vitepress'
import { vitruvian } from '../../../public/body-map/data/pack.json'
import { buildVitruvian } from './vitruvian'

const { theme, isDark } = useData()
const hot = ((theme.value as any).hot ?? []).filter((x: any) => x.link) as { id: string; title: string; link: string }[]
const shortTitle = (t: string) => t.split('、')[0]
const vit = buildVitruvian(vitruvian as any)
const assetBase = withBase('/body-map/')
const posterVars = {
  '--poster-light': `url("${assetBase}stills/poster-light.webp")`,
  '--poster-dark': `url("${assetBase}stills/poster-dark.webp")`,
}

const rootEl = ref<HTMLElement | null>(null)
let handle: { setTheme: (m: string) => void; destroy: () => void } | null = null
let disposed = false

function openSearch() {
  const btn = document.querySelector<HTMLButtonElement>('.VPNavBarSearch button, #local-search button')
  if (btn) btn.click()
  else window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, metaKey: true }))
}

function showLoadError() {
  const el = rootEl.value
  if (!el) return
  el.dataset.mode = 'error'
  el.querySelector<HTMLElement>('#fallback-box')?.removeAttribute('hidden')
}

async function mount() {
  try {
    const { createBodyMap } = await import('./app.js')
    if (disposed || !rootEl.value) return
    handle = createBodyMap({
      root: rootEl.value,
      assetBase,
      siteBase: withBase('/'),
      isDark: isDark.value,
    })
  } catch (err) {
    console.error(err)
    showLoadError()
  }
}

onMounted(() => {
  rootEl.value?.querySelector('#retry-data-btn')?.addEventListener('click', () => {
    if (!handle) location.reload()
  })
  mount()
})
watch(isDark, (v) => handle?.setTheme(v ? 'dark' : 'light'))
onBeforeUnmount(() => {
  disposed = true
  handle?.destroy()
  handle = null
})
</script>

<template>
  <section ref="rootEl" id="body-map" class="bm-root" data-mode="loading" data-still="poster" :style="posterVars" aria-labelledby="bm-title">
    <div id="sr-announcer" class="sr-only" aria-live="polite" aria-atomic="true"></div>

    <div id="stage-shell" class="stage-shell">
      <div id="load-track" class="load-track" aria-hidden="true"><div id="load-bar" class="load-bar"></div></div>

      <!-- 静帧和维特鲁威线稿：画在圆的外接正方形里，三维照着这个框取景，第一帧和静帧重合 -->
      <div id="figure-slot" class="figure-slot" aria-hidden="true">
        <div id="vit-frame" class="vit-frame">
          <div id="poster-img" class="poster"></div>
          <svg id="vitruvian-layer" class="vitruvian-layer" data-show="true" viewBox="0 0 1000 1000" preserveAspectRatio="none" focusable="false">
            <g class="vit-ghost"><path v-for="(d, i) in vit.ghosts" :key="i" :d="d" /></g>
            <path class="vit-guides" :d="vit.guides" />
            <g class="vit-main">
              <circle :cx="vit.circle.cx" :cy="vit.circle.cy" :r="vit.circle.r" />
              <rect :x="vit.square.x" :y="vit.square.y" :width="vit.square.size" :height="vit.square.size" />
              <path :d="vit.main" />
              <circle class="vit-center-dot" :cx="vit.circle.cx" :cy="vit.circle.cy" r="2" />
            </g>
          </svg>
        </div>
        <img id="still-img" class="still-img" alt="" decoding="async" />
      </div>

      <canvas id="gl-canvas" tabindex="-1" aria-hidden="true" role="img" aria-label="三维人体肌肉与骨骼，可用左右方向键旋转、加减号缩放，也可以在旁边的面板按困扰或部位查看"></canvas>

      <div class="stage-scrim" aria-hidden="true"></div>

      <div id="callout-layer" class="callout-layer" data-show="false" aria-hidden="true">
        <svg id="callout-svg" class="callout-svg">
          <polyline id="callout-line" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
          <circle id="callout-dot-halo" r="8" />
          <circle id="callout-dot" r="3.8" />
        </svg>
        <div id="callout-pill" class="callout-pill">
          <span id="callout-name" class="callout-name"></span>
          <span id="callout-sub" class="callout-sub"></span>
        </div>
      </div>

      <div id="demo-cursor" class="demo-cursor" hidden aria-hidden="true"></div>

      <div id="hud-left" class="hud-left">
        <div id="hero-copy" class="hero-copy">
          <h1 id="bm-title" class="hero-title">身体问题索引</h1>
          <p class="hero-sub">按通俗说法或部位就能查到条目。看清这块结构在身体哪里、研究怎么说、平时可以怎么练，每条附证据等级和出处。</p>
          <button class="home-search" type="button" @click="openSearch">
            <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2" /><path d="M20 20l-3.5-3.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" /></svg>
            <span>搜：骨盆前倾、富贵包、腰酸……</span>
          </button>
        </div>

        <div id="problem-bar" class="problem-bar">
          <p class="hot-label"><span class="coral-dot" aria-hidden="true"></span>常被问到的<span class="hot-hint">点一个，相关结构会一起亮起来</span></p>
          <div id="hot-row" class="hot-row" role="group" aria-label="常被问到的困扰">
            <a v-for="h in hot" :key="h.id" class="p-chip" :data-pid="h.id" :href="withBase(h.link)">{{ shortTitle(h.title) }}</a>
            <button id="more-toggle" class="more-chip" type="button" aria-expanded="false" aria-controls="drawer-shell"><span>全部 46 个问题</span><span class="more-caret" aria-hidden="true">▸</span></button>
          </div>

          <div id="drawer-shell" class="drawer-shell" data-open="false" inert>
            <div class="drawer-inner">
              <div class="filter-row">
                <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2" /><path d="M20 20l-3.5-3.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" /></svg>
                <label class="sr-only" for="problem-search">在 46 个问题和 34 张肌群卡里找</label>
                <input id="problem-search" type="search" placeholder="输通俗说法或部位，如：塌腰、鼠标手、脚踝" autocomplete="off" />
                <button id="clear-search" class="clear-btn" type="button" hidden aria-label="清空输入">清空</button>
              </div>
              <div id="cat-tabs" class="cat-tabs" role="tablist" aria-label="按问题分类或身体部位浏览"></div>
              <div id="region-chips" class="region-chips" role="group" aria-label="7 个身体分区" hidden></div>
              <div id="all-chips" class="all-chips" role="group" aria-label="列表"></div>
            </div>
          </div>
        </div>

        <div id="active-box" class="active-box" data-open="false" data-sheet="peek" inert>
          <div id="active-inner" class="active-inner">
            <button id="sheet-grabber" class="sheet-grabber" type="button" aria-label="展开或收起详情" aria-expanded="false"><span class="grabber-bar" aria-hidden="true"></span></button>
            <div class="ap-head">
              <div class="ap-title-wrap">
                <span id="ap-kicker" class="ap-kicker"></span>
                <h2 id="ap-title" class="ap-title"></h2>
              </div>
              <div class="ap-head-btns">
                <button id="ap-switch" class="btn-ghost-sm ap-switch-btn" type="button" aria-controls="drawer-shell" aria-expanded="false">换一个</button>
                <button id="ap-reset" class="btn-ghost-sm" type="button">回到全身</button>
              </div>
            </div>
            <p id="ap-caption" class="ap-caption"></p>
            <ul id="ap-muscles" class="ap-muscles" aria-label="相关肌群"></ul>
            <div id="picked-detail-shell" class="picked-detail-shell" data-open="false" inert>
              <div class="picked-detail-inner">
                <div class="pd-head">
                  <div>
                    <span id="pd-kicker" class="pd-kicker"></span>
                    <h3 id="pd-name" class="pd-name"></h3>
                  </div>
                  <button id="pd-close" class="pd-close" type="button" aria-label="收起单块肌群">收起单看</button>
                </div>
                <p id="pd-note" class="pd-note"></p>
                <div id="pd-probs-wrap" class="pd-probs-wrap">
                  <span id="pd-prob-label" class="pd-label">也和这些问题有关：</span>
                  <div id="pd-probs" class="pd-probs"></div>
                </div>
                <a id="pd-link" class="pd-link" :href="withBase('/索引_按部位')">看这块肌肉的详细介绍 <span aria-hidden="true">→</span></a>
              </div>
            </div>
            <div id="ap-actions" class="ap-actions">
              <a id="ap-link" class="cta-primary" :href="withBase('/索引_按问题')">看这一条的自查和练法 <span aria-hidden="true">→</span></a>
            </div>
          </div>
        </div>
      </div>

      <div id="hud-bottom" class="hud-bottom" data-hidden="true" inert>
        <div id="layer-seg" class="layer-seg" role="group" aria-label="看到哪一层">
          <span id="seg-thumb" class="seg-thumb" aria-hidden="true"></span>
          <button type="button" data-layer="superficial" data-idx="0" aria-pressed="true">浅层肌</button>
          <button type="button" data-layer="deep" data-idx="1" aria-pressed="false">深层肌</button>
          <button type="button" data-layer="bone" data-idx="2" aria-pressed="false">骨骼</button>
        </div>
        <button id="reset-view-btn" class="reset-view-pill" type="button" data-show="false" tabindex="-1" inert>回到正面全身</button>
      </div>

      <button id="three-optin" class="three-optin" type="button" hidden>转动看三维模型<span class="optin-size">约 2.2 MB</span></button>
      <div id="load-hint" class="load-hint" data-show="false" role="status"></div>

      <p id="stage-credit" class="stage-credit">
        三维画面只用来看清结构在哪里，不能判断病因或替代面诊 · 模型改编自 Z-Anatomy / BodyParts3D © DBCLS（筛选、合并、减面），按
        <a href="https://creativecommons.org/licenses/by-sa/4.0/deed.zh-hans" target="_blank" rel="noopener">CC BY-SA 4.0</a>
        发布，和条目文字的 CC BY-NC-SA 4.0 分开 · <a :href="withBase('/body-map/THIRD-PARTY-LICENSES.txt')">第三方许可</a>
      </p>

      <div id="fallback-box" class="fallback-box" role="alert" hidden>
        <p id="fb-note" class="fb-note">人体图这次没有加载出来。可以再试一次，或者直接从目录里找：</p>
        <div id="fb-error-actions" class="fb-error-actions">
          <button id="retry-data-btn" class="btn-ghost-sm" type="button">再试一次</button>
          <a class="btn-ghost-sm fb-link-btn" :href="withBase('/索引_按问题')">按问题查</a>
          <a class="btn-ghost-sm fb-link-btn" :href="withBase('/索引_按部位')">按部位查</a>
        </div>
      </div>
    </div>
    <!-- 窄屏的署名放在舞台下面，全文换行显示，人体高度不变；宽屏仍用舞台里那行 -->
    <p class="stage-credit-below">
      三维画面只用来看清结构在哪里，不能判断病因或替代面诊。模型改编自 Z-Anatomy / BodyParts3D © DBCLS（筛选、合并、减面），按
      <a href="https://creativecommons.org/licenses/by-sa/4.0/deed.zh-hans" target="_blank" rel="noopener">CC BY-SA 4.0</a>
      发布，和条目文字的 CC BY-NC-SA 4.0 分开 · <a :href="withBase('/body-map/THIRD-PARTY-LICENSES.txt')">第三方许可</a>
    </p>
  </section>
</template>
