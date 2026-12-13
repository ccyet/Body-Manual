<script setup lang="ts">
import { computed } from 'vue'
import { useData, withBase } from 'vitepress'
const { theme } = useData()
const hot = computed(() => ((theme.value as any).hot ?? []).filter((x: any) => x.link))
</script>

<template>
  <div class="home-hot">
    <p class="home-label">常被问到的</p>
    <div class="home-pills">
      <a v-for="h in hot" :key="h.id" class="home-pill" :href="withBase(h.link)">{{ h.title.split('、')[0] }}</a>
    </div>
    <p class="home-note">
      内容整理自已发表的研究，每条标了证据等级和出处，目前是初稿，还在逐条通读。科普信息不能替代医生面诊。
      <a :href="withBase('/阅读说明')">阅读说明</a>
    </p>
  </div>
</template>
