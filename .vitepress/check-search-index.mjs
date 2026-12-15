#!/usr/bin/env node
// 构建后与发布前门禁：
// 1. 校验上游 VitePress 版本、VPLocalSearchBox.vue SHA-256 与随站分发的 MIT 许可全文；
// 2. 校验 81 条主记录、各字段词长、storedFields.titles 数组类型与 gzip-9 体积预算；
// 3. 逐页从成品 HTML 独立解析 H1/H2/H3，与索引小节双向比对（拦截整类小节丢失、重复或标题层级错位）；
// 4. 复用生产环境的 theme/search-section.mjs，按词项核对 SCM 等命中字段、完整肌名+栏目词及 46 篇×7 类栏目后缀；
// 5. 双向比对 sitemap.xml 的 85 个规范 URL 集合（拦截重复或漏页），每页 canonical 与 sitemap 地址相同，解析真实 <meta name="robots" content="noindex"> 元素（拦截换成 HTML 注释），子路径构建无 robots.txt、根路径构建有，跳转构建每页带跳转，全站 HTML 零「脚腕」；
// 6. 用零外部依赖的 Node 原生 WebSocket + CDP 驱动无头 Chromium 打开真实构建预览页，实测 R06 就医、R14 自查/练法/周期摘要边界与「股二头肌在哪里」的首条链接、摘要内容及点击落点（拦截组件 alias 替换失效）。

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { resolveConfig } from 'vitepress'
import { resolveResultSection } from './theme/search-section.mjs'
import { SITE_BASE, CANONICAL_ROOT, REDIRECT_ROOT, ICP_NUMBER, GONGAN_NUMBER, canonicalUrl } from './site-env.mjs'
import { htmlFileToRel, REDIRECT_MARK } from './deploy.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DIST = path.join(__dirname, 'dist')
// 站点路径和网址跟构建用同一组环境变量（见 site-env.mjs）
const BASE = SITE_BASE
const MAX_GZIP9_BYTES = 363049
const EXPECTED_VP_VERSION = '1.6.4'
const EXPECTED_UPSTREAM_SHA256 = 'c283e098ce625c7e3543cabad9ea97c5f1659b2817f07d90ad87940dddbbf522'

const require = createRequire(path.join(ROOT, 'package.json'))
const MiniSearchModule = require('minisearch')
const MiniSearch = MiniSearchModule.default ?? MiniSearchModule
const matter = require('gray-matter')

function collectExpectedEntries() {
  const map = new Map()
  for (const dir of ['问题', '肌群', '延伸阅读']) {
    for (const f of fs.readdirSync(path.join(ROOT, dir)).sort().filter((x) => x.endsWith('.md'))) {
      const fm = matter(fs.readFileSync(path.join(ROOT, dir, f), 'utf-8')).data
      const id = String(fm.id ?? f.split('_')[0])
      map.set(id, {
        id,
        dir,
        file: `${dir}/${f}`,
        relNoExt: `${dir}/${f.replace(/\.md$/, '')}`,
        title: String(fm.title ?? f),
      })
    }
  }
  return map
}

function idFromDocUrl(docUrl) {
  const dec = decodeURIComponent(docUrl)
  const m = dec.match(/\/(?:问题|肌群|延伸阅读)\/([A-Z0-9\-]+)_/)
  return m ? m[1] : dec
}

function stripTagsToPlain(rawHtml) {
  return rawHtml
    .replace(/<a [^>]*class="header-anchor"[^>]*>[\s\S]*?<\/a>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\u200b/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// 从成品 HTML 独立提取正文 H1 与全部 H2/H3（剔除 script/style/注释与 details.refs）
export function extractHeadingsFromBuiltHtml(fullHtml) {
  const noScript = fullHtml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
  const mainMatch = noScript.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)
  const mainHtml = (mainMatch ? mainMatch[1] : noScript).replace(/<details class="refs"[\s\S]*?<\/details>/gi, '')

  const h1Match = mainHtml.match(/<h1\b[^>]*\sid="([^"]+)"[^>]*>([\s\S]*?)<\/h1>/i)
  const h1Anchor = h1Match ? h1Match[1] : ''

  const hRe = /<h([2-3])\b[^>]*\sid="([^"]+)"[^>]*>([\s\S]*?)<\/h\1>/gi
  const subsections = []
  let curH2 = ''
  for (const m of mainHtml.matchAll(hRe)) {
    const lvl = Number(m[1])
    const anchor = m[2]
    const text = stripTagsToPlain(m[3])
    if (!anchor || !text) continue
    const titles = lvl === 2 ? ((curH2 = text), [text]) : curH2 ? [curH2, text] : [text]
    subsections.push([anchor, titles])
  }
  return { h1Anchor, subsections }
}

// 解析真实 <meta name="robots" content="..."> 元素（先剥除 HTML 注释，并按完整属性名匹配，拒绝 data-name / data-content 等伪属性）
export function hasRealRobotsNoindexMeta(fullHtml) {
  const clean = fullHtml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
  const headMatch = clean.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i)
  const headHtml = headMatch ? headMatch[1] : clean
  for (const m of headHtml.matchAll(/<meta\b([^>]*)>/gi)) {
    const attrs = m[1]
    let nameVal = ''
    let contentVal = ''
    for (const am of attrs.matchAll(/(?:^|\s)([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
      const attrName = am[1].toLowerCase()
      const attrVal = (am[2] ?? am[3] ?? am[4] ?? '').trim().toLowerCase()
      if (attrName === 'name') nameVal = attrVal
      else if (attrName === 'content') contentVal = attrVal
    }
    if (nameVal === 'robots' && contentVal.split(/[\s,]+/).includes('noindex')) {
      return true
    }
  }
  return false
}

function walkHtmlFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) walkHtmlFiles(full, out)
    else if (ent.name.endsWith('.html')) out.push(full)
  }
  return out
}

export function buildExpectedSitemapSet(expectedEntries) {
  const encodePath = (rel) => canonicalUrl(rel)
  const urls = new Set([
    CANONICAL_ROOT,
    encodePath('阅读说明'),
    encodePath('隐私说明'),
    encodePath('索引_按问题'),
    encodePath('索引_按部位'),
  ])
  for (const info of expectedEntries.values()) {
    urls.add(encodePath(info.relNoExt))
  }
  return urls
}

export function checkUpstreamSearchComponentBaseline({
  expectedVersion = EXPECTED_VP_VERSION,
  expectedSha256 = EXPECTED_UPSTREAM_SHA256,
} = {}) {
  const errs = []
  const vpPkgPath = path.join(ROOT, 'node_modules/vitepress/package.json')
  const upstreamBoxPath = path.join(ROOT, 'node_modules/vitepress/dist/client/theme-default/components/VPLocalSearchBox.vue')
  const localBoxPath = path.join(__dirname, 'theme/LocalSearchBox.vue')
  const upstreamLicPath = path.join(ROOT, 'node_modules/vitepress/LICENSE')
  const publicLicPath = path.join(ROOT, 'public/VitePress-MIT-LICENSE.txt')
  const distLicPath = path.join(DIST, 'VitePress-MIT-LICENSE.txt')

  if (!fs.existsSync(vpPkgPath) || !fs.existsSync(upstreamBoxPath)) {
    errs.push(`[ERR_UPSTREAM_MISSING] 未找到 VitePress 上游搜索框文件：${upstreamBoxPath}（本地组件：${localBoxPath}）`)
    return errs
  }
  const ver = String(JSON.parse(fs.readFileSync(vpPkgPath, 'utf-8')).version ?? '')
  const sha = crypto.createHash('sha256').update(fs.readFileSync(upstreamBoxPath)).digest('hex')
  if (ver !== expectedVersion || sha !== expectedSha256) {
    errs.push(`[ERR_UPSTREAM_DRIFT] VitePress 版本或原搜索框 SHA-256 变化：实际 ${ver} / ${sha}；请比对上游 ${upstreamBoxPath} 与本地 ${localBoxPath}`)
  }
  if (!fs.existsSync(publicLicPath) || !fs.existsSync(distLicPath)) {
    errs.push('[ERR_MIT_LICENSE_MISSING] public 或 dist 下缺少 VitePress-MIT-LICENSE.txt')
  } else if (fs.existsSync(upstreamLicPath)) {
    const upLic = fs.readFileSync(upstreamLicPath, 'utf-8').trim()
    const distLic = fs.readFileSync(distLicPath, 'utf-8').trim()
    if (upLic !== distLic) errs.push('[ERR_MIT_LICENSE_MISMATCH] dist/VitePress-MIT-LICENSE.txt 与上游 LICENSE 内容不一致')
  }
  return errs
}

export function validateIndexAndStaticOutputs({
  jsonStr,
  rawChunkBytes,
  expectedEntries,
  miniSearchConfig,
  distDir,
  sitemapXmlContent = null,
  viewerSampleHtmlContent = null,
  htmlOverrideByRel = null,
  checkDistFiles = true,
}) {
  const errs = []
  const gz9 = zlib.gzipSync(rawChunkBytes, { level: 9 })
  if (gz9.length >= MAX_GZIP9_BYTES) {
    errs.push(`[ERR_GZIP_BUDGET] 搜索索引 gzip-9 体积超限：${gz9.length} B >= ${MAX_GZIP9_BYTES} B`)
  }

  const parsed = JSON.parse(jsonStr)
  const docIdsObj = parsed.documentIds ?? {}
  const fieldIds = parsed.fieldIds ?? {}
  const fieldLength = parsed.fieldLength ?? {}
  const storedFields = parsed.storedFields ?? {}
  const shortKeys = Object.keys(docIdsObj)

  if (shortKeys.length !== expectedEntries.size) {
    errs.push(`[ERR_ENTRY_COUNT] 索引文档数异常：期望 ${expectedEntries.size} 条，实际 ${shortKeys.length} 条`)
  }

  for (const reqField of ['exact', 'title', 'titles', 'alias', 'text']) {
    if (typeof fieldIds[reqField] !== 'number') {
      errs.push(`[ERR_MISSING_FIELD] 索引缺少检索字段定义：${reqField}`)
    }
  }

  const seenEntryIds = new Set()
  const uniquePageAnchorPairs = new Set()
  let primaryAnchorChecks = 0
  let subAnchorChecks = 0

  for (const sk of shortKeys) {
    const docUrl = docIdsObj[sk]
    const eid = idFromDocUrl(docUrl)
    const entryInfo = expectedEntries.get(eid)
    if (!entryInfo) {
      errs.push(`[ERR_UNKNOWN_ID] 索引出现未知条目编号：${eid} (${docUrl})`)
      continue
    }
    if (seenEntryIds.has(eid)) {
      errs.push(`[ERR_DUP_ENTRY] 同一条目重复出现在主索引中：${eid}`)
    }
    seenEntryIds.add(eid)

    const lens = fieldLength[sk] ?? []
    const exactLen = lens[fieldIds.exact] ?? 0
    const titleLen = lens[fieldIds.title] ?? 0
    const aliasLen = lens[fieldIds.alias] ?? 0
    const textLen = lens[fieldIds.text] ?? 0
    if (titleLen < 1) errs.push(`[ERR_EMPTY_TITLE] 条目 ${eid} 的 title 分词长度为 0`)
    if (exactLen < 2) errs.push(`[ERR_EMPTY_EXACT] 条目 ${eid} 的 exact 分词长度过短（${exactLen} < 2）`)
    if (aliasLen < 4) errs.push(`[ERR_EMPTY_ALIAS] 条目 ${eid} 的 alias 分词长度过短（${aliasLen} < 4）`)
    if (textLen < 20) errs.push(`[ERR_SHORT_TEXT] 条目 ${eid} 的 text 分词长度过短（${textLen} < 20）`)

    const stored = storedFields[sk] ?? {}
    if (typeof stored.title !== 'string' || !stored.title.trim()) {
      errs.push(`[ERR_STORED_TITLE] 条目 ${eid} 的 storedFields.title 为空`)
    }
    if (!Array.isArray(stored.titles)) {
      errs.push(`[ERR_TITLES_TYPE] 条目 ${eid} 的 storedFields.titles 不是数组`)
    }
    const idxSections = Array.isArray(stored.sections) ? stored.sections : []
    if (!Array.isArray(stored.sections) || idxSections.length === 0) {
      errs.push(`[ERR_SECTIONS_EMPTY] 条目 ${eid} 的 storedFields.sections 为空`)
    }

    if (checkDistFiles) {
      const decodedDocUrl = decodeURIComponent(docUrl)
      const [relUrl, primaryFrag] = (decodedDocUrl.startsWith(BASE) ? decodedDocUrl.slice(BASE.length) : decodedDocUrl).split('#')
      const htmlPath = path.join(distDir, (relUrl || 'index') + '.html')
      const html = htmlOverrideByRel?.get(relUrl) ?? (fs.existsSync(htmlPath) ? fs.readFileSync(htmlPath, 'utf-8') : '')
      if (!html) {
        errs.push(`[ERR_HTML_MISSING] 索引指向的 HTML 页面不存在：${relUrl}.html`)
        continue
      }
      const { h1Anchor, subsections: htmlSecs } = extractHeadingsFromBuiltHtml(html)
      const isMuscle = /^\d+-\d+$/.test(eid)
      const expectedDefaultAnchor = isMuscle ? '在哪里' : h1Anchor
      if (!primaryFrag || primaryFrag !== expectedDefaultAnchor || !html.includes(`id="${primaryFrag}"`)) {
        errs.push(`[ERR_PRIMARY_ANCHOR] 条目 ${eid} 默认锚点异常：期望 #${expectedDefaultAnchor}，实际 #${primaryFrag ?? ''}`)
      } else {
        primaryAnchorChecks++
        uniquePageAnchorPairs.add(`${relUrl}#${primaryFrag}`)
      }

      // 索引小节与成品 HTML 二三级标题双向严格比对（含去重、数量、锚点名与标题路径）
      const seenSecAnchors = new Set()
      for (const sec of idxSections) {
        const anc = sec?.[0]
        if (!anc) {
          errs.push(`[ERR_SEC_ANCHOR_EMPTY] 条目 ${eid} 存在空小节锚点`)
          continue
        }
        if (seenSecAnchors.has(anc)) {
          errs.push(`[ERR_SEC_ANCHOR_DUP] 条目 ${eid} 存在重复小节锚点 #${anc}`)
        }
        seenSecAnchors.add(anc)
        uniquePageAnchorPairs.add(`${relUrl}#${anc}`)
        subAnchorChecks++
      }

      const htmlSecMap = new Map(htmlSecs.map(([a, t]) => [a, t]))
      for (const [hAnc, hTitles] of htmlSecs) {
        if (!seenSecAnchors.has(hAnc)) {
          errs.push(`[ERR_SUBSECTION_MISSING] 条目 ${eid} 索引遗漏 HTML 小节 #${hAnc}（${hTitles.join(' > ')}）`)
        }
      }
      for (const sec of idxSections) {
        const [iAnc, iTitles] = sec
        if (!htmlSecMap.has(iAnc)) {
          errs.push(`[ERR_SUBSECTION_EXTRA] 条目 ${eid} 索引存在 HTML 中没有的小节 #${iAnc}`)
        } else {
          const expT = htmlSecMap.get(iAnc)
          if (JSON.stringify(expT) !== JSON.stringify(iTitles)) {
            errs.push(`[ERR_SUBSECTION_TITLES] 条目 ${eid} 小节 #${iAnc} 标题层级不符：HTML=${JSON.stringify(expT)} vs 索引=${JSON.stringify(iTitles)}`)
          }
        }
      }
    }
  }

  for (const eid of expectedEntries.keys()) {
    if (!seenEntryIds.has(eid)) errs.push(`[ERR_ENTRY_MISSING] 索引漏收条目：${eid}`)
  }

  // 加载真实 MiniSearch 并复用生产环境的 resolveResultSection 做检索、按词项核对字段与 46×7 栏目后缀回归
  const msOpts = miniSearchConfig?.options ?? {}
  const searchOpts = miniSearchConfig?.searchOptions ?? {}
  const ms = MiniSearch.loadJSON(jsonStr, {
    fields: ['exact', 'title', 'titles', 'alias', 'text'],
    storeFields: ['title', 'titles', 'sections'],
    ...msOpts,
  })

  function assertQuery(query, expectedId, termFieldChecks = null, expectedAnchorExactOrSub = null) {
    const res = ms.search(query, searchOpts)
    if (!res.length) {
      errs.push(`[ERR_QUERY_EMPTY] 代表查询无结果：「${query}」期望 ${expectedId}`)
      return
    }
    const top = res[0]
    const gotId = idFromDocUrl(top.id)
    if (gotId !== expectedId) {
      errs.push(`[ERR_QUERY_RANK] 代表查询首条错误：「${query}」期望 ${expectedId}，实际 ${gotId}`)
      return
    }
    if (termFieldChecks) {
      for (const [termKey, mustHaveFields] of Object.entries(termFieldChecks)) {
        const actualFields = top.match?.[termKey] ?? []
        for (const reqF of mustHaveFields) {
          if (!actualFields.includes(reqF)) {
            errs.push(`[ERR_TERM_FIELD] 查询「${query}」的词项「${termKey}」未命中字段 ${reqF}（实际命中 ${JSON.stringify(actualFields)}）`)
          }
        }
      }
    }
    if (expectedAnchorExactOrSub) {
      const resolved = resolveResultSection(top, query, msOpts.tokenize)
      const frag = decodeURIComponent(resolved.id.split('#')[1] ?? '')
      if (frag !== expectedAnchorExactOrSub && !frag.includes(expectedAnchorExactOrSub)) {
        errs.push(`[ERR_SECTION_RESOLVE] 小节直达错误：「${query}」期望锚点含「${expectedAnchorExactOrSub}」，实际「#${frag}」`)
      }
    }
  }

  // 按具体词项核对 SCM：普通词项 'scm' 必须命中 alias，精确词项 '^scm$' 必须命中 exact（防止分隔符损坏退回 text 或仅靠单字段蒙混）
  assertQuery('SCM', '1-3', { scm: ['alias'], '^scm$': ['exact'] })
  // 完整肌名与加栏目词后的优先级 + 保留疾病词尾校验
  assertQuery('股二头肌', '6-2', { '^股二头肌$': ['exact'] }, '在哪里')
  assertQuery('股二头肌在哪里', '6-2', { '^股二头肌$': ['exact'] }, '在哪里')
  assertQuery('股二头肌管什么', '6-2', { '^股二头肌$': ['exact'] }, '管什么')
  assertQuery('股二头肌怎么练', '6-2', { '^股二头肌$': ['exact'] })
  assertQuery('股二头肌怎么锻炼', '6-2', { '^股二头肌$': ['exact'] })
  assertQuery('肱二头肌', '3-1', { '^肱二头肌$': ['exact'] }, '在哪里')
  assertQuery('肱二头肌在哪里', '3-1', { '^肱二头肌$': ['exact'] }, '在哪里')
  assertQuery('棘肌', '4-4', { '^棘肌$': ['exact'] }, '在哪里')
  assertQuery('棘肌在哪里', '4-4', { '^棘肌$': ['exact'] }, '在哪里')
  assertQuery('棘肌怎么锻炼', '4-4', { '^棘肌$': ['exact'] })
  assertQuery('跟腱', '7-1', { '^跟腱$': ['exact'] }, '在哪里')
  assertQuery('跟腱在哪里', '7-1', { '^跟腱$': ['exact'] }, '在哪里')
  assertQuery('梨状筋', '5-4', { '^梨状筋$': ['exact'] }, '在哪里')
  assertQuery('梨状筋症候群', 'R09', { '^梨状筋症候群$': ['exact'] })
  assertQuery('梨状筋症候群怎么练', 'R09', { '^梨状筋症候群$': ['exact'] }, '练法')
  assertQuery('跟腱炎', 'R18', { '^跟腱炎$': ['exact'] })
  assertQuery('跟腱炎怎么练', 'R18', { '^跟腱炎$': ['exact'] }, '练法')
  assertQuery('腹圧', 'F02', { '^腹圧$': ['exact'] })
  assertQuery('猫背', 'P04')

  // Codex 9 行左右差异与停用词回归表
  for (const [q, exp] of [
    ['骨盆一边高', 'P10'],
    ['一边肩高', 'P05'],
    ['两块肩胛骨之间', '2-1'],
    ['一边腿短', 'P10'],
    ['一边骨盆高', 'P10'],
    ['一边肩膀低', 'P05'],
    ['肩膀一边高', 'P05'],
    ['一边手麻', 'R06'],
    ['肩一边高一边低', 'P05'],
  ]) {
    assertQuery(q, exp)
  }

  // 正文独有词与栏目直达代表词
  assertQuery('氟喹诺酮', 'R18', null, '为什么会疼')
  assertQuery('直腿抬高试验', 'R08', null, '自己怎么查')
  assertQuery('后表线', 'B01', null, '12-条线速览')

  // 46 篇问题 × 7 类栏目后缀直达回归（每类要求 >= 45/46）
  const problems46 = [...expectedEntries.values()].filter((e) => e.dir === '问题')
  const suffixChecks = [
    ['怎么练', '练法'],
    ['练法', '练法'],
    ['怎么查', '自己怎么查'],
    ['跟练', '我们的做法'],
    ['该去医院的信号', '该去医院的信号'],
    ['多久能看到变化', '多久能看到变化'],
    ['研究怎么说', '研究怎么说'],
  ]
  const suffixReport = {}
  for (const [suf, targetAnchor] of suffixChecks) {
    let hitCount = 0
    for (const p of problems46) {
      const lead = p.title.split('、')[0]
      const q = `${lead}${suf}`
      const res = ms.search(q, searchOpts)
      if (!res.length) continue
      const resolved = resolveResultSection(res[0], q, msOpts.tokenize)
      const gotId = idFromDocUrl(resolved.id)
      const gotAnc = decodeURIComponent(resolved.id.split('#')[1] ?? '')
      if (gotId === p.id && gotAnc === targetAnchor) hitCount++
    }
    suffixReport[suf] = `${hitCount}/${problems46.length}`
    if (hitCount < 45) {
      errs.push(`[ERR_SUFFIX_TABLE] 46 篇问题拼接「${suf}」落到 #${targetAnchor} 仅 ${hitCount}/${problems46.length}（要求 >= 45）`)
    }
  }

  for (const removedTerm of ['anconeus', '肘筋']) {
    const res = ms.search(removedTerm, searchOpts)
    if (res.some((r) => idFromDocUrl(r.id) === '3-2')) {
      errs.push(`[ERR_REMOVED_SYNONYM] 已移除词项「${removedTerm}」仍命中 3-2`)
    }
  }

  if (checkDistFiles || sitemapXmlContent !== null || viewerSampleHtmlContent !== null) {
    const smPath = path.join(distDir, 'sitemap.xml')
    const smRaw = sitemapXmlContent ?? (fs.existsSync(smPath) ? fs.readFileSync(smPath, 'utf-8') : '')
    if (!smRaw) {
      errs.push('[ERR_SITEMAP_MISSING] 缺少 sitemap.xml')
    } else {
      const locs = [...smRaw.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1].trim())
      const uniqueLocs = new Set(locs)
      if (uniqueLocs.size !== locs.length) {
        errs.push(`[ERR_SITEMAP_DUP] sitemap.xml 存在重复 URL（总数 ${locs.length}，去重后 ${uniqueLocs.size}）`)
      }
      const expectedUrls = buildExpectedSitemapSet(expectedEntries)
      for (const expU of expectedUrls) {
        if (!uniqueLocs.has(expU)) errs.push(`[ERR_SITEMAP_URL_MISSING] sitemap.xml 缺少规范地址：${expU}`)
      }
      for (const actU of uniqueLocs) {
        if (!expectedUrls.has(actU)) errs.push(`[ERR_SITEMAP_URL_EXTRA] sitemap.xml 含有预期外地址：${actU}`)
      }
    }

    // robots.txt 只在网站放在域名根上时有效：子路径（GitHub Pages）和跳转构建不放，自有域名构建必须放并指向 sitemap
    const robotsPath = path.join(distDir, 'robots.txt')
    if (checkDistFiles && (BASE !== '/' || REDIRECT_ROOT) && fs.existsSync(robotsPath)) {
      errs.push('[ERR_ROBOTS_PRESENT] 项目子路径不应存在 dist/robots.txt')
    }
    if (checkDistFiles && BASE === '/' && !REDIRECT_ROOT) {
      const robots = fs.existsSync(robotsPath) ? fs.readFileSync(robotsPath, 'utf-8') : ''
      if (!robots.includes(`Sitemap: ${CANONICAL_ROOT}sitemap.xml`)) {
        errs.push(`[ERR_ROBOTS_MISSING] 根路径构建缺少 robots.txt 或没有指向 ${CANONICAL_ROOT}sitemap.xml`)
      }
    }

    // 每个收进 sitemap 的页面都要有且只有一个 canonical，指向它在 sitemap 里的地址；404 页不带
    if (checkDistFiles) {
      const smLocs = new Set([...smRaw.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1].trim()))
      const canonicalOf = (html) => [...html.matchAll(/<link\s+rel="canonical"\s+href="([^"]*)"/gi)].map((m) => m[1])
      let canonicalChecked = 0
      for (const file of walkHtmlFiles(distDir)) {
        const rel = htmlFileToRel(distDir, file)
        const html = fs.readFileSync(file, 'utf-8')
        const found = canonicalOf(html)
        if (rel === null) {
          if (found.length) errs.push(`[ERR_CANONICAL_404] 404 页不应带 canonical：${found.join(', ')}`)
          continue
        }
        const expected = canonicalUrl(rel)
        if (!smLocs.has(expected)) continue
        canonicalChecked++
        if (found.length !== 1 || found[0] !== expected) {
          errs.push(`[ERR_CANONICAL] ${rel || '首页'} 的 canonical 应为唯一一个 ${expected}，实际：${found.join(', ') || '没有'}`)
        }
      }
      if (canonicalChecked !== smLocs.size) {
        errs.push(`[ERR_CANONICAL_COVERAGE] sitemap 有 ${smLocs.size} 个地址，只对上 ${canonicalChecked} 个页面`)
      }
    }

    // 备案号：没设环境变量时任何页面都不能出现；设了以后每个 VitePress 页面底部都要有，ICP 号链到工信部
    if (checkDistFiles) {
      for (const file of walkHtmlFiles(distDir)) {
        const html = fs.readFileSync(file, 'utf-8')
        // 只查服务端渲染过的页面；404.html 是空壳（<div id="app"></div>），在浏览器里才渲染
        if (!html.includes('<div id="app"') || html.includes('<div id="app"></div>')) continue
        const relFile = path.relative(distDir, file)
        const hasBar = html.includes('class="site-beian')
        if (!ICP_NUMBER && !GONGAN_NUMBER) {
          if (hasBar) errs.push(`[ERR_BEIAN_LEAK] 没设备案号却输出了备案栏：${relFile}`)
          continue
        }
        if (!hasBar) errs.push(`[ERR_BEIAN_MISSING] 设了备案号但页面底部没有：${relFile}`)
        if (ICP_NUMBER && !/<a [^>]*href="https:\/\/beian\.miit\.gov\.cn\/"[^>]*>[^<]*ICP/.test(html)) {
          errs.push(`[ERR_BEIAN_ICP_LINK] ICP 备案号没有链到 https://beian.miit.gov.cn/：${relFile}`)
        }
        for (const num of [ICP_NUMBER, GONGAN_NUMBER].filter(Boolean)) {
          if (!html.includes(num)) errs.push(`[ERR_BEIAN_TEXT] 页面里没有「${num}」：${relFile}`)
        }
      }
    }

    // 跳转构建：每个 HTML 都要带跳转脚本、meta refresh 和 noindex
    if (checkDistFiles && REDIRECT_ROOT) {
      for (const file of walkHtmlFiles(distDir)) {
        const html = fs.readFileSync(file, 'utf-8')
        const relFile = path.relative(distDir, file)
        if (!html.includes(REDIRECT_MARK)) errs.push(`[ERR_REDIRECT_SCRIPT] 跳转构建里 ${relFile} 没有跳转脚本`)
        if (!html.includes(`<meta http-equiv="refresh" content="0; url=${REDIRECT_ROOT}`)) {
          errs.push(`[ERR_REDIRECT_REFRESH] 跳转构建里 ${relFile} 没有指向 ${REDIRECT_ROOT} 的 meta refresh`)
        }
        if (!hasRealRobotsNoindexMeta(html)) errs.push(`[ERR_REDIRECT_NOINDEX] 跳转构建里 ${relFile} 没有 noindex`)
      }
    }

    const vsPath = path.join(distDir, 'viewer-sample/index.html')
    const vsRaw = viewerSampleHtmlContent ?? (fs.existsSync(vsPath) ? fs.readFileSync(vsPath, 'utf-8') : '')
    if (!vsRaw || !hasRealRobotsNoindexMeta(vsRaw)) {
      errs.push('[ERR_VIEWER_NOINDEX] viewer-sample/index.html 缺少真实的 <meta name="robots" content="noindex"> 元素')
    }

    if (checkDistFiles) {
      const walkHtml = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name)
          if (ent.isDirectory()) walkHtml(full)
          else if (ent.name.endsWith('.html')) {
            if (fs.readFileSync(full, 'utf-8').includes('脚腕')) {
              errs.push(`[ERR_JIAOWAN_LEAK] 页面外露「脚腕」：${path.relative(distDir, full)}`)
            }
          }
        }
      }
      walkHtml(distDir)
    }
  }

  return {
    ok: errs.length === 0,
    errs,
    stats: {
      entries: shortKeys.length,
      primaryAnchorChecks,
      subAnchorChecks,
      totalAnchorChecks: primaryAnchorChecks + subAnchorChecks,
      uniquePageAnchorPairs: uniquePageAnchorPairs.size,
      rawBytes: rawChunkBytes.length,
      gzip9Bytes: gz9.length,
      suffixReport,
    },
  }
}

function findHeadlessBrowserBinary() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN
  const candidates = []
  if (process.platform === 'darwin') {
    // 本机 macOS 仅使用 Playwright 缓存的无头 chrome-headless-shell，不调用系统桌面 Google Chrome.app
    const pwCache = path.join(os.homedir(), 'Library/Caches/ms-playwright')
    if (fs.existsSync(pwCache)) {
      for (const sub of fs.readdirSync(pwCache).sort().reverse()) {
        for (const rel of [
          'chrome-headless-shell-mac-arm64/chrome-headless-shell',
          'chrome-headless-shell-mac-x64/chrome-headless-shell',
        ]) {
          candidates.push(path.join(pwCache, sub, rel))
        }
      }
    }
  } else {
    const linuxPwCache = path.join(os.homedir(), '.cache/ms-playwright')
    if (fs.existsSync(linuxPwCache)) {
      for (const sub of fs.readdirSync(linuxPwCache).sort().reverse()) {
        for (const rel of [
          'chrome-headless-shell-linux64/chrome-headless-shell',
          'chrome-linux/chrome',
        ]) {
          candidates.push(path.join(linuxPwCache, sub, rel))
        }
      }
    }
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium-browser',
      '/usr/bin/chromium',
    )
  }
  return candidates.find((p) => fs.existsSync(p)) ?? null
}

function startStaticDistServer(distDir) {
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.woff2': 'font/woff2',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.webp': 'image/webp',
  }
  const server = http.createServer((req, res) => {
    const rawUrl = (req.url ?? '/').split('?')[0]
    if (!rawUrl.startsWith(BASE)) {
      res.writeHead(404); res.end('Not Found'); return
    }
    const rel = decodeURIComponent(rawUrl.slice(BASE.length))
    let filePath = path.join(distDir, rel)
    if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
      filePath = path.join(filePath, 'index.html')
    } else if (!fs.existsSync(filePath) && fs.existsSync(filePath + '.html')) {
      filePath = filePath + '.html'
    }
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404); res.end('Not Found'); return
    }
    const ext = path.extname(filePath).toLowerCase()
    res.writeHead(200, { 'Content-Type': mime[ext] ?? 'application/octet-stream' })
    fs.createReadStream(filePath).pipe(res)
  })
  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({ server, port: addr.port })
    })
  })
}

// 用零外部依赖的原生 WebSocket + CDP 打开真实生产预览页做端到端搜索框实测
export async function runProductionBrowserSmokeTest(distDir) {
  const errs = []
  const chromeBin = findHeadlessBrowserBinary()
  if (!chromeBin) {
    errs.push('[ERR_NO_BROWSER] 未找到无头 Chromium/Chrome 可执行文件，无法执行发布前浏览器冒烟测试')
    return { errs, browserLabel: '' }
  }

  const { server, port } = await startStaticDistServer(distDir)
  const homeUrl = `http://127.0.0.1:${port}${BASE}`
  const userDataDir = fs.mkdtempSync(path.join(ROOT, '.vitepress/.tmp-cdp-'))
  const proc = spawn(
    chromeBin,
    [
      '--headless',
      '--no-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )

  let browserClient = null
  let browserWs = null
  let pageWs = null
  let browserLabel = chromeBin
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let stderr = ''
      const timer = setTimeout(() => reject(new Error(`CDP 启动超时: ${stderr}`)), 30000)
      proc.stderr.on('data', (d) => {
        stderr += d.toString()
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (m) {
          clearTimeout(timer)
          resolve(m[1])
        }
      })
      proc.on('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`浏览器进程提前退出 (${code}): ${stderr}`))
      })
    })

    const makeRpc = async (url, connectTimeoutMs = 10000) => {
      const ws = new WebSocket(url)
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          try { ws.close() } catch {}
          reject(new Error(`CDP WebSocket 握手超时 (${connectTimeoutMs}ms): ${url}`))
        }, connectTimeoutMs)
        ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
        ws.addEventListener('error', (ev) => {
          clearTimeout(timer)
          reject(new Error(`CDP WebSocket 连接失败: ${ev?.message ?? url}`))
        }, { once: true })
      })
      let nextId = 1
      let closedReason = ''
      const pending = new Map()
      const rejectAllPending = (reason) => {
        closedReason = closedReason || reason
        for (const [id, entry] of pending.entries()) {
          clearTimeout(entry.timer)
          pending.delete(id)
          entry.reject(new Error(closedReason))
        }
      }
      ws.addEventListener('close', () => rejectAllPending(`CDP WebSocket 已断开: ${url}`))
      ws.addEventListener('error', (ev) => rejectAllPending(`CDP WebSocket 异常断开: ${ev?.message ?? url}`))
      ws.addEventListener('message', (ev) => {
        let msg
        try { msg = JSON.parse(String(ev.data)) } catch { return }
        if (msg.id && pending.has(msg.id)) {
          const entry = pending.get(msg.id)
          clearTimeout(entry.timer)
          pending.delete(msg.id)
          if (msg.error) entry.reject(new Error(`CDP ${entry.method} 报错: ${msg.error.message}`))
          else entry.resolve(msg.result)
        }
      })
      const send = (method, params = {}, rpcTimeoutMs = 20000) =>
        new Promise((resolve, reject) => {
          if (closedReason || ws.readyState !== WebSocket.OPEN) {
            return reject(new Error(closedReason || `CDP WebSocket 未处于打开状态 (${method})`))
          }
          const id = nextId++
          const timer = setTimeout(() => {
            pending.delete(id)
            reject(new Error(`CDP RPC 超时 (${rpcTimeoutMs}ms): ${method}`))
          }, rpcTimeoutMs)
          pending.set(id, { method, timer, resolve, reject })
          ws.send(JSON.stringify({ id, method, params }))
        })
      return { ws, send }
    }

    browserClient = await makeRpc(wsUrl)
    browserWs = browserClient.ws
    const verInfo = await browserClient.send('Browser.getVersion', {}, 8000)
    browserLabel = `${chromeBin} (${verInfo?.product ?? 'unknown'})`
    console.log(`浏览器门禁环境：${browserLabel}`)

    // 只传 { url }，不带 width/height（兼容 Linux 完整版 Chrome 无头模式在已有窗口中建页）
    const { targetId } = await browserClient.send('Target.createTarget', { url: homeUrl })
    const hostPort = wsUrl.match(/^ws:\/\/([^/]+)\//)[1]
    const pageClient = await makeRpc(`ws://${hostPort}/devtools/page/${targetId}`)
    pageWs = pageClient.ws
    await pageClient.send('Page.enable')
    await pageClient.send('Runtime.enable')
    await pageClient.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    })

    const evalJs = async (expression) => {
      const res = await pageClient.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      }, 25000)
      if (res.exceptionDetails) {
        throw new Error(`页面脚本异常: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description ?? ''}`)
      }
      return res.result?.value
    }

    const waitHomeHydrated = () =>
      evalJs(`new Promise((resolve, reject) => {
        const t0 = Date.now();
        const tick = () => {
          const hydrated = document.readyState === 'complete'
            && Boolean(document.querySelector('#app')?.__vue_app__)
            && Boolean(document.querySelector('.home-search'))
            && Boolean(document.querySelector('.VPNavBarSearch button, #local-search button'));
          if (hydrated) return resolve(true);
          if (Date.now() - t0 > 12000) return reject(new Error('首页 Vue 水合或搜索按钮挂载超时'));
          setTimeout(tick, 50);
        };
        tick();
      })`)

    const resetToHome = async () => {
      await pageClient.send('Page.navigate', { url: homeUrl })
      await waitHomeHydrated()
    }

    await waitHomeHydrated()

    const runQueryAndClick = async (query, expectedLandingTail) => {
      return await evalJs(`(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        if (!document.querySelector('.VPLocalSearchBox')) {
          const trigger = document.querySelector('.VPNavBarSearch button, #local-search button') || document.querySelector('.home-search');
          trigger.click();
          await new Promise((res, rej) => {
            const t0 = Date.now();
            let retried = false;
            const waitInput = () => {
              if (document.querySelector('.VPLocalSearchBox input#localsearch-input')) return res();
              if (!retried && Date.now() - t0 > 600) {
                retried = true;
                (document.querySelector('.VPNavBarSearch button, #local-search button') || document.querySelector('.home-search'))?.click();
              }
              if (Date.now() - t0 > 8000) return rej(new Error('搜索框未打开'));
              setTimeout(waitInput, 40);
            };
            waitInput();
          });
        } else {
          const clearBtn = document.querySelector('.VPLocalSearchBox button.clear-button:not([disabled])');
          if (clearBtn) {
            clearBtn.click();
            await new Promise((res) => {
              const t0 = Date.now();
              const waitClear = () => {
                if (!document.querySelector('.VPLocalSearchBox a.result') || Date.now() - t0 > 3000) return res();
                setTimeout(waitClear, 30);
              };
              waitClear();
            });
          }
        }
        const input = document.querySelector('.VPLocalSearchBox input#localsearch-input');
        setter.call(input, ${JSON.stringify(query)});
        input.dispatchEvent(new Event('input', { bubbles: true }));

        await new Promise((res, rej) => {
          const t0 = Date.now();
          const waitRes = () => {
            const first = document.querySelector('.VPLocalSearchBox a.result');
            if (first) return res();
            if (Date.now() - t0 > 10000) return rej(new Error('查询超时无结果: ' + ${JSON.stringify(query)}));
            setTimeout(waitRes, 60);
          };
          waitRes();
        });

        const toggleBtn = document.querySelector('.VPLocalSearchBox button.toggle-layout-button');
        if (toggleBtn && !toggleBtn.classList.contains('detailed-list')) {
          toggleBtn.click();
        }
        await new Promise((res) => {
          const t0 = Date.now();
          const waitEx = () => {
            const ex = document.querySelector('.VPLocalSearchBox a.result .excerpt');
            if (ex && ex.textContent && ex.textContent.trim().length > 0) return res();
            if (Date.now() - t0 > 5000) return res();
            setTimeout(waitEx, 50);
          };
          waitEx();
        });

        const first = document.querySelector('.VPLocalSearchBox a.result');
        const href = decodeURIComponent(first.getAttribute('href') || '');
        const titleText = (first.querySelector('.titles')?.textContent || '').replace(/\\s+/g, ' ').trim();
        const excerptFull = (first.querySelector('.excerpt')?.textContent || '').replace(/\\s+/g, ' ').trim();

        const targetTail = ${JSON.stringify(expectedLandingTail)};
        const expectHash = targetTail.includes('#') ? targetTail.split('#')[1] : '';
        const expectMatchPossible = href.endsWith(targetTail);
        first.click();
        await new Promise((res) => {
          const t0 = Date.now();
          const waitNav = () => {
            const cur = decodeURIComponent(window.location.pathname + window.location.hash);
            const modalClosed = !document.querySelector('.VPLocalSearchBox');
            const targetElReady = !expectHash || Boolean(document.getElementById(expectHash));
            if (modalClosed && cur.endsWith(targetTail) && targetElReady) return res();
            if (!expectMatchPossible && modalClosed && cur === href) return res();
            if (Date.now() - t0 > 5000) return res();
            setTimeout(waitNav, 30);
          };
          waitNav();
        });
        const landedUrl = decodeURIComponent(window.location.pathname + window.location.hash);
        const targetExists = !expectHash || Boolean(document.getElementById(expectHash));
        return { href, titleText, excerptFull, landedUrl, targetExists };
      })()`)
    }

    // 1. R06 就医信号：链接、摘要与实际点击后 URL hash + 目标元素
    const r06 = await runQueryAndClick('手指发麻该去医院的信号', '/问题/R06_手指发麻#该去医院的信号')
    if (!r06.href.endsWith('/问题/R06_手指发麻#该去医院的信号') || !r06.landedUrl.endsWith('/问题/R06_手指发麻#该去医院的信号') || !r06.targetExists || !r06.excerptFull) {
      errs.push(`[ERR_BROWSER_COMPONENT] 浏览器实测 R06 就医小节直达失效：href=${r06.href}, landed=${r06.landedUrl}, target=${r06.targetExists}, excerptLen=${r06.excerptFull.length}`)
    }

    // 2. R14 自查（实际点击并等待目标 hash）
    await resetToHome()
    const r14Check = await runQueryAndClick('跑步后膝盖外侧疼怎么查', '/问题/R14_跑步后膝盖外侧疼#自己怎么查')
    if (!r14Check.href.endsWith('/问题/R14_跑步后膝盖外侧疼#自己怎么查') || !r14Check.landedUrl.endsWith('/问题/R14_跑步后膝盖外侧疼#自己怎么查') || !r14Check.targetExists || !r14Check.excerptFull.includes('Noble')) {
      errs.push(`[ERR_BROWSER_COMPONENT] 浏览器实测 R14 自查直达或摘要异常：href=${r14Check.href}, landed=${r14Check.landedUrl}`)
    }

    // 3. R14 练法（实际点击并验证「怎么练」直达 #练法 且保留两个三级子栏目摘要）
    await resetToHome()
    const r14Train = await runQueryAndClick('跑步后膝盖外侧疼怎么练', '/问题/R14_跑步后膝盖外侧疼#练法')
    if (!r14Train.href.endsWith('/问题/R14_跑步后膝盖外侧疼#练法') || !r14Train.landedUrl.endsWith('/问题/R14_跑步后膝盖外侧疼#练法') || !r14Train.targetExists || !r14Train.excerptFull.includes('研究怎么说') || !r14Train.excerptFull.includes('我们的做法')) {
      errs.push(`[ERR_BROWSER_TRAIN] 浏览器实测 R14 怎么练直达或三级子栏目摘要缺失：href=${r14Train.href}, landed=${r14Train.landedUrl}, excerptLen=${r14Train.excerptFull.length}`)
    }

    // 4. R14 多久能看到变化（实际点击并验证摘要严格截断，不越界包含「该去医院的信号」与「出处」）
    await resetToHome()
    const r14Dur = await runQueryAndClick('跑步后膝盖外侧疼多久能看到变化', '/问题/R14_跑步后膝盖外侧疼#多久能看到变化')
    if (
      !r14Dur.href.endsWith('/问题/R14_跑步后膝盖外侧疼#多久能看到变化') ||
      !r14Dur.landedUrl.endsWith('/问题/R14_跑步后膝盖外侧疼#多久能看到变化') ||
      !r14Dur.targetExists ||
      !r14Dur.excerptFull ||
      r14Dur.excerptFull.includes('该去医院的信号') ||
      r14Dur.excerptFull.includes('PMID')
    ) {
      errs.push(`[ERR_BROWSER_EXCERPT_OVERFLOW] 浏览器实测 R14 多久能看到变化直达或摘要越界：href=${r14Dur.href}, landed=${r14Dur.landedUrl}, len=${r14Dur.excerptFull.length}`)
    }

    // 5. 股二头肌在哪里（实际点击验证不跳到 3-1 上臂前侧，且落点为 6-2#在哪里）
    await resetToHome()
    const bfWhere = await runQueryAndClick('股二头肌在哪里', '/肌群/6-2_腘绳肌#在哪里')
    if (
      !bfWhere.href.endsWith('/肌群/6-2_腘绳肌#在哪里') ||
      !bfWhere.landedUrl.endsWith('/肌群/6-2_腘绳肌#在哪里') ||
      !bfWhere.targetExists ||
      bfWhere.excerptFull.startsWith('上臂前面') ||
      !bfWhere.excerptFull.includes('腘绳肌')
    ) {
      errs.push(`[ERR_BROWSER_MUSCLE_SECTION] 浏览器实测「股二头肌在哪里」排序或摘要错误：href=${bfWhere.href}, landed=${bfWhere.landedUrl}, excerpt=${bfWhere.excerptFull.slice(0, 40)}`)
    }

    // 6. 股二头肌怎么锻炼（验证共用栏目词表在前端生效，首条及点击均落到 6-2 腘绳肌，不跳到 3-1）
    await resetToHome()
    const bfExercise = await runQueryAndClick('股二头肌怎么锻炼', '/肌群/6-2_腘绳肌#在哪里')
    if (!bfExercise.href.includes('/肌群/6-2_腘绳肌') || !bfExercise.landedUrl.includes('/肌群/6-2_腘绳肌')) {
      errs.push(`[ERR_BROWSER_MUSCLE_SECTION] 浏览器实测「股二头肌怎么锻炼」首条错误：href=${bfExercise.href}, landed=${bfExercise.landedUrl}`)
    }
  } finally {
    if (browserClient && proc.exitCode === null) {
      try { await browserClient.send('Browser.close', {}, 3000) } catch {}
    }
    try { pageWs?.close() } catch {}
    try { browserWs?.close() } catch {}
    if (proc.exitCode === null) {
      await new Promise((resolve) => {
        const termTimer = setTimeout(() => {
          if (proc.exitCode === null) {
            try { proc.kill('SIGTERM') } catch {}
          }
        }, 2000)
        const giveUpTimer = setTimeout(() => {
          clearTimeout(termTimer)
          resolve()
        }, 5000)
        proc.once('exit', () => {
          clearTimeout(termTimer)
          clearTimeout(giveUpTimer)
          resolve()
        })
      })
    }
    server.close()
    try { fs.rmSync(userDataDir, { recursive: true, force: true }) } catch {}
  }

  return { errs, browserLabel }
}

// 故障模拟三种明确结果与退出码（漏检与异常均非 0、且与命中的退出码严格区分）：
// - 命中（HIT）：退出码 1（门禁按预期拦截指定错误码）
// - 漏检（MISS）：退出码 2（未拦截到预期错误码，不能算通过）
// - 异常（ERROR）：退出码 3（未知反例名或构造/执行期抛出异常，不能算通过）
const EXIT_FAULT_HIT = 1
const EXIT_FAULT_MISS = 2
const EXIT_FAULT_ERROR = 3

const FAULT_EXPECTED_CODES = {
  'empty-index': ['[ERR_ENTRY_COUNT]'],
  'broken-separator': ['[ERR_EMPTY_ALIAS]'],
  'missing-subsection-class': ['[ERR_SUBSECTION_MISSING]'],
  'sitemap-dup-and-commented-noindex': ['[ERR_SITEMAP_DUP]', '[ERR_VIEWER_NOINDEX]'],
  'broken-component-alias': ['[ERR_BROWSER_COMPONENT]'],
  'upstream-sha-drift': ['[ERR_UPSTREAM_DRIFT]'],
}

async function evaluateFaultSimulation(faultName, { jsonStr, rawChunkBytes, expectedEntries, miniSearchConfig }) {
  const reqCodes = FAULT_EXPECTED_CODES[faultName]
  if (!reqCodes) {
    return { outcome: 'ERROR', reqCodes: [], matched: [], errs: [], errorMsg: `未知故障反例名称：${faultName}` }
  }

  try {
    let errs = []
    if (faultName === 'empty-index') {
      const emptyMs = new MiniSearch({
        fields: ['exact', 'title', 'titles', 'alias', 'text'],
        storeFields: ['title', 'titles', 'sections'],
        ...(miniSearchConfig?.options ?? {}),
      })
      const emptyJson = JSON.stringify(emptyMs)
      errs = validateIndexAndStaticOutputs({
        jsonStr: emptyJson,
        rawChunkBytes: Buffer.from(emptyJson),
        expectedEntries,
        miniSearchConfig,
        distDir: DIST,
        checkDistFiles: false,
      }).errs
    } else if (faultName === 'broken-separator') {
      const brokenMs = new MiniSearch({
        fields: ['exact', 'title', 'titles', 'alias', 'text'],
        storeFields: ['title', 'titles', 'sections'],
        ...(miniSearchConfig?.options ?? {}),
      })
      for (const [, info] of expectedEntries.entries()) {
        const rawMd = fs.readFileSync(path.join(ROOT, info.file), 'utf-8')
        brokenMs.add({
          id: `${BASE}${info.relNoExt}#h1`,
          title: info.title,
          titles: [],
          text: `SCM 胸鎖乳突筋 ${rawMd}`,
        })
      }
      const brokenJson = JSON.stringify(brokenMs)
      errs = validateIndexAndStaticOutputs({
        jsonStr: brokenJson,
        rawChunkBytes: Buffer.from(brokenJson),
        expectedEntries,
        miniSearchConfig,
        distDir: DIST,
        checkDistFiles: false,
      }).errs
    } else if (faultName === 'missing-subsection-class') {
      const cloned = JSON.parse(jsonStr)
      for (const sk of Object.keys(cloned.storedFields ?? {})) {
        const secs = cloned.storedFields[sk].sections ?? []
        cloned.storedFields[sk].sections = secs.filter((s) => s?.[0] !== '多久能看到变化')
      }
      const mutatedJson = JSON.stringify(cloned)
      errs = validateIndexAndStaticOutputs({
        jsonStr: mutatedJson,
        rawChunkBytes: Buffer.from(mutatedJson),
        expectedEntries,
        miniSearchConfig,
        distDir: DIST,
        checkDistFiles: true,
      }).errs
    } else if (faultName === 'sitemap-dup-and-commented-noindex') {
      const origSm = fs.readFileSync(path.join(DIST, 'sitemap.xml'), 'utf-8')
      const locs = [...origSm.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1])
      const mutatedSm = origSm.replace(`<loc>${locs[locs.length - 1]}</loc>`, `<loc>${locs[0]}</loc>`)
      const origVs = fs.readFileSync(path.join(DIST, 'viewer-sample/index.html'), 'utf-8')
      // 同时验证：换成同字 HTML 注释 + 伪属性 data-name/data-content 均不能通过真实 noindex 检查
      const mutatedVs = origVs.replace(
        '<meta name="robots" content="noindex">',
        '<!-- <meta name="robots" content="noindex"> --><meta data-name="robots" data-content="noindex">',
      )
      errs = validateIndexAndStaticOutputs({
        jsonStr,
        rawChunkBytes,
        expectedEntries,
        miniSearchConfig,
        distDir: DIST,
        sitemapXmlContent: mutatedSm,
        viewerSampleHtmlContent: mutatedVs,
        checkDistFiles: false,
      }).errs
    } else if (faultName === 'broken-component-alias') {
      const tmpDist = fs.mkdtempSync(path.join(ROOT, '.vitepress/.tmp-dist-fault-'))
      fs.cpSync(DIST, tmpDist, { recursive: true })
      try {
        const chunksDir = path.join(tmpDist, 'assets/chunks')
        let patched = 0
        for (const f of fs.readdirSync(chunksDir)) {
          if (f.includes('LocalSearchBox')) {
            const p = path.join(chunksDir, f)
            const code = fs.readFileSync(p, 'utf-8')
            const degraded = code.replace(/\.sections\b/g, '.__disabled_sections')
            if (degraded !== code) {
              fs.writeFileSync(p, degraded)
              patched++
            }
          }
        }
        if (patched === 0) {
          throw new Error('broken-component-alias 故障构造失败：未在 LocalSearchBox chunk 中替换到 .sections')
        }
        errs = (await runProductionBrowserSmokeTest(tmpDist)).errs
      } finally {
        fs.rmSync(tmpDist, { recursive: true, force: true })
      }
    } else if (faultName === 'upstream-sha-drift') {
      errs = checkUpstreamSearchComponentBaseline({ expectedSha256: '0'.repeat(64) })
    }

    const missingCodes = reqCodes.filter((code) => !errs.some((e) => e.includes(code)))
    if (missingCodes.length > 0) {
      return {
        outcome: 'MISS',
        reqCodes,
        matched: [],
        errs,
        errorMsg: `未命中预期错误码 ${missingCodes.join(', ')}`,
      }
    }
    const matched = reqCodes.map((code) => errs.find((e) => e.includes(code)))
    return { outcome: 'HIT', reqCodes, matched, errs, errorMsg: '' }
  } catch (err) {
    return {
      outcome: 'ERROR',
      reqCodes,
      matched: [],
      errs: [],
      errorMsg: err instanceof Error ? err.message : String(err),
    }
  }
}

async function runSingleFaultSimulation(faultName, ctx) {
  const res = await evaluateFaultSimulation(faultName, ctx)
  if (res.outcome === 'HIT') {
    console.error(
      `[反例结果=命中] [预期拦截成功 · ${faultName}] 命中 ${res.reqCodes.join(' + ')}（共拦截 ${res.errs.length} 项）：${res.matched[0]}`,
    )
    process.exit(EXIT_FAULT_HIT)
  }
  if (res.outcome === 'MISS') {
    console.error(
      `[反例结果=漏检] 反例「${faultName}」${res.errorMsg}；实际捕获：${JSON.stringify(res.errs.slice(0, 5))}`,
    )
    process.exit(EXIT_FAULT_MISS)
  }
  console.error(`[反例结果=异常] 反例「${faultName}」执行异常：${res.errorMsg}`)
  process.exit(EXIT_FAULT_ERROR)
}

async function runAllFaultVerifications(ctx) {
  let allHit = true
  for (const faultName of Object.keys(FAULT_EXPECTED_CODES)) {
    const res = await evaluateFaultSimulation(faultName, ctx)
    if (res.outcome === 'HIT') {
      console.log(`[反例结果=命中] ${faultName} -> ${res.reqCodes.join(' + ')}（共 ${res.errs.length} 项）`)
    } else if (res.outcome === 'MISS') {
      allHit = false
      console.error(`[反例结果=漏检] ${faultName} -> ${res.errorMsg}`)
    } else {
      allHit = false
      console.error(`[反例结果=异常] ${faultName} -> ${res.errorMsg}`)
    }
  }
  if (!allHit) {
    console.error('故障反例批量自检未通过：存在漏检或异常项')
    process.exit(1)
  }
  console.log(`✓ 全部 ${Object.keys(FAULT_EXPECTED_CODES).length} 项故障反例均精确命中预期错误码（零漏检、零异常）`)
}

async function main() {
  const baselineErrs = checkUpstreamSearchComponentBaseline()
  const siteConfig = await resolveConfig(ROOT)
  const miniSearchConfig = siteConfig.site.themeConfig?.search?.options?.miniSearch
  const expectedEntries = collectExpectedEntries()

  const chunksDir = path.join(DIST, 'assets/chunks')
  const idxFile = fs.existsSync(chunksDir)
    ? fs.readdirSync(chunksDir).find((x) => x.startsWith('@localSearchIndexroot.'))
    : undefined
  if (!idxFile) {
    console.error('[ERR_INDEX_MISSING] 未找到 @localSearchIndexroot.*.js')
    process.exit(1)
  }
  const idxPath = path.join(chunksDir, idxFile)
  const rawChunkBytes = fs.readFileSync(idxPath)
  const mod = await import(idxPath)
  const jsonStr = mod.default

  const faultArg = process.argv.find((a) => a.startsWith('--simulate-fault='))?.split('=')[1]
  if (faultArg) {
    await runSingleFaultSimulation(faultArg, { jsonStr, rawChunkBytes, expectedEntries, miniSearchConfig })
    return
  }
  if (process.argv.includes('--verify-faults')) {
    await runAllFaultVerifications({ jsonStr, rawChunkBytes, expectedEntries, miniSearchConfig })
    return
  }

  const staticRes = validateIndexAndStaticOutputs({
    jsonStr,
    rawChunkBytes,
    expectedEntries,
    miniSearchConfig,
    distDir: DIST,
    checkDistFiles: true,
  })

  // 跳转构建的每一页都会立刻跳走，浏览器实测没有意义；跳转本身由 tools/check-redirect.mjs 验
  const skipBrowser = process.argv.includes('--skip-browser') || Boolean(REDIRECT_ROOT)
  // 浏览器实测偶尔会因为 CI 机器慢而没跑成（浏览器启动超时、页面跳转瞬间取值失败），这类情况自动再跑一次；
  // 两次都不过才算失败。页面本身的断言不通过不属于这一类，第二次照样会报出来
  const smokeOnce = async () => {
    try { return await runProductionBrowserSmokeTest(DIST) } catch (e) { return { errs: [`[ERR_BROWSER_INFRA] ${e?.message ?? e}`], browserLabel: '' } }
  }
  let browserRes = skipBrowser ? { errs: [], browserLabel: '' } : await smokeOnce()
  if (!skipBrowser && browserRes.errs.length) {
    console.warn(`浏览器实测第一次没过，重跑一次：${browserRes.errs[0].slice(0, 160)}`)
    browserRes = await smokeOnce()
  }
  const allErrs = [...baselineErrs, ...staticRes.errs, ...browserRes.errs]

  if (allErrs.length > 0) {
    console.error(`搜索索引与站点门禁未通过（共 ${allErrs.length} 项）：\n- ` + allErrs.join('\n- '))
    process.exit(1)
  }

  const browserSummary = !skipBrowser ? '浏览器实测通过'
    : REDIRECT_ROOT ? `跳转构建（→ ${REDIRECT_ROOT}），已跳过浏览器实测` : '已跳过浏览器实测（--skip-browser）'
  console.log(
    `✓ 搜索索引与站点门禁通过：${staticRes.stats.entries} 篇主索引，去重后 ${staticRes.stats.uniquePageAnchorPairs} 个页面+锚点组合（检查 ${staticRes.stats.totalAnchorChecks} 次：默认落点 ${staticRes.stats.primaryAnchorChecks} + 二三级小节 ${staticRes.stats.subAnchorChecks}），46×7 栏目直达 ${JSON.stringify(staticRes.stats.suffixReport)}，gzip-9 ${(staticRes.stats.gzip9Bytes / 1024).toFixed(1)} KiB（${staticRes.stats.gzip9Bytes} B < ${MAX_GZIP9_BYTES} B），${browserSummary}`,
  )
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
