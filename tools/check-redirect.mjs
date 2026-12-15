#!/usr/bin/env node
// 旧地址跳转验收：在设了 REDIRECT_TO 的构建上跑（GitHub Pages 那份跳转构建）。
//
//   REDIRECT_TO=https://www.example.com npm run build:static
//   REDIRECT_TO=https://www.example.com node tools/check-redirect.mjs [--new-dist=<自有域名那份构建的目录>]
//
// 浏览器里拦下所有请求，不走网络：旧地址（SITE_URL，默认 github.io）按 GitHub Pages 的规则从 .vitepress/dist 取文件
// （目录取 index.html、无后缀补 .html、找不到给 404.html），新地址只回一页空白占位，记下最终落到的网址。
// 给了 --new-dist（SITE_BASE=/ 构建的产物）时，新地址上的短链页从那里取，连第二跳（短链 → 条目页）一起验。
// 逐个核对：全部 HTML 页面（46 个问题、34 张肌群卡、延伸阅读、索引、说明页、短链、试验页）、首页 ?p= ?m= 和锚点、
// 旧 body-map-preview、不存在的路径、带 .html 的旧链接，以及关掉脚本时 meta refresh 落到的地址。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SITE_BASE, SITE_ROOT, REDIRECT_ROOT, encodeRelPath } from '../.vitepress/site-env.mjs'
import { htmlFileToRel } from '../.vitepress/deploy.mjs'
import { MIME, sleep, launchBrowser, closeBrowser, openPage, resolveBrowserTempParentDir } from './lib/headless.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DIST = path.join(ROOT, '.vitepress/dist')

if (!REDIRECT_ROOT) {
  console.error('没有设 REDIRECT_TO：这个脚本只验跳转构建（REDIRECT_TO=https://… npm run build:static 之后再跑）')
  process.exit(2)
}

const OLD_ORIGIN = new URL(SITE_ROOT).origin
const NEW_ORIGIN = new URL(REDIRECT_ROOT).origin
const NEW_DIST = (() => {
  const a = process.argv.find((x) => x.startsWith('--new-dist='))
  return a ? path.resolve(a.slice('--new-dist='.length)) : ''
})()
if (NEW_DIST && !fs.existsSync(path.join(NEW_DIST, 'index.html'))) {
  console.error(`--new-dist 目录里没有 index.html：${NEW_DIST}`)
  process.exit(2)
}
const SHORT_RE = /^(?:p|m|b)\/[^/]+$/
// 新站短链页：从 --new-dist 取文件，返回它跳去的条目页地址（取它的 canonical）
function newShortFile(rel) {
  if (!NEW_DIST || !SHORT_RE.test(rel)) return null
  const f = path.join(NEW_DIST, rel + '.html')
  return fs.existsSync(f) ? f : null
}
function shortTarget(rel) {
  if (!NEW_DIST || !SHORT_RE.test(rel)) return null
  const f = newShortFile(rel)
  // 给了 --new-dist 却找不到短链页或取不到它的去向，说明根路径构建出了问题，直接算失败，不退回只验第一跳
  const target = f ? fs.readFileSync(f, 'utf-8').match(/<link rel="canonical" href="([^"]+)"/)?.[1] : null
  if (!target) {
    console.error(`--new-dist 里没有短链页 ${rel}.html 或取不到它的 canonical：${NEW_DIST}`)
    process.exit(1)
  }
  return target
}

function walkHtml(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) walkHtml(full, out)
    else if (ent.name.endsWith('.html')) out.push(full)
  }
  return out
}

// 按 GitHub Pages 的规则找文件
function resolveOld(pathname) {
  if (!pathname.startsWith(SITE_BASE)) return null
  const rel = decodeURIComponent(pathname.slice(SITE_BASE.length))
  let f = path.join(DIST, rel)
  if (!f.startsWith(DIST)) return null
  if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html')
  else if (!fs.existsSync(f) && fs.existsSync(f + '.html')) f += '.html'
  return fs.existsSync(f) && fs.statSync(f).isFile() ? f : null
}

const b64 = (buf) => Buffer.from(buf).toString('base64')
const STUB = b64('<!doctype html><meta charset="utf-8"><title>新地址占位</title><p>new site stub</p>')

const cases = []
// ① 构建里的每个 HTML 页面：落到新地址的同一路径
for (const file of walkHtml(DIST)) {
  const rel = htmlFileToRel(DIST, file)
  if (rel === null) continue
  const p = encodeRelPath(rel)
  cases.push({ name: rel || '首页', from: SITE_ROOT + p, expect: shortTarget(rel) ?? REDIRECT_ROOT + p })
}
// ② 首页查询参数和锚点、旧试验页、不存在的路径、带 .html 的旧链接
const firstProblem = fs.readdirSync(path.join(DIST, '问题')).find((f) => f.endsWith('.html')).slice(0, -5)
const extra = [
  ['首页 ?p=', '?p=P03', '?p=P03'],
  ['首页 ?m=', '?m=5-1', '?m=5-1'],
  ['首页 ?p= 带锚点', '?p=P08#body-map', '?p=P08#body-map'],
  ['旧 body-map-preview ?p=', 'body-map-preview/?p=P03', 'body-map-preview/?p=P03'],
  ['旧 body-map-preview ?m= 带锚点', 'body-map-preview/?m=5-1#x', 'body-map-preview/?m=5-1#x'],
  ['条目页带锚点', `${encodeRelPath('问题/' + firstProblem)}#${encodeURIComponent('该去医院的信号')}`, `${encodeRelPath('问题/' + firstProblem)}#${encodeURIComponent('该去医院的信号')}`],
  ['带 .html 的旧链接', `${encodeRelPath('问题/' + firstProblem)}.html`, `${encodeRelPath('问题/' + firstProblem)}.html`],
  ['不存在的路径（404 页）', 'no-such-page/x?y=1#z', 'no-such-page/x?y=1#z'],
]
for (const [name, from, to] of extra) cases.push({ name, from: SITE_ROOT + from, expect: REDIRECT_ROOT + to })
// 短链带查询参数和锚点：有 --new-dist 时验到条目页，参数和锚点都要还在
cases.push({
  name: '短链带查询参数和锚点',
  from: SITE_ROOT + 'p/P03?from=qr#x',
  expect: (shortTarget('p/P03') ?? REDIRECT_ROOT + 'p/P03') + '?from=qr#x',
})

const tempParent = resolveBrowserTempParentDir()
const userDataDir = fs.mkdtempSync(path.join(tempParent, 'redirect-check-'))
const errs = []
let ctx = null
try {
  ctx = await launchBrowser({ userDataDir })
  const { page, evalJs } = await openPage(ctx.hostPort, ctx.browser)
  await page.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
  page.on('Fetch.requestPaused', async (ev) => {
    const { requestId, request, resourceType } = ev
    try {
      const u = new URL(request.url)
      if (u.origin === NEW_ORIGIN) {
        const sf = resourceType === 'Document' ? newShortFile(decodeURIComponent(u.pathname.slice(1))) : null
        await page.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }], body: sf ? b64(fs.readFileSync(sf)) : STUB })
      } else if (u.origin === OLD_ORIGIN && resourceType === 'Document') {
        const f = resolveOld(u.pathname)
        const file = f ?? path.join(DIST, '404.html')
        await page.send('Fetch.fulfillRequest', {
          requestId, responseCode: f ? 200 : 404,
          responseHeaders: [{ name: 'Content-Type', value: MIME[path.extname(file)] ?? 'application/octet-stream' }],
          body: b64(fs.readFileSync(file)),
        })
      } else {
        // 旧站的脚本、样式、图片不用真的给：跳转脚本在 <head> 最前面
        await page.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
      }
    } catch {}
  })

  const landOn = async (from, { scripts = true } = {}) => {
    await page.send('Emulation.setScriptExecutionDisabled', { value: !scripts })
    await page.send('Page.navigate', { url: 'about:blank' })
    await page.send('Page.navigate', { url: from })
    // 到了新域名以后再等地址稳定 600ms：新站短链还会再跳一次
    const t0 = Date.now()
    let href = ''
    let stableSince = 0
    while (Date.now() - t0 < 10000) {
      await sleep(60)
      let cur = href
      try {
        const r = await page.send('Page.getNavigationHistory', {}, 5000)
        cur = r.entries[r.currentIndex]?.url ?? ''
      } catch {}
      if (cur !== href) { href = cur; stableSince = Date.now() }
      if (href.startsWith(NEW_ORIGIN) && Date.now() - stableSince > 600) break
    }
    if (href.startsWith(NEW_ORIGIN) && scripts) {
      // 占位页加载完后再读一次，带上锚点
      try { href = await evalJs('location.href', 3000) } catch {}
    }
    return href
  }

  for (const c of cases) {
    const got = await landOn(c.from)
    if (got !== c.expect) errs.push(`${c.name}\n    从 ${decodeURIComponent(c.from)}\n    应到 ${decodeURIComponent(c.expect)}\n    实际 ${decodeURIComponent(got) || '没跳走'}`)
  }

  // ③ 关掉脚本：meta refresh 落到同一页（不带查询参数和锚点）
  const noJs = [
    ['关掉脚本：首页', SITE_ROOT + '?p=P03', REDIRECT_ROOT],
    ['关掉脚本：条目页', SITE_ROOT + encodeRelPath('问题/' + firstProblem), REDIRECT_ROOT + encodeRelPath('问题/' + firstProblem)],
    ['关掉脚本：短链', SITE_ROOT + 'p/P03', shortTarget('p/P03') ?? REDIRECT_ROOT + 'p/P03'],
    // 关掉脚本时 404 页拿不到原路径，只能落到新站首页
    ['关掉脚本：不存在的路径', SITE_ROOT + 'no-such-page/x', REDIRECT_ROOT],
  ]
  for (const [name, from, expect] of noJs) {
    const got = await landOn(from, { scripts: false })
    if (got !== expect) errs.push(`${name}\n    应到 ${decodeURIComponent(expect)}\n    实际 ${decodeURIComponent(got) || '没跳走'}`)
  }
  await page.send('Emulation.setScriptExecutionDisabled', { value: false })

  const total = cases.length + noJs.length
  if (errs.length) {
    console.error(`旧地址跳转验收未通过（${errs.length}/${total} 项）：\n- ` + errs.join('\n- '))
    process.exitCode = 1
  } else {
    const pages = cases.length - extra.length - 1
    console.log(`✓ 旧地址跳转验收通过：${pages} 个页面 + ${extra.length + 1} 个查询参数/锚点/旧路径用例 + ${noJs.length} 个关脚本用例，全部落到 ${REDIRECT_ROOT} 下的对应地址` +
      (NEW_DIST ? '（短链连第二跳一起验到条目页）' : '（只验第一跳）'))
  }
} finally {
  if (ctx) await closeBrowser(ctx)
  try { fs.rmSync(userDataDir, { recursive: true, maxRetries: 6, retryDelay: 120 }) } catch {}
}
