#!/usr/bin/env node
// 构建后与发布前搜索索引门禁检查：校验条目集合、各字段非空词长、777 个真实 HTML 锚点、代表词命中字段与小节直达、gzip 体积预算及 sitemap/noindex
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { resolveConfig } from 'vitepress'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DIST = path.join(__dirname, 'dist')
const MAX_GZIP9_BYTES = 363049 // main 基线 @localSearchIndexroot gzip-9 字节数

const require = createRequire(path.join(ROOT, 'package.json'))
const MiniSearchModule = require('minisearch')
const MiniSearch = MiniSearchModule.default ?? MiniSearchModule
const matter = require('gray-matter')

const HEADING_INTENTS = [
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

function stripExact(tok) {
  return tok.startsWith('^') && tok.endsWith('$') ? tok.slice(1, -1) : tok
}

function resolveSection(raw, query, tokenize) {
  const sections = raw.sections
  if (!Array.isArray(sections) || sections.length === 0 || !query.trim()) return raw
  const qTokens = [...new Set(tokenize(query).map(stripExact).filter((t) => t.length >= 2 || /^[a-z0-9]+$/i.test(t)))]
  if (!qTokens.length) return raw
  const entryTitleTokens = new Set(tokenize(raw.title, 'title').map(stripExact))
  const matchObj = raw.match ?? {}
  const textOnlyTokens = new Set()
  for (const [term, fields] of Object.entries(matchObj)) {
    if (Array.isArray(fields) && fields.includes('text') && !fields.some((f) => f === 'exact' || f === 'title' || f === 'alias')) {
      textOnlyTokens.add(stripExact(term))
    }
  }
  for (const qt of qTokens) {
    if (!entryTitleTokens.has(qt) && !Object.keys(matchObj).some((m) => {
      const fs = matchObj[m] ?? []
      return (stripExact(m) === qt || m.startsWith(qt)) && fs.some((f) => f === 'exact' || f === 'title' || f === 'alias')
    })) {
      textOnlyTokens.add(qt)
    }
  }
  const qNorm = query.trim().toLowerCase().replace(/疼/g, '痛')
  let best = null
  let bestScore = 0
  for (const sec of sections) {
    const [anchor, secTitles, kwText] = sec
    if (!anchor || !Array.isArray(secTitles) || !secTitles.length) continue
    const leaf = secTitles[secTitles.length - 1] ?? ''
    const isDefaultOpening = leaf === '先说结论' || leaf === '在哪里'
    let intentExtra = ''
    for (const [re, extra] of HEADING_INTENTS) if (re.test(leaf)) intentExtra += ' ' + extra
    const leafNorm = leaf.toLowerCase().replace(/疼/g, '痛')
    const headingToks = new Set(tokenize(`${secTitles.join(' ')} ${intentExtra}`).map(stripExact))
    let score = 0
    if (leafNorm.length >= 2 && qNorm.includes(leafNorm) && !raw.title.toLowerCase().includes(leafNorm)) score += 18
    for (const qt of qTokens) {
      if (headingToks.has(qt) && (!entryTitleTokens.has(qt) || qNorm === leafNorm)) {
        score += isDefaultOpening ? 3 : 8
      }
    }
    if (!isDefaultOpening && textOnlyTokens.size > 0 && kwText) {
      const kwToks = new Set(tokenize(kwText).map(stripExact))
      for (const qt of textOnlyTokens) {
        if (kwToks.has(qt) || [...kwToks].some((k) => k.length >= 3 && qt.length >= 3 && k.startsWith(qt))) score += 5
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
  return {
    ...raw,
    id: `${basePath}#${best[0]}`,
    titles: [...(Array.isArray(raw.titles) ? raw.titles : []), raw.title, ...best[1].slice(0, -1)],
    title: best[1][best[1].length - 1] ?? raw.title,
  }
}

function collectExpectedEntries() {
  const map = new Map()
  for (const dir of ['问题', '肌群', '延伸阅读']) {
    for (const f of fs.readdirSync(path.join(ROOT, dir)).filter((x) => x.endsWith('.md'))) {
      const fm = matter(fs.readFileSync(path.join(ROOT, dir, f), 'utf-8')).data
      const id = String(fm.id ?? f.split('_')[0])
      map.set(id, `${dir}/${f}`)
    }
  }
  return map
}

function idFromDocUrl(docUrl) {
  const dec = decodeURIComponent(docUrl)
  const m = dec.match(/\/(?:问题|肌群|延伸阅读)\/([A-Z0-9\-]+)_/)
  return m ? m[1] : dec
}

export function validateIndexPayload({ jsonStr, rawChunkBytes, expectedEntries, miniSearchConfig, distDir, checkDistFiles = true }) {
  const errs = []
  const gz9 = zlib.gzipSync(rawChunkBytes, { level: 9 })
  if (gz9.length >= MAX_GZIP9_BYTES) {
    errs.push(`搜索索引 gzip-9 体积超限：当前 ${gz9.length} B >= 旧版上限 ${MAX_GZIP9_BYTES} B`)
  }

  const parsed = JSON.parse(jsonStr)
  const docIdsObj = parsed.documentIds ?? {}
  const fieldIds = parsed.fieldIds ?? {}
  const fieldLength = parsed.fieldLength ?? {}
  const storedFields = parsed.storedFields ?? {}
  const shortKeys = Object.keys(docIdsObj)

  if (shortKeys.length !== expectedEntries.size) {
    errs.push(`索引文档数异常：期望 ${expectedEntries.size} 条，实际 ${shortKeys.length} 条`)
  }

  for (const reqField of ['exact', 'title', 'titles', 'alias', 'text']) {
    if (typeof fieldIds[reqField] !== 'number') {
      errs.push(`索引缺少检索字段定义：${reqField}`)
    }
  }

  const seenEntryIds = new Set()
  const htmlCache = new Map()
  let checkedPrimaryAnchors = 0
  let checkedSubAnchors = 0

  for (const sk of shortKeys) {
    const docUrl = docIdsObj[sk]
    const eid = idFromDocUrl(docUrl)
    if (!expectedEntries.has(eid)) {
      errs.push(`索引出现未知条目编号：${eid} (${docUrl})`)
    }
    if (seenEntryIds.has(eid)) {
      errs.push(`同一条目重复出现在主索引中（违背每篇一行）：${eid}`)
    }
    seenEntryIds.add(eid)

    const lens = fieldLength[sk] ?? []
    const exactLen = lens[fieldIds.exact] ?? 0
    const titleLen = lens[fieldIds.title] ?? 0
    const aliasLen = lens[fieldIds.alias] ?? 0
    const textLen = lens[fieldIds.text] ?? 0
    if (titleLen < 1) errs.push(`条目 ${eid} 的 title 分词长度为 0`)
    if (exactLen < 2) errs.push(`条目 ${eid} 的 exact 分词长度过短（${exactLen} < 2）`)
    if (aliasLen < 4) errs.push(`条目 ${eid} 的 alias 分词长度过短（${aliasLen} < 4），可能分隔符损坏`)
    if (textLen < 20) errs.push(`条目 ${eid} 的 text 分词长度过短（${textLen} < 20）`)

    const stored = storedFields[sk] ?? {}
    if (typeof stored.title !== 'string' || !stored.title.trim()) {
      errs.push(`条目 ${eid} 的 storedFields.title 为空`)
    }
    if (!Array.isArray(stored.titles)) {
      errs.push(`条目 ${eid} 的 storedFields.titles 不是数组（实际类型 ${typeof stored.titles}）`)
    }
    if (!Array.isArray(stored.sections) || stored.sections.length < 2) {
      errs.push(`条目 ${eid} 的 storedFields.sections 缺失或小节过少`)
    }

    if (checkDistFiles) {
      const [relUrl, primaryFrag] = decodeURIComponent(docUrl).replace(/^\/body-asymmetry-guide\//, '').split('#')
      const htmlPath = path.join(distDir, (relUrl || 'index') + '.html')
      let html = htmlCache.get(htmlPath)
      if (html === undefined) {
        html = fs.existsSync(htmlPath) ? fs.readFileSync(htmlPath, 'utf-8') : ''
        htmlCache.set(htmlPath, html)
      }
      if (!html) {
        errs.push(`索引指向的 HTML 页面不存在：${relUrl}.html`)
      } else {
        if (!primaryFrag || !html.includes(`id="${primaryFrag}"`)) {
          errs.push(`主索引默认锚点失效：${relUrl}#${primaryFrag ?? ''}`)
        } else {
          checkedPrimaryAnchors++
        }
        for (const sec of stored.sections ?? []) {
          const secAnchor = sec?.[0]
          if (!secAnchor || !html.includes(`id="${secAnchor}"`)) {
            errs.push(`篇内小节锚点失效：${relUrl}#${secAnchor ?? ''}`)
          } else {
            checkedSubAnchors++
          }
        }
      }
    }
  }

  for (const eid of expectedEntries.keys()) {
    if (!seenEntryIds.has(eid)) errs.push(`索引漏收条目：${eid}（${expectedEntries.get(eid)}）`)
  }

  // 加载真实 MiniSearch 实例校验代表词的命中结果、实际命中字段与小节落点
  const msOpts = miniSearchConfig?.options ?? {}
  const searchOpts = miniSearchConfig?.searchOptions ?? {}
  const ms = MiniSearch.loadJSON(jsonStr, {
    fields: ['exact', 'title', 'titles', 'alias', 'text'],
    storeFields: ['title', 'titles', 'sections'],
    ...msOpts,
  })

  function expectHit(query, expectedId, requiredFields = null, expectedAnchorSubstr = null) {
    const res = ms.search(query, searchOpts)
    if (!res.length) {
      errs.push(`代表查询无结果：「${query}」期望首条 ${expectedId}`)
      return
    }
    const top = res[0]
    const gotId = idFromDocUrl(top.id)
    if (gotId !== expectedId) {
      errs.push(`代表查询首条错误：「${query}」期望 ${expectedId}，实际 ${gotId}`)
      return
    }
    if (requiredFields) {
      const matchedFields = new Set(Object.values(top.match ?? {}).flat())
      if (!requiredFields.some((f) => matchedFields.has(f))) {
        errs.push(`代表查询「${query}」未命中预期字段 ${JSON.stringify(requiredFields)}，实际命中字段 ${JSON.stringify([...matchedFields])}`)
      }
    }
    if (expectedAnchorSubstr && typeof msOpts.tokenize === 'function') {
      const resolved = resolveSection(top, query, msOpts.tokenize)
      const frag = decodeURIComponent(resolved.id.split('#')[1] ?? '')
      if (!frag.includes(expectedAnchorSubstr)) {
        errs.push(`小节直达落点错误：「${query}」期望锚点含「${expectedAnchorSubstr}」，实际「#${frag}」`)
      }
    }
  }

  expectHit('SCM', '1-3', ['alias', 'exact'])
  expectHit('股二头肌', '6-2', ['exact'])
  expectHit('肱二头肌', '3-1', ['exact'])
  expectHit('棘肌', '4-4', ['exact'])
  expectHit('梨状筋', '5-4', ['exact'])
  expectHit('腹圧', 'F02', ['exact'])
  expectHit('跟腱', '7-1', ['exact'])
  expectHit('猫背', 'P04', ['alias', 'exact'])
  // Codex 9 行停用词与左右差异回归表
  expectHit('骨盆一边高', 'P10')
  expectHit('一边肩高', 'P05')
  expectHit('两块肩胛骨之间', '2-1')
  expectHit('一边腿短', 'P10')
  expectHit('一边骨盆高', 'P10')
  expectHit('一边肩膀低', 'P05')
  expectHit('肩膀一边高', 'P05')
  expectHit('一边手麻', 'R06')
  expectHit('肩一边高一边低', 'P05')
  // 小节直达与正文独有词定位校验
  expectHit('氟喹诺酮', 'R18', ['text'], '为什么会疼')
  expectHit('直腿抬高试验', 'R08', ['text'], '自己怎么查')
  expectHit('跑步后膝盖外侧疼怎么查', 'R14', null, '自己怎么查')
  expectHit('手指发麻该去医院的信号', 'R06', null, '该去医院的信号')
  expectHit('后表线', 'B01', null, '12-条线速览')

  for (const removedTerm of ['anconeus', '肘筋']) {
    const res = ms.search(removedTerm, searchOpts)
    if (res.some((r) => idFromDocUrl(r.id) === '3-2')) {
      errs.push(`已移除词项「${removedTerm}」仍错误命中 3-2`)
    }
  }

  if (checkDistFiles) {
    const smPath = path.join(distDir, 'sitemap.xml')
    if (!fs.existsSync(smPath)) {
      errs.push('缺少 sitemap.xml')
    } else {
      const sm = fs.readFileSync(smPath, 'utf-8')
      const locs = [...sm.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1])
      if (locs.length !== 85) errs.push(`sitemap.xml URL 数量异常：期望 85，实际 ${locs.length}`)
      if (locs.some((u) => u.includes('viewer-sample'))) errs.push('sitemap.xml 不应包含 viewer-sample')
    }
    if (fs.existsSync(path.join(distDir, 'robots.txt'))) {
      errs.push('项目子路径不应存在 dist/robots.txt')
    }
    const viewerHtmlPath = path.join(distDir, 'viewer-sample/index.html')
    if (!fs.existsSync(viewerHtmlPath) || !fs.readFileSync(viewerHtmlPath, 'utf-8').includes('noindex')) {
      errs.push('viewer-sample/index.html 缺少 noindex 标签')
    }
  }

  return {
    ok: errs.length === 0,
    errs,
    stats: {
      entries: shortKeys.length,
      primaryAnchors: checkedPrimaryAnchors,
      subAnchors: checkedSubAnchors,
      totalAnchors: checkedPrimaryAnchors + checkedSubAnchors,
      rawBytes: rawChunkBytes.length,
      gzip9Bytes: gz9.length,
    },
  }
}

async function main() {
  const siteConfig = await resolveConfig(ROOT)
  const miniSearchConfig = siteConfig.site.themeConfig?.search?.options?.miniSearch
  const expectedEntries = collectExpectedEntries()

  const chunksDir = path.join(DIST, 'assets/chunks')
  const idxFile = fs.existsSync(chunksDir)
    ? fs.readdirSync(chunksDir).find((x) => x.startsWith('@localSearchIndexroot.'))
    : undefined
  if (!idxFile) {
    console.error('索引检查失败：未找到 @localSearchIndexroot.*.js')
    process.exit(1)
  }
  const idxPath = path.join(chunksDir, idxFile)
  const rawChunkBytes = fs.readFileSync(idxPath)
  const mod = await import(idxPath)
  const jsonStr = mod.default

  const faultArg = process.argv.find((a) => a.startsWith('--simulate-fault='))?.split('=')[1]
  if (faultArg === 'empty-index') {
    const emptyMs = new MiniSearch({
      fields: ['exact', 'title', 'titles', 'alias', 'text'],
      storeFields: ['title', 'titles', 'sections'],
      ...(miniSearchConfig?.options ?? {}),
    })
    const emptyJson = JSON.stringify(emptyMs)
    const res = validateIndexPayload({
      jsonStr: emptyJson,
      rawChunkBytes: Buffer.from(emptyJson),
      expectedEntries,
      miniSearchConfig,
      distDir: DIST,
      checkDistFiles: false,
    })
    if (res.ok) {
      console.error('反例测试异常：空索引（0 条）未被拦截！')
      process.exit(0)
    }
    console.error(`[预期拦截成功 · 反例 1 空索引] 共拦截 ${res.errs.length} 项错误：${res.errs[0]}`)
    process.exit(1)
  }

  if (faultArg === 'broken-separator') {
    // 模拟写入端分隔符写错（未写入 \n\u0000\n 而直接拼成空格），仍有 81 条文档且能搜出词，但 alias 与 exact 全空、SCM 落入 text
    const brokenMs = new MiniSearch({
      fields: ['exact', 'title', 'titles', 'alias', 'text'],
      storeFields: ['title', 'titles', 'sections'],
      ...(miniSearchConfig?.options ?? {}),
    })
    for (const [eid, relFile] of expectedEntries.entries()) {
      const rawMd = fs.readFileSync(path.join(ROOT, relFile), 'utf-8')
      const fm = matter(rawMd).data
      brokenMs.add({
        id: `/body-asymmetry-guide/${relFile.replace(/\.md$/, '')}#h1`,
        title: String(fm.title ?? eid),
        titles: [],
        text: `SCM 胸鎖乳突筋 ${rawMd}`,
      })
    }
    const brokenJson = JSON.stringify(brokenMs)
    const res = validateIndexPayload({
      jsonStr: brokenJson,
      rawChunkBytes: Buffer.from(brokenJson),
      expectedEntries,
      miniSearchConfig,
      distDir: DIST,
      checkDistFiles: false,
    })
    if (res.ok) {
      console.error('反例测试异常：分隔符损坏（alias 全空）未被拦截！')
      process.exit(0)
    }
    console.error(`[预期拦截成功 · 反例 2 分隔符损坏] 共拦截 ${res.errs.length} 项错误：${res.errs.slice(0, 3).join(' | ')}`)
    process.exit(1)
  }

  const result = validateIndexPayload({
    jsonStr,
    rawChunkBytes,
    expectedEntries,
    miniSearchConfig,
    distDir: DIST,
    checkDistFiles: true,
  })

  if (!result.ok) {
    console.error(`搜索索引与站点门禁未通过（共 ${result.errs.length} 项）：\n- ` + result.errs.join('\n- '))
    process.exit(1)
  }

  console.log(
    `✓ 搜索索引门禁通过：${result.stats.entries} 篇主索引，${result.stats.totalAnchors} 个有效锚点（篇首 ${result.stats.primaryAnchors} + 小节 ${result.stats.subAnchors}），gzip-9 ${(result.stats.gzip9Bytes / 1024).toFixed(1)} KiB（${result.stats.gzip9Bytes} B < ${MAX_GZIP9_BYTES} B）`,
  )
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
