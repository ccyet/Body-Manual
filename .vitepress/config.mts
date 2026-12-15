import { defineConfig } from 'vitepress'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import matter from 'gray-matter'
import { TRAILING_SECTION_PHRASE_RE_SOURCE, TRAIN_INTENT_RE_SOURCE } from './theme/search-section.mjs'
import {
  SITE_BASE, CANONICAL_ROOT, REDIRECT_ROOT, ICP_NUMBER, GONGAN_NUMBER, GONGAN_CODE, canonicalUrl,
} from './site-env.mjs'
import { writeDeployFiles, injectRedirects } from './deploy.mjs'

const ROOT = path.resolve(__dirname, '..')
const REPO = 'https://github.com/ccyet/body-asymmetry-guide'
// 站点路径和网址由环境变量决定，不设时是 GitHub Pages 的 /body-asymmetry-guide/（见 site-env.mjs）
const BASE = SITE_BASE

// 构建前校验已安装 VitePress 版本与上游搜索框原组件 SHA-256，版本升级或上游变动时立即拦截并提示人工复核
{
  const EXPECTED_VP_VERSION = '1.6.4'
  const EXPECTED_SEARCH_BOX_SHA256 = 'c283e098ce625c7e3543cabad9ea97c5f1659b2817f07d90ad87940dddbbf522'
  const vpPkgPath = path.join(ROOT, 'node_modules/vitepress/package.json')
  const upstreamBoxPath = path.join(ROOT, 'node_modules/vitepress/dist/client/theme-default/components/VPLocalSearchBox.vue')
  const localBoxPath = path.join(__dirname, 'theme/LocalSearchBox.vue')
  const mitLicensePath = path.join(ROOT, 'public/VitePress-MIT-LICENSE.txt')
  if (!fs.existsSync(vpPkgPath) || !fs.existsSync(upstreamBoxPath)) {
    throw new Error(`搜索框基线校验失败：未找到上游文件 ${upstreamBoxPath}（本地改写组件位于 ${localBoxPath}）`)
  }
  const vpVersion = String(JSON.parse(fs.readFileSync(vpPkgPath, 'utf-8')).version ?? '')
  const actualSha = crypto.createHash('sha256').update(fs.readFileSync(upstreamBoxPath)).digest('hex')
  if (vpVersion !== EXPECTED_VP_VERSION || actualSha !== EXPECTED_SEARCH_BOX_SHA256) {
    throw new Error(
      `搜索框上游基线变化（期望 VitePress ${EXPECTED_VP_VERSION} / SHA-256 ${EXPECTED_SEARCH_BOX_SHA256}，实际 ${vpVersion} / ${actualSha}）。` +
      `请人工比对上游 ${upstreamBoxPath} 与本地 ${localBoxPath} 的差异后再更新基准散列。`,
    )
  }
  if (!fs.existsSync(mitLicensePath)) {
    throw new Error(`缺少随站点分发的 VitePress MIT 许可文件：${mitLicensePath}`)
  }
}

// ───────────── 条目表：侧栏、信息条、短链、校验共用 ─────────────

type Entry = {
  id: string; title: string; formal: string; link: string; file: string; category?: string
  relMuscles: string[]; relProblems: string[]
}

function readDir(dir: string): Entry[] {
  return fs.readdirSync(path.join(ROOT, dir))
    .filter((f) => f.endsWith('.md'))
    .map((f) => {
      const fm = matter(fs.readFileSync(path.join(ROOT, dir, f), 'utf-8')).data
      return {
        id: String(fm.id ?? f.split('_')[0]),
        title: String(fm.title ?? f),
        formal: String(fm.formal_name ?? ''),
        category: fm.category,
        relMuscles: (fm.related_muscles ?? []).map(String),
        relProblems: (fm.related_problems ?? []).map(String),
        file: `${dir}/${f}`,
        link: `/${dir}/${f.replace(/\.md$/, '')}`,
      }
    })
}

// 卡片编号 1-1 / 2-10 按数字排；问题 F01 / P08 按字母再数字排
const byId = (a: Entry, b: Entry) => a.id.localeCompare(b.id, 'en', { numeric: true })

const problems = readDir('问题').sort(byId)
const muscles = readDir('肌群').sort(byId)
const books = readDir('延伸阅读').sort(byId)
const all = [...problems, ...muscles, ...books]

const PROBLEM_GROUPS = ['体态', '功能', '康复']
const REGIONS = ['头颈', '肩和肩胛骨', '手臂', '躯干', '髋和臀', '大腿', '小腿和脚']

type SynonymEntry = { zh: string[]; en: string[]; ja: string[] }
const SYNONYMS: Record<string, SynonymEntry> = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'search-synonyms.json'), 'utf-8'),
)

// 构建期校验：编号重复、未知分组、悬空关联、索引页漏收，都直接报出文件名
{
  const errs: string[] = []
  const seen = new Map<string, string>()
  for (const e of all) {
    if (seen.has(e.id)) errs.push(`编号重复 ${e.id}：${seen.get(e.id)} 和 ${e.file}`)
    seen.set(e.id, e.file)
  }
  // 编号格式：问题 P01 / F01 / R01，肌群 1-1（区号 1–7），书 B01；编号还用作短链文件名，只允许这几种 ASCII 形式
  const ID_RE = { 问题: /^[PFR]\d{2}$/, 肌群: new RegExp(`^[1-${REGIONS.length}]-\\d{1,2}$`), 延伸阅读: /^B\d{2}$/ }
  for (const [dir, list] of [['问题', problems], ['肌群', muscles], ['延伸阅读', books]] as const) {
    for (const e of list) if (!ID_RE[dir].test(e.id)) errs.push(`编号格式不对「${e.id}」：${e.file}`)
  }
  for (const p of problems) if (!PROBLEM_GROUPS.includes(p.category ?? '')) errs.push(`未知 category「${p.category}」：${p.file}`)
  const mIds = new Set(muscles.map((m) => m.id))
  const pIds = new Set(problems.map((p) => p.id))
  for (const e of all) {
    for (const r of e.relMuscles) if (!mIds.has(r)) errs.push(`related_muscles 里的 ${r} 不是肌群卡片：${e.file}`)
    for (const r of e.relProblems) if (!pIds.has(r)) errs.push(`related_problems 里的 ${r} 不是问题条目：${e.file}`)
  }
  const idxP = fs.readFileSync(path.join(ROOT, '索引_按问题.md'), 'utf-8')
  const idxM = fs.readFileSync(path.join(ROOT, '索引_按部位.md'), 'utf-8')
  for (const p of problems) if (!idxP.includes(`](${p.file})`)) errs.push(`按问题索引漏收：${p.file}`)
  for (const m of muscles) if (!idxM.includes(`](${m.file})`)) errs.push(`按部位索引漏收：${m.file}`)
  for (const e of all) {
    const rec = SYNONYMS[e.id]
    if (!rec || typeof rec !== 'object') {
      errs.push(`search-synonyms.json 漏收：${e.id}（${e.file}）`)
      continue
    }
    for (const lang of ['zh', 'en', 'ja'] as const) {
      const arr = rec[lang]
      if (!Array.isArray(arr) || !arr.every((s) => typeof s === 'string' && s.trim().length > 0)) {
        errs.push(`search-synonyms.json 的 ${e.id}.${lang} 必须是字符串数组（允许空数组）：${e.file}`)
      }
    }
    const mergedCount = (e.formal ? 1 : 0) + (rec.zh?.length ?? 0) + (rec.en?.length ?? 0) + (rec.ja?.length ?? 0)
    if (mergedCount === 0) errs.push(`search-synonyms.json 的 ${e.id} 规范名与三语同义词全部为空：${e.file}`)
  }
  for (const k of Object.keys(SYNONYMS)) if (!seen.has(k)) errs.push(`search-synonyms.json 存在未知编号：${k}`)
  if (errs.length) throw new Error('条目校验没通过：\n' + errs.join('\n'))
}

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// 肌群名称全站只用一种写法：「通俗说法 · 学名」。括号里的细分肌束只留在卡片正文，不带进侧栏和标签
const formalCore = (f: string) => f.replace(/（[^）]*）/g, '').trim()
const muscleText = (m: Entry) => (m.formal && m.formal !== m.title ? `${m.title} · ${formalCore(m.formal)}` : m.title)

// 搜索结果展示标题：用中点连接通俗标题与中文规范名，去掉括号里的纯英文注记和重复前缀，避免双层括号
function formatSearchTitle(title: string, formal: string): string {
  if (!formal || !title || formal === title) return title
  let cf = formal.replace(/（[A-Za-z0-9\s,\-/']+）/g, '').trim()
  const lead = title.split('、')[0]
  if (cf.startsWith(lead + ' / ')) cf = cf.slice(lead.length + 3).trim()
  else if (cf.startsWith(lead + '、')) cf = cf.slice(lead.length + 1).trim()
  if (!cf || cf === title || title.startsWith(cf + '、')) return title
  return `${title} · ${cf}`
}

const sidebar = [
  { text: '从这里开始', items: [
    { text: '首页', link: '/' },
    { text: '按问题查', link: '/索引_按问题' },
    { text: '按部位查', link: '/索引_按部位' },
    { text: '阅读说明', link: '/阅读说明' },
    { text: '隐私说明', link: '/隐私说明' },
  ] },
  ...PROBLEM_GROUPS.map((g) => ({
    text: `${g}问题`,
    collapsed: true,
    items: problems.filter((p) => p.category === g).map((p) => ({ text: esc(p.title), link: p.link })),
  })),
  ...REGIONS.map((r, i) => ({
    text: `肌群 · ${r}`,
    collapsed: true,
    items: muscles.filter((m) => m.id.startsWith(`${i + 1}-`)).map((m) => ({ text: esc(muscleText(m)), link: m.link })),
  })),
  // 只有一篇时不套折叠，少点一次
  books.length === 1
    ? { text: '延伸阅读', items: [{ text: esc(books[0].title), link: books[0].link }] }
    : { text: '延伸阅读', collapsed: true, items: books.map((b) => ({ text: esc(b.title), link: b.link })) },
]

// 上一篇 / 下一篇只在同一组里走，不从问题串到肌群，也不从阅读说明串到条目
const neighbors = new Map<string, { prev: any; next: any }>()
for (const g of sidebar.slice(1)) {
  const items = (g as any).items as { text: string; link: string }[]
  items.forEach((it, i) => {
    const mk = (x?: { text: string; link: string }) => (x ? { text: x.text.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"'), link: x.link } : false)
    neighbors.set(it.link, { prev: mk(items[i - 1]), next: mk(items[i + 1]) })
  })
}

const idmap: Record<string, { title: string; formal: string; link: string; label: string }> = {}
for (const e of all) idmap[e.id] = { title: e.title, formal: e.formal, link: e.link, label: /^\d+-\d+$/.test(e.id) ? muscleText(e) : e.title }

const entryByAbsFile = new Map<string, Entry>()
const corpusTermDf = new Map<string, number>()
for (const e of all) {
  const abs = path.resolve(ROOT, e.file)
  entryByAbsFile.set(abs, e)
  const rawBody = matter(fs.readFileSync(abs, 'utf-8')).content.split(/^## 出处/m)[0].toLowerCase().replace(/疼/g, '痛')
  const seenInDoc = new Set<string>()
  for (const r of rawBody.match(/[\u3400-\u9fff]+|[a-z0-9.\-]+/g) ?? []) {
    if (/^[a-z]/.test(r)) seenInDoc.add(r)
    else for (let j = 0; j < r.length - 1; j++) seenInDoc.add(r.slice(j, j + 2))
  }
  for (const tok of seenInDoc) corpusTermDf.set(tok, (corpusTermDf.get(tok) ?? 0) + 1)
}
const EXCLUDED_SEARCH_FILES = new Set(['index.md', 'README.md', '阅读说明.md', '隐私说明.md', '索引_按问题.md', '索引_按部位.md'])
const SEARCH_FIELD_SEP = '\n\u0000\n'

// 将共用栏目词表内联进纯函数体，兼容 VitePress 序列化到前端时的 new Function 反序列化，避免外部闭包引用报错
function buildSelfContainedTokenize(trailingSectionReSrc: string, trainIntentReSrc: string) {
  const fnTemplate = (text: string, fieldName?: string) => {
    const str = String(text ?? '')
    if (!str) return []
    const stopZh = new Set([
      '怎么', '么办', '么练', '需要', '是不', '不是', '之后', '总是', '为什', '什么',
      '起来', '可以', '算不', '不算', '特别', '明明', '正常', '常吗', '咋办',
      '时候', '一下', '反倒', '几个', '还是', '老是', '觉得', '感觉', '回事', '叫什',
    ])
    const lowSpecBg = new Set([
      '一边', '边高', '边低', '边长', '边短', '两块', '四块', '这一', '一段', '一片',
      '一层', '两条', '一大', '大片', '那根', '那块', '那层', '最大', '有点', '到底',
      '肌肉', '小肌', '的肌',
    ])
    const stopEn = new Set([
      'the', 'of', 'in', 'and', 'to', 'for', 'with', 'on', 'at', 'by', 'from',
      'is', 'are', 'my', 'how', 'why', 'what', 'when', 'do', 'does', 'can',
    ])
    const isHighField = fieldName === 'exact' || fieldName === 'title' || fieldName === 'alias'
    const norm = str
      .toLowerCase()
      .replace(/疼/g, '痛')
      .replace(/靱/g, '靭')
      .replace(/頸/g, '頚')
      .replace(/踇/g, '拇')
      .replace(/𧿹/gu, '拇')
      .replace(/膕/g, '腘')

    if (fieldName === 'exact') {
      const out: string[] = []
      for (const rawItem of norm.split('|')) {
        const item = rawItem.trim()
        if (!item) continue
        if (/^[a-z0-9.\-\s']+$/i.test(item)) {
          const clean = item.replace(/\s+/g, ' ').trim()
          if (clean) out.push(`^${clean}$`)
        } else {
          const cjk = item.replace(/[^\u3400-\u9fff\u3040-\u30ffa-z0-9]/g, '')
          if (cjk.length >= 2 && cjk.length <= 10 && !lowSpecBg.has(cjk)) {
            out.push(`^${cjk}$`)
          }
        }
      }
      return out
    }

    const out: string[] = []
    if (fieldName === undefined) {
      const pushExactCandidate = (cand: string) => {
        const t = cand.trim()
        if (!t) return
        if (/^[a-z0-9.\-\s']+$/i.test(t)) {
          const clean = t.replace(/\s+/g, ' ')
          if (clean.length >= 2 && clean.length <= 40) out.push(`^${clean}$`)
        } else {
          const onlyCjk = t.replace(/[^\u3400-\u9fff\u3040-\u30ffa-z0-9]/g, '')
          if (onlyCjk.length >= 2 && onlyCjk.length <= 10 && t.length <= 12) {
            out.push(`^${onlyCjk}$`)
          }
        }
      }
      pushExactCandidate(norm)
      // 与 search-section.mjs 共用同一份栏目意图词表剥离尾部栏目词（保留「症候群/综合征/炎/病」等疾病词尾）
      const trailingSectionRe = new RegExp('__TRAILING_SECTION_RE__', 'g')
      const strippedTopic = norm.replace(trailingSectionRe, '').trim()
      if (strippedTopic && strippedTopic !== norm.trim()) {
        pushExactCandidate(strippedTopic)
      }
      const trainIntentRe = new RegExp('__TRAIN_INTENT_RE__')
      if (trainIntentRe.test(norm)) {
        out.push('练法')
      }
    }

    if (!isHighField) {
      if (/(?:一边|一侧|左右|两边)[\u3400-\u9fff]{0,4}[高低]|[高低][\u3400-\u9fff]{0,2}(?:一边|一侧)|一[\u3400-\u9fff]?高一[\u3400-\u9fff]?低/.test(norm)) {
        out.push('高低', '不对称')
        if (norm.includes('肩')) out.push('肩部')
        if (norm.includes('胯')) out.push('高低胯')
      }
      if (/(?:一边|一侧|左右|两边)[\u3400-\u9fff]{0,4}[长短]|[长短][\u3400-\u9fff]{0,2}(?:一边|一侧)|一[\u3400-\u9fff]?长一[\u3400-\u9fff]?短/.test(norm)) {
        out.push('长短', '不等')
        if (norm.includes('腿')) out.push('短腿')
      }
    }

    for (const run of norm.match(/[\u3400-\u9fff\u3040-\u30ff]+|[a-z0-9.\-]+/g) ?? []) {
      if (/^[a-z0-9.\-]+$/.test(run)) {
        const w = run.replace(/^\.+|\.+$/g, '')
        if (w && !stopEn.has(w)) out.push(w)
        continue
      }
      if (run.includes('蹲') && run.length > 1) out.push('蹲')
      if (run.length === 1) {
        if (!stopZh.has(run)) out.push(run)
        continue
      }
      if (run.length === 2) {
        if (!stopZh.has(run) && !(isHighField && lowSpecBg.has(run))) out.push(run)
        continue
      }
      for (let i = 0; i < run.length - 1; i++) {
        const bg = run.slice(i, i + 2)
        if (!stopZh.has(bg) && !(isHighField && lowSpecBg.has(bg))) out.push(bg)
      }
    }
    return out
  }

  const compiledSrc = fnTemplate
    .toString()
    .replace(/['"]__TRAILING_SECTION_RE__['"]/, JSON.stringify(trailingSectionReSrc))
    .replace(/['"]__TRAIN_INTENT_RE__['"]/, JSON.stringify(trainIntentReSrc))
  if (compiledSrc.includes('__TRAILING_SECTION_RE__') || compiledSrc.includes('__TRAIN_INTENT_RE__')) {
    throw new Error('搜索分词函数内联共用栏目词表失败')
  }
  return new Function(`return (${compiledSrc})`)() as (text: string, fieldName?: string) => string[]
}

const searchTokenize = buildSelfContainedTokenize(TRAILING_SECTION_PHRASE_RE_SOURCE, TRAIN_INTENT_RE_SOURCE)

function stripHtmlToPlain(rawHtml: string): string {
  return rawHtml
    .replace(/<a [^>]*class="header-anchor"[^>]*>[\s\S]*?<\/a>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

// 提取篇内全部二三级标题、真实锚点与该小节高区分度特征词（按全库稀有度优先，剔除通用套话，兼顾全段覆盖与低体积）
function extractEntrySubsections(bodyHtml: string): Array<[string, string[], string]> {
  const hRe = /<h([2-3])[^>]*\sid="([^"]+)"[^>]*>([\s\S]*?)<\/h\1>/gi
  const matches = [...bodyHtml.matchAll(hRe)]
  const secDf = new Map<string, number>()
  const rawSecs: Array<{ anchor: string; titles: string[]; quotes: string[]; runs: string[] }> = []
  let curH2 = ''

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]
    const lvl = Number(m[1])
    const anchor = m[2]
    const hText = stripHtmlToPlain(m[3])
    if (!anchor || !hText) continue
    const start = (m.index ?? 0) + m[0].length
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? bodyHtml.length) : bodyHtml.length
    const segPlain = stripHtmlToPlain(bodyHtml.slice(start, end)).replace(/\[\d+(?:[\s,，、\-–—]+\d+)*\]/g, ' ')
    const titles = lvl === 2 ? ((curH2 = hText), [hText]) : curH2 ? [curH2, hText] : [hText]
    const quotes = [...segPlain.matchAll(/「([^」]{2,18})」/g)].map((q) => q[1])
    const runs = segPlain.match(/[\u3400-\u9fff]{2,12}|[A-Za-z][A-Za-z0-9\-]{2,}/g) ?? []
    const seenInSec = new Set<string>()
    for (const r of runs) {
      const rn = r.toLowerCase().replace(/疼/g, '痛')
      if (/^[a-z]/.test(rn)) {
        seenInSec.add(rn)
      } else {
        for (let j = 0; j < rn.length - 1; j++) seenInSec.add(rn.slice(j, j + 2))
      }
    }
    for (const bg of seenInSec) secDf.set(bg, (secDf.get(bg) ?? 0) + 1)
    rawSecs.push({ anchor, titles, quotes, runs })
  }

  const PARTICLE_RE = /[的了在是有不和与或把被让给到着过会能可要就都也还又但而这那个为于之及并则若因所从往向对按用靠比跟同]/

  return rawSecs.map(({ anchor, titles, quotes, runs }) => {
    const candidates: Array<{ text: string; minDf: number; order: number }> = []
    const used = new Set<string>()
    let order = 0
    for (const r of runs) {
      const low = r.toLowerCase().replace(/疼/g, '痛')
      if (/^[a-z]/.test(low)) {
        if ((secDf.get(low) ?? 0) === 1 && !used.has(low)) {
          used.add(low)
          candidates.push({ text: low, minDf: corpusTermDf.get(low) ?? 1, order: order++ })
        }
      } else {
        for (const sub of r.split(PARTICLE_RE)) {
          if (sub.length < 2) continue
          const subNorm = sub.replace(/疼/g, '痛')
          let hasUniq = false
          let minDf = 999
          for (let j = 0; j < subNorm.length - 1; j++) {
            const bg = subNorm.slice(j, j + 2)
            if ((secDf.get(bg) ?? 0) === 1 && !used.has(bg)) {
              used.add(bg)
              hasUniq = true
              const df = corpusTermDf.get(bg) ?? 1
              if (df < minDf) minDf = df
            }
          }
          if (hasUniq && minDf <= 25) {
            candidates.push({ text: sub.slice(0, 8), minDf, order: order++ })
          }
        }
      }
    }
    candidates.sort((a, b) => a.minDf - b.minDf || a.order - b.order)
    const picked: string[] = [...quotes.slice(0, 2)]
    let charCount = picked.reduce((s, x) => s + x.length, 0)
    for (const c of candidates) {
      if (charCount + c.text.length > 70) continue
      picked.push(c.text)
      charCount += c.text.length
      if (charCount >= 66) break
    }
    return [anchor, titles, picked.join(' ')]
  })
}

// 首页高频问题
const HOT = ['P08', 'P02', 'P03', 'R07', 'P05', 'P12', 'P14', 'P16']

// ASCII 短链：/p/F01、/m/5-1、/b/B01 跳到中文正页，方便手抄和转发
const shortPrefix = (e: Entry) => (e.file.startsWith('问题/') ? 'p' : e.file.startsWith('肌群/') ? 'm' : 'b')

export default defineConfig({
  lang: 'zh-CN',
  title: '身体问题索引',
  titleTemplate: ':title · 身体问题索引',
  description: '按通俗说法或部位查 46 个常见体态、功能、康复问题和 34 张肌群卡片：结构在身体哪里、研究怎么说、平时可以怎么练，附证据等级和出处。',
  base: BASE,
  cleanUrls: true,
  // README 留给 GitHub，网站上作「阅读说明」；首页是单独的 index.md
  rewrites: { 'README.md': '阅读说明.md' },
  srcExclude: ['**/node_modules/**', 'LICENSE', 'CONTRIBUTING.md', '部署说明.md', '.github/**'],
  lastUpdated: false,
  sitemap: {
    hostname: CANONICAL_ROOT,
    transformItems: (items) => items.filter((item) => !item.url.startsWith('viewer-sample/')),
  },
  vite: {
    resolve: {
      alias: [
        {
          find: /^.*\/VPLocalSearchBox\.vue$/,
          replacement: path.resolve(__dirname, 'theme/LocalSearchBox.vue'),
        },
        // 本页目录高亮：原版卸载后仍有排队的 rAF / setTimeout 去改 marker.style，换成会取消回调的版本
        {
          find: /^.*\/VPDocAsideOutline\.vue$/,
          replacement: path.resolve(__dirname, 'theme/DocAsideOutline.vue'),
        },
        // 人体地图用随仓库带的 three.js（r170，MIT），不走 npm 依赖；只在首页懒加载的分块里
        { find: /^three$/, replacement: path.resolve(__dirname, 'theme/body-map/vendor/three.module.min.js') },
      ],
    },
  },
  head: [
    ['meta', { name: 'theme-color', content: '#121418', media: '(prefers-color-scheme: dark)' }],
    ['meta', { name: 'theme-color', content: '#f7f5f0', media: '(prefers-color-scheme: light)' }],
  ],
  markdown: {
    // 仓库稿件里不写 HTML，关掉以免误解析尖括号；下面插件生成的结构不受影响
    html: false,
    config(md) {
      // ① 信息条放在一级标题下面：问题条目和肌群卡片才插
      md.core.ruler.push('meta_bar', (state) => {
        const id = String(state.env?.frontmatter?.id ?? '')
        if (!/^([PFR]\d+|\d+-\d+)$/.test(id)) return
        const i = state.tokens.findIndex((t) => t.type === 'heading_close' && t.tag === 'h1')
        if (i < 0) return
        const tok = new state.Token('html_block', '', 0)
        // 信息条下面接人体定位图（窄屏显示；宽屏的那份在右侧目录栏顶部）
        tok.content = '<MetaBar />\n<BodyLocator place="inline" />\n'
        state.tokens.splice(i + 1, 0, tok)
      })

      // 阅读说明来自仓库 README：网站上标题叫「阅读说明」，并去掉「建议打开网站版」那一段（读者已经在网站上了）
      md.core.ruler.push('readme_web', (state) => {
        if (!/(^|\/)(README|阅读说明)\.md$/.test(String(state.env?.relativePath ?? state.env?.path ?? ''))) return
        const T = state.tokens
        for (let i = 0; i < T.length; i++) {
          if (T[i].type === 'heading_open' && T[i].tag === 'h1') {
            const inl = T[i + 1]
            const txt = inl.children?.find((c: any) => c.type === 'text')
            if (txt) txt.content = '阅读说明'
            inl.content = '阅读说明'
          }
          if (T[i].type === 'paragraph_open' && (T[i + 1]?.content ?? '').includes('建议打开网站版')) { T.splice(i, 3); i-- }
        }
      })
      // 按问题索引：有没有视频动作做上标记，手机上只提示有动作的那些
      md.core.ruler.push('idx_video', (state) => {
        if (!String(state.env?.relativePath ?? '').endsWith('索引_按问题.md')) return
        const T = state.tokens
        let col = 0
        for (let i = 0; i < T.length; i++) {
          if (T[i].type === 'tr_open') col = 0
          if (T[i].type !== 'td_open') continue
          col++
          if (col !== 4) continue
          const v = (T[i + 1]?.content ?? '').trim()
          if (v === '有') T[i].attrJoin('class', 'has-video')
          else if (v === '暂无') T[i].attrJoin('class', 'no-video')
        }
      })

      // ② 栏目分区：先说结论加底框，该去医院的信号加强调，出处默认折叠
      md.core.ruler.push('sections', (state) => {
        const T = state.tokens
        const h2At = (i: number) => T[i].type === 'heading_open' && T[i].tag === 'h2' && T[i].level === 0
        const stopAt = (i: number) => T[i].type === 'heading_open' && (T[i].tag === 'h1' || T[i].tag === 'h2') && T[i].level === 0
        const textOf = (i: number) => (T[i + 1]?.content ?? '').trim()
        const html = (s: string) => { const t = new state.Token('html_block', '', 0); t.content = s + '\n'; return t }
        // 先找出所有二级标题的范围，再从后往前改，避免改过的结构影响前面栏目的边界
        const secs: { i: number; end: number; name: string }[] = []
        for (let i = 0; i < T.length; i++) {
          if (!h2At(i)) continue
          let end = i + 3
          while (end < T.length && !stopAt(end)) end++
          secs.push({ i, end, name: textOf(i) })
        }
        for (const sec of [...secs].reverse()) {
          const { i, end, name } = sec
          if (name === '出处') {
            const n = T.slice(i, end).filter((t) => t.type === 'list_item_open' && t.level === 1).length
            // 每条出处按开头的编号挂锚点，正文里的引用编号点一下就能跳到这一条
            const refIds: Set<string> = (state.env.refIds ??= new Set<string>())
            for (let k = i; k < end; k++) {
              if (T[k].type !== 'list_item_open' || T[k].level !== 1) continue
              const num = (T[k + 2]?.content ?? '').match(/^\[(\d+)\]/)?.[1]
              if (num && !refIds.has(num)) { T[k].attrSet('id', `ref-${num}`); refIds.add(num) }
            }
            T.splice(end, 0, html('</div></details><!--refs-end-->'))
            // 标题本身留在 summary 里（本页目录靠它找到「出处」），只把文字补上条数
            const txt = T[i + 1].children?.find((c: any) => c.type === 'text')
            if (txt) txt.content = `出处（${n} 条）`
            T[i + 1].content = `出处（${n} 条）`
            T.splice(i + 3, 0, html('<span class="refs-hint"></span></summary><div class="refs-body">'))
            T.splice(i, 0, html('<details class="refs"><summary><span class="refs-caret" aria-hidden="true"></span>'))
          } else if (name === '对应视频' && T.slice(i + 3, end).filter((t) => t.type === 'inline').map((t) => t.content.trim()).join('').length <= 2) {
            // 这一栏只写「有。」或「暂无」，网页上由条目开头的「视频动作」一行交代，不再单留一个栏目
            T.splice(i, end - i)
          } else if (name === '先说结论' || name === '该去医院的信号') {
            const cls = name === '先说结论' ? 'sec-summary' : 'sec-alert'
            T.splice(end, 0, html('</section>'))
            T.splice(i, 0, html(`<section class="${cls}">`))
          }
        }
      })

      // ③ 正文里的引用编号 [1, 2] / [3–5] 套上弱化样式，编号点一下跳到下面对应的出处；链接文字里的不动。
      //    出处栏里的 PMID 和 DOI 直接做成链接，读者不用自己复制去查。
      const CITE = /\[(\d+(?:\s*[,，、\-–—]\s*\d+)*)\]/g
      const HAS_CITE = new RegExp(CITE.source)
      const SRC = /(PMID[:：]\s*)(\d{5,9})|(doi[:：]\s*)(10\.\d{4,9}\/[^\s，。；;、）]+)/gi
      const HAS_SRC = new RegExp(SRC.source, 'i')
      md.core.ruler.push('cite_span', (state) => {
        const refIds: Set<string> = state.env.refIds ?? new Set<string>()
        const mk = (type: string, content: string) => { const x = new state.Token(type, '', 0); x.content = content; return x }
        let inRefs = false
        for (const blk of state.tokens) {
          if (blk.type === 'html_block') {
            if (blk.content.startsWith('<details class="refs"')) inRefs = true
            else if (blk.content.includes('<!--refs-end-->')) inRefs = false
          }
          if (blk.type !== 'inline' || !blk.children) continue
          const out: any[] = []
          let inLink = 0
          for (const t of blk.children) {
            if (t.type === 'link_open') inLink++
            if (t.type === 'link_close') inLink--
            if (t.type !== 'text' || inLink) { out.push(t); continue }
            if (inRefs) {
              if (!HAS_SRC.test(t.content)) { out.push(t); continue }
              let last = 0
              for (const m of t.content.matchAll(SRC)) {
                const label = m[1] ?? m[3]
                let val = m[2] ?? m[4]
                let tail = ''
                // DOI 里面可以有成对的括号（如 S0140-6736(24)00755-4）；只剥掉末尾的标点和落单的右括号
                const unbalanced = (v: string) => (v.match(/\)/g)?.length ?? 0) > (v.match(/\(/g)?.length ?? 0)
                while (/[.,]$/.test(val) || (val.endsWith(')') && unbalanced(val))) { tail = val.slice(-1) + tail; val = val.slice(0, -1) }
                const url = m[2] ? `https://pubmed.ncbi.nlm.nih.gov/${val}/` : `https://doi.org/${encodeURI(val)}`
                out.push(mk('text', t.content.slice(last, m.index) + label))
                out.push(mk('html_inline', `<a class="src-link" href="${esc(url)}" target="_blank" rel="noopener">${esc(val)}</a>`))
                if (tail) out.push(mk('text', tail))
                last = m.index! + m[0].length
              }
              const rest = t.content.slice(last)
              if (rest) out.push(mk('text', rest))
              continue
            }
            if (!HAS_CITE.test(t.content)) { out.push(t); continue }
            let last = 0
            for (const m of t.content.matchAll(CITE)) {
              const before = t.content.slice(last, m.index)
              if (before) out.push(mk('text', before))
              const inner = m[0].replace(/\d+/g, (n) => (refIds.has(n) ? `<a href="#ref-${n}" target="_self" data-ref="${n}">${n}</a>` : n))
              out.push(mk('html_inline', `<span class="cite">${inner}</span>`))
              last = m.index! + m[0].length
            }
            const rest = t.content.slice(last)
            if (rest) out.push(mk('text', rest))
          }
          blk.children = out
        }
      })
    },
  },
  transformPageData(pageData) {
    // 每页标明规范地址：github.io、pages.dev 镜像和自有域名同时存在时，搜索引擎只认 CANONICAL_ROOT 下的这一个。
    // 写进 frontmatter.head，站内点链接换页时 VitePress 会跟着换掉，不会停在上一页的地址
    if (!pageData.isNotFound && pageData.relativePath !== '404.md') {
      const rel = pageData.relativePath.replace(/(^|\/)index\.md$/, '$1').replace(/\.md$/, '')
      pageData.frontmatter.head = [...(pageData.frontmatter.head ?? []), ['link', { rel: 'canonical', href: canonicalUrl(rel) }]]
    }
    const cls = { '索引_按问题.md': 'idx-page idx-problems', '索引_按部位.md': 'idx-page idx-muscles' }[pageData.relativePath]
    if (cls) pageData.frontmatter.pageClass = cls
    if (pageData.relativePath === '阅读说明.md') pageData.title = '阅读说明'
    const nb = neighbors.get('/' + pageData.relativePath.replace(/\.md$/, ''))
    pageData.frontmatter.prev = nb ? nb.prev : false
    pageData.frontmatter.next = nb ? nb.next : false
    // 肌群卡的定位图旁边写一行「它在哪」：原样取卡片「在哪里」第一句（去掉出处角标）；第一句没说到肌肉时再接一句
    if (pageData.relativePath.startsWith('肌群/')) {
      const md = fs.readFileSync(path.join(ROOT, pageData.relativePath), 'utf8')
      const para = md.split(/^## 在哪里\s*$/m)[1]?.split(/\n\s*\n/).map((x) => x.trim()).find(Boolean) ?? ''
      const sents = para.replace(/\s*\[[\d,\s]+\]/g, '').match(/[^。]+。/g) ?? []
      const where = /[肌肉]|筋膜/.test(sents[0] ?? '') ? sents.slice(0, 1) : sents.slice(0, 2)
      if (where.length) pageData.frontmatter.locator_where = where.join('')
    }
  },
  buildEnd(site) {
    // 标题字体霞鹜文楷按 SIL OFL 1.1 分发，许可文本随网站一起发布
    fs.copyFileSync(path.join(ROOT, 'node_modules/lxgw-wenkai-webfont/OFL.txt'), path.join(site.outDir, 'LXGW-WenKai-OFL.txt'))
    for (const e of all) {
      const target = BASE + e.link.slice(1).split('/').map(encodeURIComponent).join('/')
      const title = esc(e.title)
      const dir = path.join(site.outDir, shortPrefix(e))
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, `${e.id}.html`),
        `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>` +
        `<meta name="color-scheme" content="light dark"><style>body{background:#f7f5f0;color:#141414;font:16px system-ui;padding:24px}a{color:inherit}@media(prefers-color-scheme:dark){body{background:#121418;color:#e2e1dc}}</style>` +
        // 自有域名构建的短链带上查询参数和锚点（旧地址跳过来时可能带着）；GitHub Pages 默认构建保持原样
        `<script>location.replace(${JSON.stringify(target)}${BASE === '/' ? '+location.search+location.hash' : ''})</script>` +
        `<meta http-equiv="refresh" content="0; url=${target}"><link rel="canonical" href="${canonicalUrl(e.link.slice(1))}">` +
        `<p>正在打开：<a href="${target}">${title}</a></p>`)
    }
    // 按部署方式补文件（robots.txt、Cloudflare 的 _headers 和 _redirects），设了 REDIRECT_TO 时再给每个页面加跳转，见 deploy.mjs
    writeDeployFiles(site.outDir)
    if (REDIRECT_ROOT) injectRedirects(site.outDir)
  },
  themeConfig: {
    // @ts-ignore 自定义字段，主题组件读
    idmap,
    // @ts-ignore
    hot: HOT.map((id) => ({ id, ...idmap[id] })),
    // @ts-ignore
    counts: { problems: problems.length, muscles: muscles.length, books: books.length },
    // 备案号只在设了环境变量时写进站点数据，不设时站点数据和以前一样
    ...(ICP_NUMBER || GONGAN_NUMBER ? { beian: { icp: ICP_NUMBER, gongan: GONGAN_NUMBER, gonganCode: GONGAN_CODE } } : {}),
    nav: [
      { text: '按问题查', link: '/索引_按问题' },
      { text: '按部位查', link: '/索引_按部位' },
      { text: '延伸阅读', link: books[0]?.link ?? '/' },
      { text: '阅读说明', link: '/阅读说明' },
    ],
    sidebar,
    socialLinks: [{ icon: 'github', link: REPO }],
    outline: { level: [2, 2], label: '本页目录' },
    docFooter: { prev: '上一篇', next: '下一篇' },
    darkModeSwitchLabel: '深色模式',
    lightModeSwitchTitle: '切换到浅色',
    darkModeSwitchTitle: '切换到深色',
    sidebarMenuLabel: '全部条目',
    returnToTopLabel: '回到顶部',
    skipToContentLabel: '跳到正文',
    langMenuLabel: '切换语言',
    externalLinkIcon: false,
    notFound: { title: '没有这一页', quote: '链接可能改过名字，可以从目录或搜索里找。', linkText: '回首页' },
    search: {
      provider: 'local',
      options: {
        translations: {
          button: { buttonText: '搜索', buttonAriaLabel: '搜索' },
          modal: {
            displayDetails: '显示详情',
            resetButtonTitle: '清空',
            backButtonTitle: '关闭',
            noResultsText: '没有找到',
            footer: { selectText: '打开', navigateText: '切换', closeText: '关闭' },
          },
        },
        _render(src, env, md) {
          // 两张索引页和首页只是目录，不进搜索，免得长问句时排到条目前面
          const rel = (env.relativePath ?? '').replace(/\\/g, '/')
          if (EXCLUDED_SEARCH_FILES.has(rel)) return ''
          let html = md.render(src, env)
          // 「出处」栏多是英文文献题目，不进索引；和页面上的折叠块是同一个结构，边界一致
          html = html.replace(/<details class="refs"[\s\S]*?<\/details><!--refs-end-->/g, '')
          return html
        },
        miniSearch: {
          async _splitIntoSections(file, html) {
            const abs = path.resolve(file)
            const rel = path.relative(ROOT, abs).replace(/\\/g, '/')
            if (EXCLUDED_SEARCH_FILES.has(rel)) return []
            const entry = entryByAbsFile.get(abs)
            if (!entry) {
              throw new Error(`搜索索引构建失败：未识别的页面文件 ${rel}`)
            }
            if (!html || !html.trim()) {
              throw new Error(`搜索索引构建失败：渲染 HTML 为空 ${entry.id}（${entry.file}）`)
            }
            const syn = SYNONYMS[entry.id]
            if (!syn) {
              throw new Error(`搜索索引构建失败：同义词缺失 ${entry.id}（${entry.file}）`)
            }
            const isMuscle = /^\d+-\d+$/.test(entry.id)
            const h1Anchor = html.match(/<h1[^>]*\sid="([^"]+)"/i)?.[1] ?? ''
            const whereAnchor = isMuscle
              ? html.match(/<h2[^>]*\sid="(在哪里)"/i)?.[1]
              : undefined
            const anchor = whereAnchor ?? h1Anchor
            if (!anchor || !html.includes(`id="${anchor}"`)) {
              throw new Error(`搜索索引构建失败：默认锚点缺失 ${entry.id}（${entry.file}）`)
            }
            const displayTitle = esc(formatSearchTitle(entry.title, entry.formal))
            if (!displayTitle) {
              throw new Error(`搜索索引构建失败：展示标题为空 ${entry.id}（${entry.file}）`)
            }
            const splitParts = (s: string) =>
              s
                .split(/[、，,/／()（）]+/)
                .map((x) => x.trim())
                .filter(Boolean)
            const exactText = [
              ...splitParts(entry.title),
              ...splitParts(entry.formal),
              ...syn.zh,
              ...syn.en,
              ...syn.ja,
            ].join(' | ')
            const aliasText = [entry.formal, ...syn.zh, ...syn.en, ...syn.ja]
              .filter(Boolean)
              .join(' ')
            if (!aliasText.trim() || !exactText.trim()) {
              throw new Error(`搜索索引构建失败：别名或精确名字段为空 ${entry.id}（${entry.file}）`)
            }
            const subsections = extractEntrySubsections(html)
            if (subsections.length === 0) {
              throw new Error(`搜索索引构建失败：未提取到任何二三级小节 ${entry.id}（${entry.file}）`)
            }
            const cleanBody = stripHtmlToPlain(html)
            if (!cleanBody) {
              throw new Error(`搜索索引构建失败：正文为空 ${entry.id}（${entry.file}）`)
            }
            const packedText = [
              exactText,
              aliasText,
              JSON.stringify(subsections),
              cleanBody,
            ].join(SEARCH_FIELD_SEP)
            if (packedText.split(SEARCH_FIELD_SEP).length !== 4) {
              throw new Error(`搜索索引构建失败：字段分隔符冲突 ${entry.id}（${entry.file}）`)
            }
            return [
              {
                anchor,
                titles: [displayTitle],
                text: packedText,
              },
            ]
          },
          options: {
            fields: ['exact', 'title', 'titles', 'alias', 'text'],
            storeFields: ['title', 'titles', 'sections'],
            // 以下 extractField 与 tokenize 会被 VitePress 序列化到前端，内部不引用外部闭包变量
            extractField: (doc: Record<string, any>, fieldName: string) => {
              if (fieldName === 'exact' || fieldName === 'alias' || fieldName === 'sections' || fieldName === 'text') {
                const raw = typeof doc.text === 'string' ? doc.text : ''
                const parts = raw.split('\n\u0000\n')
                if (parts.length !== 4) {
                  if (fieldName === 'sections') return []
                  return fieldName === 'text' ? raw : ''
                }
                if (fieldName === 'exact') return parts[0]
                if (fieldName === 'alias') return parts[1]
                if (fieldName === 'sections') {
                  try {
                    const parsed = JSON.parse(parts[2])
                    return Array.isArray(parsed) ? parsed : []
                  } catch {
                    return []
                  }
                }
                return parts[3]
              }
              return doc[fieldName]
            },
            // 规范名与无歧义完整别名走 exact 整词匹配；栏目词表由 search-section.mjs 统一内联注入，无外部闭包依赖
            tokenize: searchTokenize,
          },
          searchOptions: { combineWith: 'OR', fuzzy: false, prefix: true, boost: { exact: 24, title: 8, alias: 6, titles: 2, text: 1 } },
        },
      },
    },
  },
})
