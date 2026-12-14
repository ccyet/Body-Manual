// 生产搜索框（LocalSearchBox.vue）与构建后门禁（check-search-index.mjs）共用的篇内小节匹配函数。
// 优先级：1) 先在原始查询上识别明确栏目短语，直接切到该篇已有的对应小节锚点；2) 无明确栏目意图时，再按仅在正文命中的独有特征词打分。

const EXPLICIT_SECTION_RULES = [
  [/研究怎么说/, (leaf) => leaf === '研究怎么说'],
  [/我们的做法|跟练|视频动作/, (leaf) => leaf === '我们的做法'],
  [/怎么练|如何练|练法|怎么锻炼|训练方法|锻炼方法/, (leaf) => leaf === '练法'],
  [/自己怎么查|怎么自查|如何自查|怎么查|如何查|自查|自测/, (leaf) => leaf === '自己怎么查'],
  [/该去医院的信号|什么时候该?去医院|什么情况该?去医院|去医院的?信号|就医信号|去医院|就医/, (leaf) => leaf === '该去医院的信号'],
  [/多久能看到变化|多久见效|多久能好|多久恢复/, (leaf) => leaf === '多久能看到变化'],
  [/常见说法|哪些站得住/, (leaf) => leaf.startsWith('常见说法')],
  [/常被误会的地方|常被误会/, (leaf) => leaf === '常被误会的地方'],
  [/身体里发生了什么/, (leaf) => leaf === '身体里发生了什么'],
  [/为什么会[疼痛]|已知的和常见误会/, (leaf) => leaf.startsWith('为什么会')],
  [/算不算问题/, (leaf) => leaf === '它算不算问题'],
  [/先说结论/, (leaf) => leaf === '先说结论'],
  [/对应视频/, (leaf) => leaf === '对应视频'],
  [/在哪里|在哪儿|在什么位置/, (leaf) => leaf === '在哪里'],
  [/管什么|有什么用|什么作用/, (leaf) => leaf === '管什么'],
  [/12\s*条线|后表线|前表线|体侧线|螺旋线|前深线|手臂线|功能线/, (leaf) => leaf === '12 条线速览'],
  [/是什么[？?！!。，,\s]*$/, (leaf) => leaf === '是什么'],
]

function stripExactMarker(tok) {
  return typeof tok === 'string' && tok.startsWith('^') && tok.endsWith('$') ? tok.slice(1, -1) : String(tok ?? '')
}

function applySectionSwitch(raw, sec) {
  const hashIdx = raw.id.indexOf('#')
  const basePath = hashIdx >= 0 ? raw.id.slice(0, hashIdx) : raw.id
  const [secAnchor, secTitles] = sec
  return {
    ...raw,
    id: `${basePath}#${secAnchor}`,
    titles: [...(Array.isArray(raw.titles) ? raw.titles : []), raw.title, ...secTitles.slice(0, -1)],
    title: secTitles[secTitles.length - 1] ?? raw.title,
  }
}

export function resolveResultSection(raw, query, tokenize) {
  const sections = raw?.sections
  if (!Array.isArray(sections) || sections.length === 0 || !query || !query.trim()) return raw

  const qTrim = query.trim()
  const qNorm = qTrim.toLowerCase().replace(/疼/g, '痛')
  const entryTitleLower = String(raw.title ?? '').toLowerCase().replace(/疼/g, '痛')

  // 第一阶段：在分词过滤前，直接对原始查询识别明确的栏目短语或完整小节标题
  for (const [re, matcher] of EXPLICIT_SECTION_RULES) {
    if (re.test(qTrim)) {
      const hit = sections.find((sec) => Array.isArray(sec?.[1]) && sec[1].length > 0 && matcher(sec[1][sec[1].length - 1]))
      if (hit && hit[0]) return applySectionSwitch(raw, hit)
    }
  }
  for (const sec of sections) {
    const [anchor, secTitles] = sec
    if (!anchor || !Array.isArray(secTitles) || secTitles.length === 0) continue
    const leaf = secTitles[secTitles.length - 1] ?? ''
    if (leaf === '先说结论' || leaf === '在哪里') continue
    const leafNorm = leaf.toLowerCase().replace(/疼/g, '痛')
    if (leafNorm.length >= 2 && qNorm.includes(leafNorm) && !entryTitleLower.includes(leafNorm)) {
      return applySectionSwitch(raw, sec)
    }
  }

  // 第二阶段：无明确栏目短语时，仅当存在未命中标题/别名而只在正文命中的独有特征词时，按小节特征词打分
  const qRawTokens = typeof tokenize === 'function' ? tokenize(qTrim) : []
  const qTokens = [...new Set(qRawTokens.map(stripExactMarker).filter((t) => t.length >= 2 || /^[a-z0-9]+$/i.test(t)))]
  if (qTokens.length === 0) return raw

  const entryTitleTokens = new Set((typeof tokenize === 'function' ? tokenize(raw.title, 'title') : []).map(stripExactMarker))
  const matchObj = raw.match ?? {}
  const textOnlyTokens = new Set()
  for (const [term, fields] of Object.entries(matchObj)) {
    if (Array.isArray(fields) && fields.includes('text') && !fields.some((f) => f === 'exact' || f === 'title' || f === 'alias')) {
      textOnlyTokens.add(stripExactMarker(term))
    }
  }
  for (const qt of qTokens) {
    if (!entryTitleTokens.has(qt) && !Object.keys(matchObj).some((m) => {
      const fs = matchObj[m] ?? []
      return (stripExactMarker(m) === qt || m.startsWith(qt)) && fs.some((f) => f === 'exact' || f === 'title' || f === 'alias')
    })) {
      textOnlyTokens.add(qt)
    }
  }
  if (textOnlyTokens.size === 0) return raw

  let best = null
  let bestScore = 0
  for (const sec of sections) {
    const [anchor, secTitles, kwText] = sec
    if (!anchor || !Array.isArray(secTitles) || secTitles.length === 0 || !kwText) continue
    const leaf = secTitles[secTitles.length - 1] ?? ''
    if (leaf === '先说结论' || leaf === '在哪里') continue
    const kwToks = new Set(tokenize(kwText).map(stripExactMarker))
    let score = 0
    for (const qt of textOnlyTokens) {
      if (kwToks.has(qt) || [...kwToks].some((k) => k.length >= 3 && qt.length >= 3 && k.startsWith(qt))) {
        score += 5
      }
    }
    if (score > bestScore) {
      bestScore = score
      best = sec
    }
  }

  if (!best || bestScore < 5) return raw
  return applySectionSwitch(raw, best)
}
