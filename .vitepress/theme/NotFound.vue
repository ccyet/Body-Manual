<script setup lang="ts">
// 没有这一页：给三个能直接点的去处
import { withBase } from 'vitepress'
function openSearch() {
  document.querySelector<HTMLButtonElement>('.VPNavBarSearch button, #local-search button')?.click()
}
</script>

<template>
  <div class="nf NotFound">
    <h1>没有这一页</h1>
    <p>链接可能改过名字。可以搜一下，或者从问题列表里找。</p>
    <div class="nf-actions">
      <button type="button" class="home-pill" @click="openSearch">打开搜索</button>
      <a class="home-pill" :href="withBase('/索引_按问题')">按问题查</a>
      <a class="home-pill" :href="withBase('/')">回首页</a>
    </div>
  </div>
</template>
