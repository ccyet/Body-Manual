// 篇内小节直达匹配：主索引保持「每篇一行（81 条）」，对前 16 条结果按查询词匹配该篇二三级标题与小节特征词，命中小节时切换锚点与标题层级
export type SectionTuple = [anchor: string, titles: string[], keywords: string]

export interface SearchEntryResult {
  id: string
  title: string
  titles: string[]
  sections?: SectionTuple[]
  match?: Record<string, string[]>
  [key: string]: any
}

const HEADING_INTENTS: Array<[pattern: RegExp, extraTerms: string]> = [
  [/自己怎么查/, '自查 自测 怎么查 如何查 测试 检查 试验'],
  [/该去医院的信号/, '去医院 就医 挂号 急诊 看医生 红旗 危险信号 医院'],
  [/我们的做法/, '我们的做法 视频动作 跟练 做法'],
  [/^练法$/, '怎么练 动作 训练 锻炼 练习 练法'],
  [/多久能看到变化/, '多久 见效 几周 几个月 恢复期 恢复时间 好转'],
  [/常见说法/, '说法 误区 谣言 真的吗 站得住'],
  [/常被误会的地方/, '误会 误区 说法'],
  [/为什么会/, '原因 病因 为什么 怎么引起'],
  [/对应视频/, '视频 成片'],
  [/12 条线速览/, '后表线 前表线 体侧线 螺旋线 前深线 手臂线 功能线 12条线'],
]

function stripExactMarker(tok: string): string {
  return tok.startsWith('^') && tok.endsWith('$') ? tok.slice(1, -1) : tok
}

export function resolveResultSection<T extends SearchEntryResult>(
  raw: T,
  query: string,
  tokenize: (text: string, fieldName?: string) => string[],
): T {
  const sections = raw.sections
  if (!Array.isArray(sections) || sections.length === 0 || !query.trim()) return raw

  const qRawTokens = tokenize(query)
  const qTokens = [...new Set(qRawTokens.map(stripExactMarker).filter((t) => t.length >= 2 || /^[a-z0-9]+$/i.test(t)))]
  if (qTokens.length === 0) return raw

  const entryTitleTokens = new Set(tokenize(raw.title, 'title').map(stripExactMarker))
  const matchObj = raw.match ?? {}
  // 只在正文（text）命中、未在条目名/规范名/同义词命中的查询词项，代表读者搜的是某个具体小节里的细节
  const textOnlyTokens = new Set<string>()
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

  const qNorm = query.trim().toLowerCase().replace(/疼/g, '痛')
  let best: SectionTuple | null = null
  let bestScore = 0

  for (const sec of sections) {
    const [anchor, secTitles, kwText] = sec
    if (!anchor || !Array.isArray(secTitles) || secTitles.length === 0) continue
    const leaf = secTitles[secTitles.length - 1] ?? ''
    const isDefaultOpening = leaf === '先说结论' || leaf === '在哪里'

    let intentExtra = ''
    for (const [re, extra] of HEADING_INTENTS) {
      if (re.test(leaf)) intentExtra += ' ' + extra
    }
    const leafNorm = leaf.toLowerCase().replace(/疼/g, '痛')
    const headingToks = new Set(tokenize(`${secTitles.join(' ')} ${intentExtra}`).map(stripExactMarker))

    let score = 0
    // 1. 直接命中二三级小标题或栏目意图词（如「该去医院的信号」「自己怎么查」「后表线」）
    if (leafNorm.length >= 2 && qNorm.includes(leafNorm) && !raw.title.toLowerCase().includes(leafNorm)) {
      score += 18
    }
    for (const qt of qTokens) {
      if (headingToks.has(qt)) {
        // 若该词本来就是篇名主词（如篇名已含「腰酸」），不算小节特异命中；只有篇名外的栏目词才触发跳小节
        if (!entryTitleTokens.has(qt) || qNorm === leafNorm) {
          score += isDefaultOpening ? 3 : 8
        }
      }
    }

    // 2. 正文独有词命中小节特征词（如「氟喹诺酮」「直腿抬高」）
    if (!isDefaultOpening && textOnlyTokens.size > 0 && kwText) {
      const kwToks = new Set(tokenize(kwText).map(stripExactMarker))
      for (const qt of textOnlyTokens) {
        if (kwToks.has(qt) || [...kwToks].some((k) => k.length >= 3 && qt.length >= 3 && k.startsWith(qt))) {
          score += 5
        }
      }
    }

    if (score > bestScore) {
      bestScore = score
      best = sec
    }
  }

  if (!best || bestScore < 5) return raw

  const hashIdx = raw.id.indexOf('#')
  const basePath = hashIdx >= 0 ? raw.id.slice(0, hashIdx) : raw.id
  const [secAnchor, secTitles] = best
  return {
    ...raw,
    id: `${basePath}#${secAnchor}`,
    titles: [...(Array.isArray(raw.titles) ? raw.titles : []), raw.title, ...secTitles.slice(0, -1)],
    title: secTitles[secTitles.length - 1] ?? raw.title,
  }
}
