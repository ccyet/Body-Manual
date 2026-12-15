<script setup lang="ts">
// 条目页的人体定位图：一张「正面 | 背面」小人体，亮出这一条涉及的部位。
// 图由 tools/render-body-locators.mjs 用首页人体地图同一份 pack.json 预先渲染，浅深各一张；
// 点图进首页人体地图并直接定位到这一条（?p= / ?m=）。
// place="aside"：宽屏放在右侧目录栏顶部，随目录停住；place="inline"：窄屏放在信息条下面。
import { computed } from 'vue'
import { useData, withBase } from 'vitepress'
import VIEWS from './locator-views.json'

const props = defineProps<{ place: 'aside' | 'inline' }>()
const { frontmatter, theme } = useData()
const idmap = computed(() => (theme.value as any).idmap ?? {})

const id = computed(() => String(frontmatter.value.id ?? ''))
const isProblem = computed(() => /^[PFR]\d+$/.test(id.value))
const isMuscle = computed(() => /^\d+-\d+$/.test(id.value))
const show = computed(() => isProblem.value || isMuscle.value)

const muscles = computed(() =>
  (Array.isArray(frontmatter.value.related_muscles) ? frontmatter.value.related_muscles : [])
    .map((x: unknown) => idmap.value[String(x)])
    .filter(Boolean) as { title: string; label: string }[],
)
const selfLabel = computed(() => idmap.value[id.value]?.label ?? String(frontmatter.value.title ?? ''))

const VIEW_NAME: Record<string, string> = { front: '正面', back: '背面', side: '侧面', sole: '脚底' }
const views = computed(() => ((VIEWS as Record<string, string[]>)[id.value] ?? ['front', 'back']).map((v) => VIEW_NAME[v]))
const sides = computed(() => `左边${views.value[0]}，右边${views.value[1]}`)
const caption = computed(() =>
  isProblem.value
    ? `亮起的是这条提到的 ${muscles.value.length} 处肌肉，${sides.value}`
    : `亮起的是${selfLabel.value}，${sides.value}`,
)
const alt = computed(() =>
  isProblem.value
    ? `人体${views.value[0]}和${views.value[1]}示意，亮起的部位：${muscles.value.map((m) => m.label).join('；')}`
    : `人体${views.value[0]}和${views.value[1]}示意，亮起的部位：${selfLabel.value}`,
)
// 肌群卡的「它在哪」一句由 config.mts 在构建时从卡片正文取出，放进 frontmatter
const where = computed(() => (isMuscle.value ? String(frontmatter.value.locator_where ?? '') : ''))
const href = computed(() => withBase(isProblem.value ? `/?p=${id.value}` : `/?m=${id.value}`))
const src = (t: 'light' | 'dark') => withBase(`/body-map/locator/${id.value}-${t}.webp`)
</script>

<template>
  <figure v-if="show" class="body-loc vp-raw" :class="`body-loc--${props.place}`">
    <a class="body-loc-link" :href="href" :aria-label="`${alt}。在首页人体地图里转着看`">
      <span class="body-loc-pic">
        <img class="loc-light" :src="src('light')" :alt="alt" width="560" height="700" loading="lazy" decoding="async" />
        <img class="loc-dark" :src="src('dark')" alt="" width="560" height="700" loading="lazy" decoding="async" />
      </span>
      <figcaption class="body-loc-text">
        <span v-if="where" class="body-loc-where">{{ where }}</span>
        <span class="body-loc-cap">{{ caption }}</span>
        <span class="body-loc-go">在人体地图里转着看 <span aria-hidden="true">→</span></span>
      </figcaption>
    </a>
    <!-- 图的许可署名放在卡片链接外面（链接里不能再套链接），仍在同一张卡片里 -->
    <p class="body-loc-credit">
      图：改编自 Z-Anatomy / BodyParts3D，<a href="https://creativecommons.org/licenses/by-sa/4.0/deed.zh-hans" target="_blank" rel="noopener">CC BY-SA 4.0</a>
      · <a :href="withBase('/body-map/THIRD-PARTY-LICENSES.txt')">第三方许可</a>
    </p>
  </figure>
</template>
