import { defineConfig } from 'vitepress'
import fs from 'node:fs'
import path from 'node:path'
import matter from 'gray-matter'

const ROOT = path.resolve(__dirname, '..')
const REPO = 'https://github.com/ccyet/body-asymmetry-guide'
const BASE = '/body-asymmetry-guide/'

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
  if (errs.length) throw new Error('条目校验没通过：\n' + errs.join('\n'))
}

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const muscleText = (m: Entry) => (m.formal && m.formal !== m.title ? `${m.formal} · ${m.title}` : m.title)

const sidebar = [
  { text: '从这里开始', items: [
    { text: '首页', link: '/' },
    { text: '按问题查', link: '/索引_按问题' },
    { text: '按部位查', link: '/索引_按部位' },
    { text: '阅读说明', link: '/阅读说明' },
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
  { text: '延伸阅读', collapsed: true, items: books.map((b) => ({ text: esc(b.title), link: b.link })) },
]

const idmap: Record<string, { title: string; formal: string; link: string }> = {}
for (const e of all) idmap[e.id] = { title: e.title, formal: e.formal, link: e.link }

// 首页高频问题
const HOT = ['P08', 'P02', 'P03', 'R07', 'P05', 'P12', 'P14', 'P16']

// ASCII 短链：/p/F01、/m/5-1、/b/B01 跳到中文正页，方便手抄和转发
const shortPrefix = (e: Entry) => (e.file.startsWith('问题/') ? 'p' : e.file.startsWith('肌群/') ? 'm' : 'b')

export default defineConfig({
  lang: 'zh-CN',
  title: '身体问题索引',
  titleTemplate: ':title · 身体问题索引',
  description: '常见的体态、功能、康复问题，按通俗说法查：它算不算问题、身体里发生了什么、怎么练，附证据等级和出处。',
  base: BASE,
  cleanUrls: true,
  // README 留给 GitHub，网站上作「阅读说明」；首页是单独的 index.md
  rewrites: { 'README.md': '阅读说明.md' },
  srcExclude: ['**/node_modules/**', 'LICENSE'],
  lastUpdated: false,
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
        tok.content = '<MetaBar />\n'
        state.tokens.splice(i + 1, 0, tok)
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
            T.splice(end, 0, html('</div></details><!--refs-end-->'))
            // 沿用锚点插件给这个标题分配的唯一 id，避免和别处的同名标题撞车
            const hid = T[i].attrGet('id')
            const idAttr = hid ? ` id="${hid}"` : ''
            T.splice(i, 3, html(`<details class="refs"${idAttr}><summary>出处（${n} 条）<span class="refs-hint">点开查看</span></summary><div class="refs-body">`))
          } else if (name === '先说结论' || name === '该去医院的信号') {
            const cls = name === '先说结论' ? 'sec-summary' : 'sec-alert'
            T.splice(end, 0, html('</section>'))
            T.splice(i, 0, html(`<section class="${cls}">`))
          }
        }
      })

      // ③ 正文里的引用编号 [1, 2] / [3–5] 包一层，样式上弱化；链接文字里的不动
      const CITE = /\[(\d+(?:\s*[,，、\-–—]\s*\d+)*)\]/g
      const HAS_CITE = new RegExp(CITE.source)
      md.core.ruler.push('cite_span', (state) => {
        for (const blk of state.tokens) {
          if (blk.type !== 'inline' || !blk.children) continue
          const out: any[] = []
          let inLink = 0
          for (const t of blk.children) {
            if (t.type === 'link_open') inLink++
            if (t.type === 'link_close') inLink--
            if (t.type !== 'text' || inLink || !HAS_CITE.test(t.content)) { out.push(t); continue }
            let last = 0
            for (const m of t.content.matchAll(CITE)) {
              const before = t.content.slice(last, m.index)
              if (before) { const x = new state.Token('text', '', 0); x.content = before; out.push(x) }
              const h = new state.Token('html_inline', '', 0)
              h.content = `<span class="cite">${m[0]}</span>`
              out.push(h)
              last = m.index! + m[0].length
            }
            const rest = t.content.slice(last)
            if (rest) { const x = new state.Token('text', '', 0); x.content = rest; out.push(x) }
          }
          blk.children = out
        }
      })
    },
  },
  transformPageData(pageData) {
    const cls = { '索引_按问题.md': 'idx-page idx-problems', '索引_按部位.md': 'idx-page idx-muscles' }[pageData.relativePath]
    if (cls) pageData.frontmatter.pageClass = cls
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
        `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
        `<meta http-equiv="refresh" content="0; url=${target}"><link rel="canonical" href="${target}">` +
        `<p>正在打开：<a href="${target}">${title}</a></p>`)
    }
  },
  themeConfig: {
    // @ts-ignore 自定义字段，主题组件读
    idmap,
    // @ts-ignore
    hot: HOT.map((id) => ({ id, ...idmap[id] })),
    // @ts-ignore
    counts: { problems: problems.length, muscles: muscles.length, books: books.length },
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
    sidebarMenuLabel: '目录',
    returnToTopLabel: '回到顶部',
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
          if (/^(索引_|index\.md|README\.md|阅读说明\.md)/.test(env.relativePath ?? '')) return ''
          // 建索引时 env.frontmatter 还没解析，自己读 YAML
          const fm = matter(src).data
          let html = md.render(src, env)
          // 「出处」栏多是英文文献题目，不进索引；和页面上的折叠块是同一个结构，边界一致
          html = html.replace(/<details class="refs"[\s\S]*?<\/details><!--refs-end-->/g, '')
          // 学名 / 规范说法补进一级标题的文字里（锚点链接不动），搜学名能排到条目本身
          if (fm.formal_name && fm.title && fm.formal_name !== fm.title) {
            html = html.replace(/(<h1[^>]*>)([\s\S]*?)(<a [^>]*class="header-anchor")/, (_m, open, text, a) =>
              `${open}${text.trimEnd()}（${md.utils.escapeHtml(String(fm.formal_name))}） ${a}`)
          }
          return html
        },
        miniSearch: {
          options: {
            // 中文没有空格：连续汉字切成两字一组（髂腰肌 → 髂腰、腰肌），单个汉字保留；其余按空格和标点切。
            // 「疼」「痛」视为同一个字，搜腰疼也能找到腰痛。索引和查询共用这一个函数，不依赖 Intl.Segmenter
            tokenize: (text: string) => {
              const out: string[] = []
              for (const run of text.replace(/疼/g, '痛').match(/[㐀-鿿]+|[A-Za-z0-9.\-]+/g) ?? []) {
                if (!/[㐀-鿿]/.test(run) || run.length === 1) { out.push(run); continue }
                for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2))
              }
              return out
            },
          },
          searchOptions: { combineWith: 'OR', fuzzy: false, prefix: true, boost: { title: 4, text: 2, titles: 1 } },
        },
      },
    },
  },
})
