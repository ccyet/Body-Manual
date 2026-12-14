// 生产搜索框（LocalSearchBox.vue）、站点配置分词（config.mts）与构建后门禁（check-search-index.mjs）共用的栏目词表与篇内小节匹配函数。
// 优先级：1) 先在原始查询上识别明确栏目短语，直接切到该篇已有的对应小节锚点；2) 无明确栏目意图时，再按仅在正文命中的独有特征词打分。

export const SECTION_INTENT_DEFS = [
  {
    key: 'research',
    phrases: ['研究怎么说'],
    matchLeaf: (leaf) => leaf === '研究怎么说',
    stripFromTopic: true,
  },
  {
    key: 'practice',
    phrases: ['我们的做法', '跟练', '视频动作'],
    matchLeaf: (leaf) => leaf === '我们的做法',
    stripFromTopic: true,
  },
  {
    key: 'train',
    phrases: ['怎么锻炼', '如何锻炼', '训练方法', '锻炼方法', '怎么练', '如何练', '练法'],
    matchLeaf: (leaf) => leaf === '练法',
    stripFromTopic: true,
    emitTrainToken: true,
  },
  {
    key: 'check',
    phrases: ['自己怎么查', '怎么自查', '如何自查', '怎么查', '如何查', '自查', '自测'],
    matchLeaf: (leaf) => leaf === '自己怎么查',
    stripFromTopic: true,
  },
  {
    key: 'hospital',
    phrases: [
      '该去医院的信号',
      '什么时候该?去医院',
      '什么情况该?去医院',
      '去医院的?信号',
      '就医信号',
      '去医院',
      '就医',
    ],
    matchLeaf: (leaf) => leaf === '该去医院的信号',
    stripFromTopic: true,
  },
  {
    key: 'duration',
    phrases: ['多久能看到变化', '多久见效', '多久能好', '多久恢复'],
    matchLeaf: (leaf) => leaf === '多久能看到变化',
    stripFromTopic: true,
  },
  {
    key: 'claims',
    phrases: ['常见说法[，,\\s]*哪些站得住', '常见说法', '哪些站得住'],
    matchLeaf: (leaf) => leaf.startsWith('常见说法'),
    stripFromTopic: true,
  },
  {
    key: 'misunderstand',
    phrases: ['常被误会的地方', '常被误会'],
    matchLeaf: (leaf) => leaf === '常被误会的地方',
    stripFromTopic: true,
  },
  {
    key: 'mechanism',
    phrases: ['身体里发生了什么'],
    matchLeaf: (leaf) => leaf === '身体里发生了什么',
    stripFromTopic: true,
  },
  {
    key: 'why_pain',
    phrases: ['为什么会[疼痛][：:\\s]*已知的和常见误会', '为什么会[疼痛]', '已知的和常见误会'],
    matchLeaf: (leaf) => leaf.startsWith('为什么会'),
    stripFromTopic: true,
  },
  {
    key: 'is_problem',
    phrases: ['它?算不算问题'],
    matchLeaf: (leaf) => leaf === '它算不算问题',
    stripFromTopic: true,
  },
  {
    key: 'summary',
    phrases: ['先说结论'],
    matchLeaf: (leaf) => leaf === '先说结论',
    stripFromTopic: true,
  },
  {
    key: 'video',
    phrases: ['对应视频'],
    matchLeaf: (leaf) => leaf === '对应视频',
    stripFromTopic: true,
  },
  {
    key: 'where',
    phrases: ['在哪里', '在哪儿', '在什么位置'],
    matchLeaf: (leaf) => leaf === '在哪里',
    stripFromTopic: true,
  },
  {
    key: 'role',
    phrases: ['管什么', '有什么用', '什么作用'],
    matchLeaf: (leaf) => leaf === '管什么',
    stripFromTopic: true,
  },
  {
    key: 'lines12',
    phrases: ['12\\s*条线', '后表线', '前表线', '体侧线', '螺旋线', '前深线', '手臂线', '功能线'],
    matchLeaf: (leaf) => leaf === '12 条线速览',
    stripFromTopic: false,
  },
  {
    key: 'what_is',
    phrases: ['是什么'],
    anchorEndOnly: true,
    matchLeaf: (leaf) => leaf === '是什么',
    stripFromTopic: true,
  },
]

export const EXPLICIT_SECTION_RULES = SECTION_INTENT_DEFS.map((d) => {
  const joined = d.phrases.join('|')
  const re = d.anchorEndOnly ? new RegExp(`(?:${joined})[？?！!。，,\\s]*$`) : new RegExp(joined)
  return [re, d.matchLeaf]
})

const strippablePatterns = SECTION_INTENT_DEFS
  .filter((d) => d.stripFromTopic)
  .flatMap((d) => d.phrases)
  .sort((a, b) => b.length - a.length)

export const TRAILING_SECTION_PHRASE_RE_SOURCE = `(?:的)?(?:${strippablePatterns.join('|')})[？?！!。，,\\s]*$`

export const TRAIN_INTENT_RE_SOURCE = SECTION_INTENT_DEFS
  .filter((d) => d.emitTrainToken)
  .flatMap((d) => d.phrases.filter((p) => p !== '练法'))
  .join('|')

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
