<script setup lang="ts">
import { computed } from 'vue'
import { useData, withBase } from 'vitepress'

const { frontmatter, theme } = useData()
const idmap = computed(() => (theme.value as any).idmap ?? {})

const LEVEL: Record<string, string> = {
  A: '系统综述、荟萃分析或临床指南',
  B: '随机对照试验',
  C: '观察性研究、肌电或生物力学研究',
  D: '教科书、专家意见、范围综述或叙述性综述',
}
const fm = computed(() => frontmatter.value)
const id = computed(() => String(fm.value.id ?? ''))
const isProblem = computed(() => /^[PFR]\d+$/.test(id.value))
const level = computed(() => String(fm.value.evidence_level ?? ''))
const links = (ids: unknown) =>
  (Array.isArray(ids) ? ids : []).map((x) => ({ id: String(x), ...(idmap.value[String(x)] ?? {}) })).filter((x) => x.link)
const muscles = computed(() => links(fm.value.related_muscles))
const problems = computed(() => links(fm.value.related_problems))
const shortTitle = (t: string) => t.split(/[、，]/)[0]
</script>

<template>
  <div class="meta-bar">
    <div v-if="fm.formal_name && fm.formal_name !== fm.title" class="meta-row">
      <span class="meta-key">{{ isProblem ? '规范说法' : '学名' }}</span>
      <span class="meta-val">{{ fm.formal_name }}</span>
    </div>
    <div v-if="level" class="meta-row">
      <span class="meta-key">证据等级</span>
      <a class="meta-val level" :href="withBase('/阅读说明#证据等级')">
        <b>{{ level }}</b><span v-if="LEVEL[level]" class="meta-note">　主要结论所依据的最高等级：{{ LEVEL[level] }}</span><span class="meta-more">分级标准 ›</span>
      </a>
    </div>
    <div v-if="muscles.length" class="meta-row">
      <span class="meta-key">涉及肌群</span>
      <span class="meta-val chips">
        <a v-for="m in muscles" :key="m.id" class="chip" :href="withBase(m.link)">{{ m.label || m.title }}</a>
      </span>
    </div>
    <div v-if="problems.length" class="meta-row">
      <span class="meta-key">相关问题</span>
      <span class="meta-val chips">
        <a v-for="p in problems" :key="p.id" class="chip" :href="withBase(p.link)">{{ shortTitle(p.title) }}</a>
      </span>
    </div>
    <div v-if="isProblem && fm.has_video" class="meta-row">
      <span class="meta-key">视频动作</span>
      <a class="meta-val jump" href="#我们的做法">有，跳到「我们的做法」 →</a>
    </div>
  </div>
</template>
