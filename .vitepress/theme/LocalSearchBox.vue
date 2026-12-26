<script lang="ts" setup>
/*
 * 基于 VitePress 1.6.4 默认主题组件 VPLocalSearchBox.vue 改写
 * Copyright (c) 2019-present, Yuxi (Evan) You — MIT License
 * 上游 MIT 许可全文随仓库保留在 public/VitePress-MIT-LICENSE.txt，随构建站点分发于站点根路径下的 VitePress-MIT-LICENSE.txt。
 */
import localSearchIndex from '@localSearchIndex'
import {
  computedAsync,
  debouncedWatch,
  onKeyStroke,
  useEventListener,
  useLocalStorage,
  useScrollLock,
  useSessionStorage,
} from '@vueuse/core'
import { useFocusTrap } from '@vueuse/integrations/useFocusTrap'
import Mark from 'mark.js/src/vanilla.js'
import MiniSearch, { type SearchResult } from 'minisearch'
import { dataSymbol, inBrowser, useData, useRouter, withBase } from 'vitepress'
// @ts-ignore VitePress 内置页面模块路径解析与多语言翻译回退工具
import { pathToFile } from 'vitepress/dist/client/app/utils.js'
// @ts-ignore 复用上游原版翻译查找链（locale -> 全局 translations -> defaultTranslations）
import { createSearchTranslate } from 'vitepress/dist/client/theme-default/support/translation.js'
import {
  computed,
  createApp,
  markRaw,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
  watchEffect,
  type Ref,
} from 'vue'
import { resolveResultSection, type SectionTuple } from './search-section.mjs'
import { searchCache } from './interactions'

const emit = defineEmits<{
  (e: 'close'): void
}>()

const closing = ref(false)
const reducedMotion = inBrowser && window.matchMedia('(prefers-reduced-motion: reduce)').matches
// 所有关闭路径都走这里：先放退场（和进场同一条曲线，更短），再卸载；重复触发不叠加
function requestClose() {
  if (closing.value) return
  closing.value = true
  if (reducedMotion) emit('close')
  else window.setTimeout(() => emit('close'), 150)
}
// 查的词没有命中任何条目的名称或别名，只在正文里零星出现时，明说一句，免得把读者引到不相干的条目
const weakOnly = computed(() => {
  if (!filterText.value || !results.value.length) return false
  return !results.value.some((r: any) =>
    Object.values((r.match ?? {}) as Record<string, string[]>).some((fs) => fs.some((f) => f === 'exact' || f === 'title' || f === 'alias')),
  )
})
const hot = computed(() => (((theme.value as any).hot ?? []) as any[]).filter((x) => x.link))
const PLACEHOLDER = '搜：骨盆前倾、富贵包、腰酸……'

const el = shallowRef<HTMLElement>()
const resultsEl = shallowRef<HTMLElement>()

const searchIndexData = shallowRef(localSearchIndex)

if (import.meta.hot) {
  import.meta.hot.accept('/@localSearchIndex', (m) => {
    if (m) {
      searchIndexData.value = m.default
    }
  })
}

interface Result {
  title: string
  titles: string[]
  sections?: SectionTuple[]
  text?: string
}

function escapeRegExp(str: string) {
  return str.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&')
}

class LRUCache<K, V> {
  private max: number
  private cache: Map<K, V>
  constructor(max = 16) {
    this.max = max
    this.cache = new Map<K, V>()
  }
  get(key: K): V | undefined {
    const item = this.cache.get(key)
    if (item !== undefined) {
      this.cache.delete(key)
      this.cache.set(key, item)
    }
    return item
  }
  set(key: K, val: V): void {
    if (this.cache.has(key)) this.cache.delete(key)
    else if (this.cache.size >= this.max) {
      const first = this.cache.keys().next().value
      if (first !== undefined) this.cache.delete(first)
    }
    this.cache.set(key, val)
  }
  clear(): void {
    this.cache.clear()
  }
}

const vitePressData = useData()
const { activate } = useFocusTrap(el, {
  immediate: true,
  allowOutsideClick: true,
  clickOutsideDeactivates: true,
  escapeDeactivates: true,
})
const { localeIndex, theme } = vitePressData

const activeTokenize = computed<(text: string, fieldName?: string) => string[]>(() => {
  const custom =
    theme.value.search?.provider === 'local'
      ? (theme.value.search.options?.miniSearch?.options as any)?.tokenize
      : undefined
  return typeof custom === 'function'
    ? custom
    : (t: string) => t.toLowerCase().split(/\s+/).filter(Boolean)
})

// 第一次打开：等弹窗的进场动画走完再取和解析索引（解析要占主线程近 200 毫秒，放在动画中间会卡一帧）。
// 解析好的索引留在 searchCache 里，之后每次打开都是现成的
const afterOpen = !inBrowser || reducedMotion ? Promise.resolve() : new Promise<void>((r) => window.setTimeout(r, 240))

const searchIndex = computedAsync(async () => {
  if (searchCache.index) return searchCache.index as MiniSearch<Result>
  await afterOpen
  const data = (await searchIndexData.value[localeIndex.value]?.())?.default
  const built = buildIndex(data)
  searchCache.index = built
  return built
})
function buildIndex(data: any) {
  return markRaw(
    MiniSearch.loadJSON<Result>(
      data,
      {
        fields: ['exact', 'title', 'titles', 'alias', 'text'],
        storeFields: ['title', 'titles', 'sections'],
        searchOptions: {
          fuzzy: 0.2,
          prefix: true,
          boost: { exact: 24, title: 8, alias: 6, titles: 2, text: 1 },
          ...(theme.value.search?.provider === 'local' &&
            theme.value.search.options?.miniSearch?.searchOptions),
        },
        ...(theme.value.search?.provider === 'local' &&
          theme.value.search.options?.miniSearch?.options),
      },
    ),
  )
}

const disableQueryPersistence = computed(() => {
  return (
    theme.value.search?.provider === 'local' &&
    theme.value.search.options?.disableQueryPersistence === true
  )
})

const filterText = disableQueryPersistence.value
  ? ref('')
  : useSessionStorage('vitepress:local-search-filter', '')

// 结果一律带摘要：显示方式由系统定，不留给读者去切
const showDetailedList = ref(true)

const disableDetailedView = computed(() => {
  return (
    theme.value.search?.provider === 'local' &&
    (theme.value.search.options?.disableDetailedView === true ||
      theme.value.search.options?.detailedView === false)
  )
})

const buttonText = computed(() => {
  const options = theme.value.search?.options ?? theme.value.algolia
  return (
    options?.locales?.[localeIndex.value]?.translations?.button?.buttonText ||
    options?.translations?.button?.buttonText ||
    '搜索'
  )
})


const results: Ref<(SearchResult & Result)[]> = shallowRef([])
const enableNoResults = ref(false)

watch(filterText, () => {
  enableNoResults.value = false
})

const mark = computedAsync(async () => {
  if (!resultsEl.value) return
  return markRaw(new Mark(resultsEl.value))
}, null)

const cache = new LRUCache<string, Map<string, string>>(16)

debouncedWatch(
  () => [searchIndex.value, filterText.value, showDetailedList.value] as const,
  async ([index, filterTextValue, showDetailedListValue], old, onCleanup) => {
    if (old?.[0] !== index) {
      cache.clear()
    }

    let canceled = false
    onCleanup(() => {
      canceled = true
    })

    if (!index) return

    // 锚点确定规则：统一由 resolveResultSection 根据索引数据一次性决定链接锚点与标题层级。
    // 展开或收起「显示详情」只负责读取与隐藏该锚点对应的摘要 DOM，绝不再二次重选或改动锚点，保证两种视图及收起详情后的跳转落点始终一致。
    const tokFn = activeTokenize.value
    const rawHits = index
      .search(filterTextValue)
      .slice(0, 16) as (SearchResult & Result)[]
    results.value = rawHits.map((r) => resolveResultSection(r, filterTextValue, tokFn))
    enableNoResults.value = true

    const mods = showDetailedListValue
      ? await Promise.all(results.value.map((r) => fetchExcerpt(r.id)))
      : []
    if (canceled) return

    for (const { id, mod } of mods) {
      const hashPos = id.indexOf('#')
      const mapId = hashPos >= 0 ? id.slice(0, hashPos) : id
      if (cache.get(mapId)) continue
      const htmlByAnchor = new Map<string, string>()
      cache.set(mapId, htmlByAnchor)

      const comp = mod.default ?? mod
      if (comp?.render || comp?.setup) {
        const app = createApp(comp)
        app.config.warnHandler = () => {}
        app.provide(dataSymbol, vitePressData)
        Object.defineProperties(app.config.globalProperties, {
          $frontmatter: {
            get() {
              return vitePressData.frontmatter.value
            },
          },
          $params: {
            get() {
              return vitePressData.page.value.params
            },
          },
        })
        const div = document.createElement('div')
        app.mount(div)
        // 先剔除「出处」折叠块，并将包在 section.sec-summary / section.sec-alert 内的标题展开到同一文档层级，防止同级遍历跨过后续「该去医院的信号」与引用列表
        div.querySelectorAll('details.refs').forEach((d) => d.remove())
        div.querySelectorAll('section.sec-summary, section.sec-alert').forEach((sec) => {
          sec.replaceWith(...Array.from(sec.childNodes))
        })
        const headings = div.querySelectorAll('h1, h2, h3, h4, h5, h6')
        headings.forEach((hEl) => {
          const href = hEl.querySelector('a')?.getAttribute('href')
          const anchor = href?.startsWith('#') ? decodeURIComponent(href.slice(1)) : ''
          if (!anchor) return
          const level = Number.parseInt(hEl.tagName.slice(1), 10)
          let html = ''
          let cur: Element | null = hEl
          while ((cur = cur.nextElementSibling)) {
            if (/^h[1-6]$/i.test(cur.tagName)) {
              const nextLevel = Number.parseInt(cur.tagName.slice(1), 10)
              if (level === 1) {
                // 篇首 H1 摘要展示紧随其后的「先说结论」，遇到后续首个正式二级栏目即停止
                const nextHref = cur.querySelector('a')?.getAttribute('href')
                const nextAnc = nextHref?.startsWith('#') ? decodeURIComponent(nextHref.slice(1)) : ''
                if (nextLevel <= 2 && nextAnc !== '先说结论') break
              } else if (nextLevel <= level) {
                // 二三级小节严格截断到下一个同级或更高级标题（因此 H2「练法」自然保留其下两个 H3 子栏目，而 H2「多久能看到变化」在「该去医院的信号」前停止）
                break
              }
            }
            html += cur.outerHTML
          }
          htmlByAnchor.set(anchor, html)
        })
        app.unmount()
      }
      if (canceled) return
    }

    const terms = new Set<string>()
    results.value = results.value.map((r) => {
      for (const term in r.match) {
        const cleanTerm = term.startsWith('^') && term.endsWith('$') ? term.slice(1, -1) : term
        if (cleanTerm) terms.add(cleanTerm)
      }
      if (!showDetailedListValue) {
        return { ...r, text: '' }
      }
      const hashPos = r.id.indexOf('#')
      const baseId = hashPos >= 0 ? r.id.slice(0, hashPos) : r.id
      const anchor = hashPos >= 0 ? decodeURIComponent(r.id.slice(hashPos + 1)) : ''
      const text = cache.get(baseId)?.get(anchor) ?? ''
      return { ...r, text }
    })

    await nextTick()
    if (canceled) return

    await new Promise((r) => {
      mark.value?.unmark({
        done: () => {
          if (terms.size > 0) {
            mark.value?.markRegExp(formMarkRegex(terms), { done: r })
          } else {
            r(undefined)
          }
        },
      })
    })

    const excerpts = el.value?.querySelectorAll('.result .excerpt') ?? []
    for (const excerpt of excerpts) {
      excerpt
        .querySelector('mark[data-markjs="true"]')
        ?.scrollIntoView({ block: 'center' })
    }
    resultsEl.value?.firstElementChild?.scrollIntoView({ block: 'start' })
  },
  { debounce: 200, immediate: true },
)

async function fetchExcerpt(id: string) {
  const hashPos = id.indexOf('#')
  const base = hashPos >= 0 ? id.slice(0, hashPos) : id
  const file = pathToFile(base)
  try {
    if (!file) throw new Error(`Cannot find file for id: ${id}`)
    return { id, mod: await import(/*@vite-ignore*/ file) }
  } catch (e) {
    console.error(e)
    return { id, mod: {} }
  }
}

const searchInput = ref<HTMLInputElement>()
const disableReset = computed(() => {
  return (filterText.value?.length ?? 0) <= 0
})
function focusSearchInput(select = true) {
  searchInput.value?.focus()
  select && searchInput.value?.select()
}

onMounted(() => {
  focusSearchInput()
})

function onSearchBarClick(event: PointerEvent) {
  if (event.pointerType === 'mouse') {
    focusSearchInput()
  }
}

const selectedIndex = ref(-1)
const disableMouseOver = ref(true)

watch(results, (r) => {
  selectedIndex.value = r.length ? 0 : -1
  scrollToSelectedResult()
})

function scrollToSelectedResult() {
  nextTick(() => {
    const selectedEl = document.querySelector('.result.selected')
    selectedEl?.scrollIntoView({ block: 'nearest' })
  })
}

onKeyStroke('ArrowUp', (event) => {
  event.preventDefault()
  selectedIndex.value--
  if (selectedIndex.value < 0) {
    selectedIndex.value = results.value.length - 1
  }
  disableMouseOver.value = true
  scrollToSelectedResult()
})

onKeyStroke('ArrowDown', (event) => {
  event.preventDefault()
  selectedIndex.value++
  if (selectedIndex.value >= results.value.length) {
    selectedIndex.value = 0
  }
  disableMouseOver.value = true
  scrollToSelectedResult()
})

const router = useRouter()

onKeyStroke('Enter', (e) => {
  if (e.isComposing) return
  // 已经在关了，就不再接收跳转
  if (closing.value) { e.preventDefault(); return }
  if (e.target instanceof HTMLButtonElement && e.target.type !== 'submit')
    return
  const selectedPackage = results.value[selectedIndex.value]
  if (e.target instanceof HTMLInputElement && !selectedPackage) {
    e.preventDefault()
    return
  }
  if (selectedPackage) {
    router.go(selectedPackage.id)
    requestClose()
  }
})

onKeyStroke('Escape', () => {
  requestClose()
})

const defaultTranslations = {
  modal: {
    displayDetails: 'Display detailed list',
    resetButtonTitle: 'Reset search',
    backButtonTitle: 'Close search',
    noResultsText: 'No results for',
    footer: {
      selectText: 'to select',
      selectKeyAriaLabel: 'enter',
      navigateText: 'to navigate',
      navigateUpKeyAriaLabel: 'up arrow',
      navigateDownKeyAriaLabel: 'down arrow',
      closeText: 'to close',
      closeKeyAriaLabel: 'escape',
    },
  },
}

const translate = createSearchTranslate(defaultTranslations)

onMounted(() => {
  window.history.pushState(null, '', null)
})

useEventListener('popstate', (event) => {
  event.preventDefault()
  emit('close')
})

const isLocked = useScrollLock(inBrowser ? document.body : null)

onMounted(() => {
  nextTick(() => {
    isLocked.value = true
    nextTick().then(() => activate())
  })
})

onBeforeUnmount(() => {
  isLocked.value = false
})

function resetSearch() {
  filterText.value = ''
  nextTick().then(() => focusSearchInput(false))
}

function formMarkRegex(terms: Set<string>) {
  return new RegExp(
    [...terms]
      .sort((a, b) => b.length - a.length)
      .map((term) => `(${escapeRegExp(term)})`)
      .join('|'),
    'gi',
  )
}

function onMouseMove(e: MouseEvent) {
  if (!disableMouseOver.value) return
  const targetEl = (e.target as HTMLElement)?.closest<HTMLAnchorElement>('.result')
  const index = Number.parseInt(targetEl?.dataset.index ?? '')
  if (index >= 0 && index !== selectedIndex.value) {
    selectedIndex.value = index
  }
  disableMouseOver.value = false
}
</script>

<template>
  <Teleport to="body">
    <div
      ref="el"
      role="button"
      :aria-owns="results?.length ? 'localsearch-list' : undefined"
      aria-expanded="true"
      aria-haspopup="listbox"
      aria-labelledby="localsearch-label"
      class="VPLocalSearchBox"
      :class="{ closing }"
    >
      <div class="backdrop" @click="requestClose()" />

      <div class="shell">
        <form
          class="search-bar"
          @pointerup="onSearchBarClick($event)"
          @submit.prevent=""
        >
          <label
            :title="buttonText"
            id="localsearch-label"
            for="localsearch-input"
          >
            <span aria-hidden="true" class="vpi-search search-icon local-search-icon" />
          </label>
          <div class="search-actions before">
            <button
              class="back-button"
              :title="translate('modal.backButtonTitle')"
              type="button"
              @click="requestClose()"
            >
              <span class="vpi-arrow-left local-search-icon" />
            </button>
          </div>
          <input
            ref="searchInput"
            v-model="filterText"
            :aria-activedescendant="selectedIndex > -1 ? ('localsearch-item-' + selectedIndex) : undefined"
            aria-autocomplete="both"
            :aria-controls="results?.length ? 'localsearch-list' : undefined"
            aria-labelledby="localsearch-label"
            autocapitalize="off"
            autocomplete="off"
            autocorrect="off"
            class="search-input"
            id="localsearch-input"
            enterkeyhint="go"
            maxlength="64"
            :placeholder="PLACEHOLDER"
            spellcheck="false"
            type="search"
          />
          <div class="search-actions">
            <button
              v-if="false"
              class="toggle-layout-button"
              type="button"
              :class="{ 'detailed-list': showDetailedList }"
              :title="translate('modal.displayDetails')"
              @click="
                selectedIndex > -1 && (showDetailedList = !showDetailedList)
              "
            >
              <span class="vpi-layout-list local-search-icon" />
            </button>

            <button
              class="clear-button"
              type="reset"
              :disabled="disableReset"
              :title="translate('modal.resetButtonTitle')"
              @click="resetSearch"
            >
              <span class="vpi-delete local-search-icon" />
            </button>
          </div>
        </form>

        <p v-if="weakOnly" class="weak-note" role="status">
          库里还没有专门写「{{ filterText }}」的条目，下面是正文里提到相关词的段落。
        </p>

        <ul
          ref="resultsEl"
          :id="results?.length ? 'localsearch-list' : undefined"
          :role="results?.length ? 'listbox' : undefined"
          :aria-labelledby="results?.length ? 'localsearch-label' : undefined"
          class="results"
          @mousemove="onMouseMove"
        >
          <li
            v-for="(p, index) in results"
            :key="p.id"
            :id="'localsearch-item-' + index"
            :aria-selected="selectedIndex === index ? 'true' : 'false'"
            role="option"
          >
            <a
              :href="p.id"
              class="result"
              :class="{
                selected: selectedIndex === index,
              }"
              :aria-label="[...(Array.isArray(p.titles) ? p.titles : []), p.title].join(' > ')"
              @mouseenter="!disableMouseOver && (selectedIndex = index)"
              @focusin="selectedIndex = index"
              @click="requestClose()"
              :data-index="index"
            >
              <div>
                <div class="titles">
                  <span class="title-icon">#</span>
                  <span
                    v-for="(t, tIdx) in (Array.isArray(p.titles) ? p.titles : [])"
                    :key="tIdx"
                    class="title"
                  >
                    <span class="text" v-html="t" />
                    <span class="vpi-chevron-right local-search-icon" />
                  </span>
                  <span class="title main">
                    <span class="text" v-html="p.title" />
                  </span>
                </div>

                <div v-if="showDetailedList" class="excerpt-wrapper">
                  <div v-if="p.text" class="excerpt" inert>
                    <div class="vp-doc" v-html="p.text" />
                  </div>
                  <div class="excerpt-gradient-bottom" />
                  <div class="excerpt-gradient-top" />
                </div>
              </div>
            </a>
          </li>
          <li v-if="filterText && !searchIndex" class="no-results loading" role="status">
            正在准备搜索……
          </li>
          <li
            v-if="filterText && !results.length && enableNoResults"
            class="no-results"
          >
            没有找到「<strong>{{ filterText }}</strong>」。换个平常的说法试试，或者从
            <a :href="withBase('/索引_按问题')" @click="requestClose()">问题列表</a>、<a :href="withBase('/索引_按部位')" @click="requestClose()">部位列表</a>里找。
          </li>
        </ul>

        <!-- 还没输入时不留一片空白：给出常被问到的几条，点一下直接到 -->
        <div v-if="!filterText && hot.length" class="suggest">
          <p class="suggest-label">常被问到的</p>
          <div class="suggest-pills">
            <a v-for="h in hot" :key="h.id" class="suggest-pill" :href="withBase(h.link)" @click="requestClose()">{{ h.title.split('、')[0] }}</a>
          </div>
          <p class="suggest-more">
            也可以直接翻：<a :href="withBase('/索引_按问题')" @click="requestClose()">按问题查</a>、<a :href="withBase('/索引_按部位')" @click="requestClose()">按部位查</a>
          </p>
        </div>

        <div class="search-keyboard-shortcuts">
          <span>
            <kbd :aria-label="translate('modal.footer.navigateUpKeyAriaLabel')">
              <span class="vpi-arrow-up navigate-icon" />
            </kbd>
            <kbd :aria-label="translate('modal.footer.navigateDownKeyAriaLabel')">
              <span class="vpi-arrow-down navigate-icon" />
            </kbd>
            {{ translate('modal.footer.navigateText') }}
          </span>
          <span>
            <kbd :aria-label="translate('modal.footer.selectKeyAriaLabel')">
              <span class="vpi-corner-down-left navigate-icon" />
            </kbd>
            {{ translate('modal.footer.selectText') }}
          </span>
          <span>
            <kbd :aria-label="translate('modal.footer.closeKeyAriaLabel')">esc</kbd>
            {{ translate('modal.footer.closeText') }}
          </span>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.VPLocalSearchBox {
  position: fixed;
  z-index: 100;
  inset: 0;
  display: flex;
}

.backdrop {
  position: absolute;
  inset: 0;
  background: var(--vp-backdrop-bg-color);
  animation: sb-fade var(--dur-panel) var(--ease-out) both;
}
.shell { animation: sb-in var(--dur-panel) var(--ease-out) both; }
.closing .backdrop { animation: sb-fade var(--dur-state) var(--ease-standard) reverse both; }
/* 退场时弹窗本身不再接收点击；遮罩继续挡着，直到卸载，免得第二下点穿到底下的页面 */
.closing .shell { pointer-events: none; }
.closing .shell { animation: sb-out var(--dur-state) var(--ease-standard) both; }
@keyframes sb-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes sb-in { from { opacity: 0; transform: translateY(-8px) scale(0.985); } to { opacity: 1; transform: none; } }
@keyframes sb-out { from { opacity: 1; transform: none; } to { opacity: 0; transform: translateY(-6px) scale(0.99); } }
@media (max-width: 767px) {
  /* 手机上是整屏：只淡入并轻轻上移，不缩放，免得边缘露底 */
  @keyframes sb-in { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: none; } }
  @keyframes sb-out { from { opacity: 1; transform: none; } to { opacity: 0; transform: translateY(10px); } }
}
@media (prefers-reduced-motion: reduce) {
  .backdrop, .shell { animation: none !important; }
}
.search-input::-webkit-search-cancel-button { display: none; }
.clear-button { transition: opacity var(--dur-state) var(--ease-out), transform var(--dur-state) var(--ease-out); }
.search-actions .clear-button[disabled] { opacity: 0; transform: scale(0.8); pointer-events: none; }
.search-bar { transition: border-color var(--dur-state) var(--ease-out); }
.suggest { padding: 4px 6px 8px; }
.suggest-label { font-size: var(--fs-xs, 12px); font-weight: 500; letter-spacing: 0.06em; color: var(--vp-c-text-3); margin-bottom: 10px; }
.suggest-pills { display: flex; flex-wrap: wrap; gap: 8px; }
.suggest-pill {
  padding: 6px 14px; border-radius: 999px; border: 1px solid var(--vp-c-border);
  font-size: var(--fs-md, 14px); line-height: 1.45; color: var(--vp-c-text-1); background: var(--vp-c-bg);
  transition: border-color var(--dur-state) var(--ease-out), background-color var(--dur-state) var(--ease-out), transform var(--dur-state) var(--ease-out);
}
.suggest-pill:hover { border-color: var(--coral); background: var(--vp-c-bg-elv); }
.suggest-pill:active { transform: scale(0.97); }
.no-results.loading { animation: sb-breathe 900ms ease-in-out infinite alternate; }
@keyframes sb-breathe { from { opacity: 0.45; } to { opacity: 0.9; } }
.weak-note { font-size: var(--fs-sm, 13px); line-height: 1.6; color: var(--vp-c-text-2); padding: 0 4px; margin: -6px 0; }
.suggest-more { margin-top: 18px; font-size: var(--fs-sm, 13px); color: var(--vp-c-text-2); }
.suggest-more a { color: var(--coral-ink); text-decoration: underline; text-decoration-color: rgba(255, 107, 74, 0.42); text-underline-offset: 3px; }
/* 摘要里的小标题不带正文那套大间距和分割线，免得把摘要框吃掉一半 */
.excerpt :deep(h2), .excerpt :deep(h3) { margin: 0 0 4px !important; padding: 0 !important; border: none !important; }
.excerpt :deep(section) { margin: 0 !important; padding: 0 !important; border: none !important; background: none !important; }
.excerpt :deep(p), .excerpt :deep(ul), .excerpt :deep(ol), .excerpt :deep(blockquote) { max-width: none !important; margin: 0 0 4px !important; }
@media (min-width: 768px) and (min-height: 640px) {
  /* 打字时结果条数在变，外框不跟着上下抽动；短横屏视口不强撑最小高度 */
  .results:has(.result) { min-height: min(44vh, 380px); }
}
.no-results a { color: var(--coral-ink); text-decoration: underline; text-underline-offset: 3px; }

.shell {
  position: relative;
  padding: 14px;
  margin: 64px auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
  background: var(--vp-local-search-bg);
  width: min(100vw - 60px, 760px);
  height: min-content;
  max-height: min(100vh - 128px, 860px);
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
}

@media (max-width: 767px) {
  .shell {
    margin: 0;
    width: 100vw;
    height: 100vh;
    max-height: none;
    border-radius: 0;
    border: none;
  }
}

.search-bar {
  border: 1px solid var(--vp-c-border);
  border-radius: 10px;
  background: var(--vp-c-bg-elv);
  display: flex;
  align-items: center;
  padding: 2px 12px;
  cursor: text;
}

@media (max-width: 767px) {
  .search-bar {
    padding: 0 8px;
  }
}

.search-bar:focus-within {
  border-color: var(--vp-c-brand-1);
}

.local-search-icon {
  display: block;
  font-size: 18px;
}

.navigate-icon {
  display: block;
  font-size: 14px;
}

.search-icon {
  margin: 8px;
}

@media (max-width: 767px) {
  .search-icon {
    display: none;
  }
}

.search-input {
  padding: 6px 10px;
  font-size: var(--fs-base, 15px);
  line-height: 1.5;
  width: 100%;
}

@media (max-width: 767px) {
  .search-input {
    padding: 6px 4px;
  }
}

.search-actions {
  display: flex;
  gap: 4px;
}

@media (any-pointer: coarse) {
  .search-actions {
    gap: 8px;
  }
}

@media (min-width: 769px) {
  .search-actions.before {
    display: none;
  }
}

.search-actions button {
  padding: 8px;
}

.search-actions button:not([disabled]):hover,
.toggle-layout-button.detailed-list {
  color: var(--vp-c-brand-1);
}

.search-actions button.clear-button:disabled {
  opacity: 0;
}

.search-keyboard-shortcuts {
  font-size: var(--fs-xs, 12px);
  color: var(--vp-c-text-3);
  opacity: 1;
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  line-height: 16px;
  padding: 2px 4px 0;
}

.search-keyboard-shortcuts span {
  display: flex;
  align-items: center;
  gap: 5px;
}

@media (max-width: 767px) {
  .search-keyboard-shortcuts {
    display: none;
  }
}

.search-keyboard-shortcuts kbd {
  font-family: var(--vp-font-family-mono);
  font-size: var(--fs-2xs, 11px);
  background: var(--vp-c-bg-alt);
  border-radius: 5px;
  padding: 2px 6px;
  min-width: 22px;
  display: inline-block;
  text-align: center;
  vertical-align: middle;
  border: 1px solid var(--vp-c-divider);
  box-shadow: none;
}

.results {
  display: flex;
  flex-direction: column;
  gap: 6px;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.result {
  display: flex;
  align-items: center;
  gap: 8px;
  border-radius: 10px;
  transition: border-color var(--dur-state) var(--ease-out), background-color var(--dur-state) var(--ease-out);
  line-height: 1.45;
  border: solid 1px var(--vp-local-search-result-border);
  background: var(--vp-local-search-result-bg);
  outline: none;
}
.result:focus-visible {
  outline: 2px solid var(--coral-ink);
  outline-offset: -2px;
}
.suggest-pill:focus-visible,
.search-actions button:focus-visible {
  outline: 2px solid var(--coral-ink);
  outline-offset: 2px;
}

.result > div {
  margin: 10px 12px;
  width: 100%;
  overflow: hidden;
}

@media (max-width: 767px) {
  .result > div {
    margin: 8px;
  }
}

.titles {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  row-gap: 2px;
  position: relative;
  z-index: 1001;
  padding: 1px 0;
  font-size: var(--fs-md, 14px);
  line-height: 1.45;
}

.title {
  display: flex;
  align-items: center;
  gap: 4px;
}

.title.main {
  font-weight: 600;
}

/* 「#」对读者没有意义，不出现 */
.title-icon {
  display: none;
}
.excerpt { transition: opacity var(--dur-state) var(--ease-out); }
@media (max-width: 767px) {
  /* 手机上一屏要能看到四五条：摘要只留三行左右 */
  .result .excerpt { max-height: 4.5em; }
}

.title svg {
  opacity: 0.45;
}

.result.selected {
  --vp-local-search-result-bg: var(--vp-local-search-result-selected-bg);
  background: var(--vp-local-search-result-selected-bg);
  border-color: var(--vp-local-search-result-selected-border);
}

.excerpt-wrapper {
  position: relative;
}

.excerpt {
  opacity: 1;
  color: var(--vp-c-text-2);
  pointer-events: none;
  max-height: 132px;
  overflow: hidden;
  position: relative;
  margin-top: 5px;
}

.result.selected .excerpt {
  color: var(--vp-c-text-1);
}

.excerpt :deep(*) {
  font-size: var(--fs-sm, 13px) !important;
  line-height: 1.55 !important;
}
.excerpt :deep(p),
.excerpt :deep(li),
.excerpt :deep(blockquote) {
  color: inherit;
}
.excerpt :deep(a) {
  color: var(--coral-ink);
}

.titles :deep(mark),
.excerpt :deep(mark) {
  background-color: var(--vp-local-search-highlight-bg);
  color: var(--vp-local-search-highlight-text);
  border-radius: 2px;
  padding: 0 2px;
}

.excerpt :deep(.vp-code-group) .tabs {
  display: none;
}

.excerpt :deep(.vp-code-group) div[class*='language-'] {
  border-radius: 8px !important;
}

.excerpt-gradient-bottom {
  position: absolute;
  bottom: -1px;
  left: 0;
  width: 100%;
  height: 8px;
  background: linear-gradient(transparent, var(--vp-local-search-result-bg));
  z-index: 1000;
}

.excerpt-gradient-top {
  position: absolute;
  top: -1px;
  left: 0;
  width: 100%;
  height: 8px;
  background: linear-gradient(var(--vp-local-search-result-bg), transparent);
  z-index: 1000;
}

.result.selected .titles,
.result.selected .title-icon {
  color: var(--vp-c-brand-1) !important;
}

.no-results {
  font-size: 0.9rem;
  text-align: center;
  padding: 12px;
}

svg {
  flex: none;
}
</style>
