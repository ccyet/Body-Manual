<script setup lang="ts">
// 有侧栏的页面默认不显示全站页脚，许可和免责放在每篇正文末尾
import { withBase } from 'vitepress'
const REPO = 'https://github.com/ccyet/body-asymmetry-guide'
</script>

<template>
  <div class="doc-note">
    <p>内容整理自已发表研究，由 AI 辅助检索、起草和润色，目前是初稿，人工还在逐条通读核对。这是科普信息，不能替代医生面诊。发现错误可以在 <a :href="REPO + '/issues'">GitHub</a> 提出。</p>
    <p>文字采用 <a href="https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans">CC BY-NC-SA 4.0</a> 许可 · 作者：身体不对称君 · <a :href="withBase('/隐私说明')">隐私说明</a></p>
  </div>
</template>
