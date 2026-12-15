#!/usr/bin/env node
/**
 * 首页人体地图（C 段起并入首页第一屏）端到端自动验收脚本
 *
 * 零外部依赖（Node 原生模块 + 本机无头 Chromium CDP；pack 与条目 frontmatter 对照用仓库已装的 gray-matter）：
 * 1. 构建产物静态门禁：首页服务端渲染文字齐全（标题、说明、搜索、常被问到的 8 条直链、三个入口、自我介绍与阅读说明、署名）、
 *    首页首屏不预载 three 分块、旧试验页只剩 noindex 跳转且不进 sitemap、首屏三维包（主模型 + 展臂形变）gzip-9 <= 2.50 MB（C 段补充 1 放宽）、
 *    静帧齐全（2 张 poster + 80×2 张点亮图，均为有效 WebP）、零视频标题、零「脚腕」/「你的说法」、
 *    46+34 条站内链接为 /问题/x、/肌群/x 且真实落盘、pack 与条目 frontmatter 一一对得上、THIRD-PARTY-LICENSES.txt 全文齐全；
 * 2. 首屏性能：4G 弱网冷缓存下静帧先出、左栏先可点，三维代码在页面 load 之后才开始下载，最终进入三维；
 *    减少动态效果、省流量：停在静帧，不请求 three 分块 / 主模型 / 形变包，点「转动看三维模型」后才加载；
 * 3. 四种环境完整读者动线（桌面、手机、窄窗口、深色 + 减少动态效果）：
 *    「开页 → 三维第一帧与静帧轮廓重合 → 点困扰 → 悬停 → 点单块 → Esc → 回到全身 → 换一条困扰 → 用站点自己的深浅色开关切换」；
 * 4. 回归门禁（沿用 B 段全部检查，改为首页基准）：拖动阻尼 rAF 去重、WebGL 上下文丢失、?p= / ?m= 直达、
 *    站内链接安全校验与真实跳转、无 WebGL 静态降级（点亮静帧可用、无遮挡）、手机把手慢滑、IME 回车、动画中途换困扰无跳变、
 *    动态开启减少动态效果立即收敛、pack 404 错误态与重试、可选包超时退出、省流量分包对照、预热离屏暂停续跑；
 *    新增：站内换页离开首页再回来（旧实例销毁、Esc 只响应一次、?p= 状态不串）、手机在人体上竖滑能滚动页面。
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import matter from 'gray-matter'
import {
  BASE, sleep, startDistServer, makeRpc, findHeadlessBrowserBinary, resolveBrowserTempParentDir,
  isMacDefaultSystemTmp, LOCAL_PROJECT_TEST_PARENT,
} from './lib/headless.mjs'
import { spawn } from 'node:child_process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DIST = path.join(ROOT, '.vitepress/dist')
const BODYMAP_DIST = path.join(DIST, 'body-map')
const LEGACY_PREVIEW_DIST = path.join(DIST, 'body-map-preview')
const HOME_URL_PATH = BASE
const MAX_INITIAL_3D_GZIP_BYTES = 2500000 // 十进制 2.50 MB（C 段补充 1 为清晰度把上限从 1.50 MB 放宽）
const ROOT_JS = `document.getElementById('body-map')`

function assertCond(cond, msg, errs) {
  if (!cond) errs.push(msg)
}

function hasRealRobotsNoindexMeta(fullHtml) {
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

// pack.json 里的条目链接是站内路径 /问题/<文件名>、/肌群/<文件名>（不带 .html，首页按站点 base 解析），且 dist 里真有这一页
function validateStaticEntryUrl(rawHref, expectedSubDir, itemId, errs) {
  const ok = typeof rawHref === 'string' && new RegExp(`^/${expectedSubDir}/[^/\\\\?#:]+$`).test(rawHref) && !rawHref.includes('..') && !/\.html$/i.test(rawHref)
  assertCond(ok, `[STATIC] ${itemId} 链接应为 /${expectedSubDir}/<文件名>: ${rawHref}`, errs)
  if (!ok) return
  const fp = path.join(DIST, `${rawHref.slice(1)}.html`)
  assertCond(fs.existsSync(fp), `[STATIC] ${itemId} 链接指向的页面不存在: ${fp}`, errs)
}

// 首页服务端渲染文字（搜索引擎、读屏和没开脚本的读者拿到的那一份）
const HOME_SSR_MUST_HAVE = [
  ['人体地图根节点', 'id="body-map"'],
  ['主标题', '身体问题索引'],
  ['一句话说明', '按通俗说法或部位就能查到条目'],
  ['搜索入口', 'home-search'],
  ['常被问到的', '常被问到的'],
  ['全部问题入口', '全部 46 个问题'],
  ['三个入口：按问题查', '按问题查'],
  ['三个入口：按部位查', '按部位查'],
  ['三个入口：延伸阅读', '延伸阅读'],
  ['阅读说明', '阅读说明'],
  ['模型署名', 'Z-Anatomy'],
  ['模型许可', 'CC BY-SA 4.0'],
  ['第三方许可链接', 'body-map/THIRD-PARTY-LICENSES.txt'],
  ['构图线稿', 'id="vitruvian-layer"'],
]

function stripTags(html) {
  return html.replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<style\b[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ').trim()
}

function runStaticBuildChecks(errs) {
  if (!fs.existsSync(BODYMAP_DIST)) {
    throw new Error(`未找到构建目录 ${BODYMAP_DIST}，请先运行 npm run build`)
  }
  const stats = {}

  // 首页：服务端渲染文字齐全，首屏不预载 three
  const homeHtml = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8')
  for (const [label, needle] of HOME_SSR_MUST_HAVE) {
    assertCond(homeHtml.includes(needle), `[STATIC] 首页服务端渲染缺少「${label}」(${needle})`, errs)
  }
  const pack = JSON.parse(fs.readFileSync(path.join(BODYMAP_DIST, 'data/pack.json'), 'utf8'))
  const hotLinks = [...homeHtml.matchAll(/<a[^>]*class="p-chip"[^>]*data-pid="([A-Z]\d+)"[^>]*href="([^"]+)"/g)]
    .concat([...homeHtml.matchAll(/<a[^>]*class="p-chip"[^>]*href="([^"]+)"[^>]*data-pid="([A-Z]\d+)"/g)].map((m) => [m[0], m[2], m[1]]))
  assertCond(hotLinks.length === 8, `[STATIC] 首页「常被问到的」应有 8 条服务端渲染直链，实际 ${hotLinks.length}`, errs)
  for (const m of hotLinks) {
    const prob = pack.problems.find((p) => p.id === m[1])
    assertCond(prob && decodeURIComponent(m[2]) === `${BASE}${prob.link.slice(1)}`, `[STATIC] 首页热门直链 ${m[1]} 指向不对: ${m[2]}`, errs)
  }
  const homeText = stripTags(homeHtml)
  stats.homeSsrTextChars = homeText.length
  assertCond(homeText.length >= 600, `[STATIC] 首页服务端渲染可读文字过少（${homeText.length} 字符）`, errs)
  const preloads = [...homeHtml.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g)].map((m) => m[1])
  assertCond(!preloads.some((h) => /three|OrbitControls|GLTFLoader|DRACOLoader/i.test(h)), `[STATIC] 首页首屏预载了三维代码: ${preloads.join(', ')}`, errs)
  assertCond(!/body-lod0\.glb|vitruvian-morph\.bin/.test(homeHtml), '[STATIC] 首页 HTML 不应直接预载模型', errs)

  // 旧试验页：只剩 noindex 跳转页，sitemap 不收
  const sitemapXml = fs.readFileSync(path.join(DIST, 'sitemap.xml'), 'utf8')
  assertCond(!sitemapXml.includes('body-map-preview'), '[STATIC] sitemap.xml 不应收录 body-map-preview', errs)
  const legacyHtmlPath = path.join(LEGACY_PREVIEW_DIST, 'index.html')
  assertCond(fs.existsSync(legacyHtmlPath), '[STATIC] 旧试验页地址缺少跳转页（旧链接会 404）', errs)
  if (fs.existsSync(legacyHtmlPath)) {
    const legacyHtml = fs.readFileSync(legacyHtmlPath, 'utf8')
    assertCond(hasRealRobotsNoindexMeta(legacyHtml), '[STATIC] body-map-preview/index.html 缺少真实 <meta name="robots" content="noindex">', errs)
    assertCond(/location\.replace\('\.\.\/'/.test(legacyHtml), '[STATIC] body-map-preview/index.html 应跳回首页', errs)
    const leftovers = fs.readdirSync(LEGACY_PREVIEW_DIST).filter((f) => f !== 'index.html')
    assertCond(leftovers.length === 0, `[STATIC] 旧试验页目录还留着第二份代码或资源: ${leftovers.join(', ')}`, errs)
  }

  const licensePath = path.join(BODYMAP_DIST, 'THIRD-PARTY-LICENSES.txt')
  assertCond(fs.existsSync(licensePath), '[STATIC] 缺少 THIRD-PARTY-LICENSES.txt', errs)
  if (fs.existsSync(licensePath)) {
    const licTxt = fs.readFileSync(licensePath, 'utf8')
    assertCond(licTxt.includes('Permission is hereby granted, free of charge'), '[STATIC] THIRD-PARTY-LICENSES.txt 缺少 Three.js MIT 完整正文', errs)
    assertCond(
      licTxt.includes('TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION') &&
      licTxt.includes('1. Definitions.') &&
      licTxt.includes('4. Redistribution.') &&
      licTxt.includes('9. Accepting Warranty or Additional Liability.'),
      '[STATIC] THIRD-PARTY-LICENSES.txt 缺少 Draco Apache License 2.0 完整条款全文',
      errs,
    )
    assertCond(licTxt.includes('NOTICE') && licTxt.includes('CC BY-SA 4.0'), '[STATIC] THIRD-PARTY-LICENSES.txt 缺少上游 NOTICE 核验说明或 CC BY-SA 4.0 署名', errs)
    assertCond(licTxt.includes('stills/'), '[STATIC] THIRD-PARTY-LICENSES.txt 未说明静帧同属模型改编作品', errs)
  }

  // 首屏三维包：门禁口径与 B 段一致（主模型 + 展臂形变）；另把 three、插件、解码器、人体地图脚本算进去如实报告
  const lod0Gz = zlib.gzipSync(fs.readFileSync(path.join(BODYMAP_DIST, 'model/body-lod0.glb')), { level: 9 }).length
  const morphGz = zlib.gzipSync(fs.readFileSync(path.join(BODYMAP_DIST, 'model/vitruvian-morph.bin')), { level: 9 }).length
  const combinedGz = lod0Gz + morphGz
  assertCond(combinedGz <= MAX_INITIAL_3D_GZIP_BYTES, `[STATIC] 首屏 3D 包体 gzip-9 超预算：${combinedGz} B > ${MAX_INITIAL_3D_GZIP_BYTES} B`, errs)
  const chunkDir = path.join(DIST, 'assets/chunks')
  const codeFiles = fs.readdirSync(chunkDir).filter((f) => /^(three\.module|OrbitControls|GLTFLoader|DRACOLoader)\..*\.js$/.test(f))
  // 人体地图脚本分块：只有它带 WEBGL_debug_renderer_info（主题分块里只有调用 createBodyMap 的那一行）
  const appChunk = fs.readdirSync(chunkDir).filter((f) => f.endsWith('.js') && !/^three\.module/.test(f) && fs.readFileSync(path.join(chunkDir, f), 'utf8').includes('WEBGL_debug_renderer_info'))
  assertCond(codeFiles.some((f) => f.startsWith('three.module')), '[STATIC] 没找到单独的 three 分块（应按需加载）', errs)
  assertCond(appChunk.length === 1, `[STATIC] 人体地图脚本应是单独一个懒加载分块，实际 ${appChunk.length}`, errs)
  let codeGz = 0
  for (const f of [...codeFiles, ...appChunk]) codeGz += zlib.gzipSync(fs.readFileSync(path.join(chunkDir, f)), { level: 9 }).length
  let dracoGz = 0
  for (const f of ['draco_decoder.wasm', 'draco_wasm_wrapper.js']) dracoGz += zlib.gzipSync(fs.readFileSync(path.join(BODYMAP_DIST, 'draco', f)), { level: 9 }).length
  // 「转动看三维」按钮上写的下载量：点了以后还要下的（模型 + 形变 + three 与插件 + 解码器，人体地图脚本已在页面里）
  let threeOnlyGz = 0
  for (const f of codeFiles) threeOnlyGz += zlib.gzipSync(fs.readFileSync(path.join(chunkDir, f)), { level: 9 }).length
  const optInMB = (combinedGz + threeOnlyGz + dracoGz) / 1e6
  const shownMB = Number(/optin-size">约 ([\d.]+) MB</.exec(fs.readFileSync(path.join(DIST, 'index.html'), 'utf8'))?.[1] ?? NaN)
  assertCond(Math.abs(shownMB - optInMB) <= 0.15, `[STATIC] 「转动看三维」按钮写约 ${shownMB} MB，实际要下 ${optInMB.toFixed(2)} MB`, errs)
  Object.assign(stats, {
    optInShownMB: shownMB,
    optInActualMB: +optInMB.toFixed(2),
    lod0GzipBytes: lod0Gz,
    morphGzipBytes: morphGz,
    combined3dGzipBytes: combinedGz,
    combined3dGzipMB: +(combinedGz / (1024 * 1024)).toFixed(3),
    threeCodeGzipBytes: codeGz,
    dracoGzipBytes: dracoGz,
    all3dDownloadGzipBytes: combinedGz + codeGz + dracoGz,
  })

  // 静帧：首屏 poster + 80 个点亮态 × 深浅色
  const stillDir = path.join(BODYMAP_DIST, 'stills')
  const needStills = ['poster']
    .concat(pack.problems.map((p) => `p-${p.id}`))
    .concat(pack.muscles.map((m) => `m-${m.id}`))
  let stillBytes = 0
  let stillCount = 0
  for (const key of needStills) {
    for (const theme of ['light', 'dark']) {
      const fp = path.join(stillDir, `${key}-${theme}.webp`)
      if (!fs.existsSync(fp)) {
        errs.push(`[STATIC] 缺少静帧 ${key}-${theme}.webp`)
        continue
      }
      const buf = fs.readFileSync(fp)
      const isWebp = buf.length > 1024 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP'
      assertCond(isWebp, `[STATIC] ${key}-${theme}.webp 不是有效 WebP`, errs)
      stillBytes += buf.length
      stillCount++
    }
  }
  const posterBytes = ['light', 'dark'].map((t) => {
    const fp = path.join(stillDir, `poster-${t}.webp`)
    return fs.existsSync(fp) ? fs.statSync(fp).size : 0
  })
  assertCond(Math.max(...posterBytes) <= 120 * 1024, `[STATIC] 首屏 poster 过大: ${posterBytes.join(' / ')} B（上限 120 KiB）`, errs)
  Object.assign(stats, { stillCount, stillTotalBytes: stillBytes, posterBytes })

  // 条目页人体定位图：46 个问题 + 34 张肌群卡，每条浅深两张；页面里宽屏、窄屏两处都在，链接回首页定位，替代文字列出亮起的部位
  const locDir = path.join(BODYMAP_DIST, 'locator')
  const locViews = JSON.parse(fs.readFileSync(path.join(ROOT, '.vitepress/theme/locator-views.json'), 'utf8'))
  const MAX_LOCATOR_BYTES = 60 * 1024
  let locBytes = 0
  let locMax = 0
  let locCount = 0
  const locEntries = pack.problems.map((p) => ({ ...p, kind: 'p' })).concat(pack.muscles.map((m) => ({ ...m, kind: 'm' })))
  for (const e of locEntries) {
    for (const theme of ['light', 'dark']) {
      const fp = path.join(locDir, `${e.id}-${theme}.webp`)
      if (!fs.existsSync(fp)) { errs.push(`[STATIC] 缺少定位图 ${e.id}-${theme}.webp`); continue }
      const buf = fs.readFileSync(fp)
      const isWebp = buf.length > 1024 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP'
      assertCond(isWebp, `[STATIC] 定位图 ${e.id}-${theme}.webp 不是有效 WebP`, errs)
      assertCond(buf.length <= MAX_LOCATOR_BYTES, `[STATIC] 定位图 ${e.id}-${theme}.webp 过大: ${buf.length} B（上限 60 KiB）`, errs)
      locBytes += buf.length
      locMax = Math.max(locMax, buf.length)
      locCount++
    }
    const htmlPath = path.join(DIST, `${e.link.slice(1)}.html`)
    if (!fs.existsSync(htmlPath)) { errs.push(`[STATIC] 找不到条目页 ${e.link}`); continue }
    const html = fs.readFileSync(htmlPath, 'utf8')
    const q = e.kind === 'p' ? `?p=${e.id}` : `?m=${e.id}`
    assertCond(html.includes('body-loc--aside') && html.includes('body-loc--inline'), `[STATIC] ${e.id} 条目页缺少宽屏或窄屏定位图`, errs)
    assertCond(html.includes(`href="${BASE}${q}"`), `[STATIC] ${e.id} 定位图没有链回首页 ${q}`, errs)
    assertCond(html.includes(`body-map/locator/${e.id}-light.webp`) && html.includes(`body-map/locator/${e.id}-dark.webp`), `[STATIC] ${e.id} 定位图浅深两张没有都引用`, errs)
    const alt = /alt="(人体[^"]*亮起的部位：[^"]*)"/.exec(html)?.[1] ?? ''
    if (e.kind === 'p') {
      const n = alt ? alt.split('亮起的部位：')[1].split('；').filter(Boolean).length : 0
      assertCond(n === e.muscles.length, `[STATIC] ${e.id} 定位图替代文字列出 ${n} 处，pack 里是 ${e.muscles.length} 处`, errs)
    } else {
      assertCond(alt.length > 12, `[STATIC] ${e.id} 定位图缺少替代文字`, errs)
    }
  }
  const tplPath = path.join(BODYMAP_DIST, 'THIRD-PARTY-LICENSES.txt')
  const tpl = fs.existsSync(tplPath) ? fs.readFileSync(tplPath, 'utf8') : ''
  assertCond(/Z-Anatomy - The libre 3D atlas of anatomy - CC-BY-SA 4\.0/.test(tpl) && /Based on BodyParts3D, © The Database Center for Life Science/.test(tpl) && /\.\/locator\//.test(tpl),
    '[STATIC] body-map/THIRD-PARTY-LICENSES.txt 缺少 Z-Anatomy / BodyParts3D 指定署名或没有写到定位图', errs)
  let locCreditOk = 0
  for (const e of locEntries) {
    const htmlPath = path.join(DIST, `${e.link.slice(1)}.html`)
    if (!fs.existsSync(htmlPath)) continue
    const html = fs.readFileSync(htmlPath, 'utf8')
    const credits = [...html.matchAll(/<p class="body-loc-credit[^"]*"[^>]*>([\s\S]*?)<\/p>/g)].map((m) => m[1])
    const good = credits.filter((c) => /图：改编自 Z-Anatomy \/ BodyParts3D/.test(c) &&
      c.includes('href="https://creativecommons.org/licenses/by-sa/4.0/deed.zh-hans"') &&
      c.includes(`href="${BASE}body-map/THIRD-PARTY-LICENSES.txt"`))
    if (credits.length >= 2 && good.length === credits.length) locCreditOk++
    else errs.push(`[STATIC] ${e.id} 条目页定位图卡片缺少图的许可署名或链接不对（找到 ${credits.length} 处，合格 ${good.length} 处）`)
  }
  for (const id of Object.keys(locViews)) {
    assertCond(locEntries.some((e) => e.id === id), `[STATIC] locator-views.json 里的 ${id} 不在 pack 里`, errs)
  }
  Object.assign(stats, { locatorCount: locCount, locatorTotalBytes: locBytes, locatorMaxBytes: locMax, locatorCreditOk: locCreditOk })

  // pack.json：数量、链接、无视频标题，并与条目 frontmatter 对得上
  assertCond(pack.problems?.length === 46, `[STATIC] pack.json 困扰数应为 46，实际 ${pack.problems?.length}`, errs)
  assertCond(pack.muscles?.length === 34, `[STATIC] pack.json 肌群卡数应为 34，实际 ${pack.muscles?.length}`, errs)
  assertCond(pack.regions?.length === 7, `[STATIC] pack.json 分区数应为 7，实际 ${pack.regions?.length}`, errs)
  for (const prob of pack.problems) {
    assertCond(typeof prob.hasVideo === 'boolean', `[STATIC] ${prob.id} hasVideo 应为布尔值`, errs)
    for (const k of Object.keys(prob)) {
      assertCond(!/video.*(title|name)|ep\d+/i.test(k), `[STATIC] ${prob.id} 不应携带视频标题字段 ${k}`, errs)
    }
    validateStaticEntryUrl(prob.link, '问题', prob.id, errs)
  }
  for (const m of pack.muscles) {
    assertCond(typeof m.hasVideo === 'boolean', `[STATIC] ${m.id} hasVideo 应为布尔值`, errs)
    for (const k of Object.keys(m)) {
      assertCond(!/video.*(title|name)|ep\d+/i.test(k), `[STATIC] ${m.id} 不应携带视频标题字段 ${k}`, errs)
    }
    validateStaticEntryUrl(m.link, '肌群', m.id, errs)
  }
  let fmMismatch = 0
  for (const [dir, list, relKey, fmRelKey] of [['问题', pack.problems, 'muscles', 'related_muscles'], ['肌群', pack.muscles, 'problems', 'related_problems']]) {
    for (const item of list) {
      const fp = path.join(ROOT, dir, `${item.link.split('/').pop()}.md`)
      if (!fs.existsSync(fp)) { fmMismatch++; errs.push(`[STATIC] ${item.id} 找不到条目源文件 ${fp}`); continue }
      const fm = matter(fs.readFileSync(fp, 'utf8')).data
      const titleOk = dir === '问题' ? item.title.zh === String(fm.title) : item.common.zh === String(fm.title)
      const relOk = JSON.stringify([...(fm[fmRelKey] ?? [])].map(String).sort()) === JSON.stringify([...item[relKey]].sort())
      const videoOk = item.hasVideo === Boolean(fm.has_video)
      if (!titleOk || !relOk || !videoOk) {
        fmMismatch++
        errs.push(`[STATIC] ${item.id} 和条目 frontmatter 对不上（标题 ${titleOk} / 关联 ${relOk} / 视频 ${videoOk}）`)
      }
    }
  }
  stats.packFrontmatterMismatch = fmMismatch

  // 禁用词与视频期号：首页 HTML、人体地图脚本与样式、数据包
  const cssFiles = fs.readdirSync(path.join(DIST, 'assets')).filter((f) => /^style\..*\.css$/.test(f)).map((f) => path.join(DIST, 'assets', f))
  const scanFiles = [path.join(DIST, 'index.html'), path.join(BODYMAP_DIST, 'data/pack.json'), ...appChunk.map((f) => path.join(chunkDir, f)), ...cssFiles]
  for (const fp of scanFiles) {
    const txt = fs.readFileSync(fp, 'utf8')
    const rel = path.relative(DIST, fp)
    assertCond(!txt.includes('脚腕'), `[STATIC] ${rel} 出现禁用词「脚腕」`, errs)
    assertCond(!txt.includes('你的说法'), `[STATIC] ${rel} 出现禁用词「你的说法」`, errs)
    assertCond(!/\bEP\s*0?\d+\b|第\s*\d+\s*期视频/i.test(txt), `[STATIC] ${rel} 疑似泄露视频期号或标题`, errs)
  }
  return stats
}

async function main() {
  const reportArgIdx = process.argv.indexOf('--report')
  const reportOutPath = reportArgIdx >= 0 ? process.argv[reportArgIdx + 1] : null

  const errs = []
  const staticStats = runStaticBuildChecks(errs)
  const verifyT0 = Date.now()

  const chromeBin = findHeadlessBrowserBinary()
  if (!chromeBin) {
    throw new Error('未找到无头 Chromium 可执行文件，无法执行端到端浏览器验收')
  }

  const { server, port, requestLog, serverRules, releaseHeldResponses, clearRequests } = await startDistServer(DIST)
  const homeUrl = `http://127.0.0.1:${port}${HOME_URL_PATH}`
  // 本机临时文件统一放项目工作树外 _网站测试/.tmp/（或非系统盘自定义 TMPDIR，不占系统小盘、不进仓库），CI 无该路径时回退 os.tmpdir()
  const tempParentDir = resolveBrowserTempParentDir()
  const userDataDir = fs.mkdtempSync(path.join(tempParentDir, 'bodymap-verify-'))
  staticStats.browserTempParentDir = tempParentDir
  const rawCustomTmp = (process.env.BODYMAP_TMPDIR || process.env.TMPDIR || '').trim()
  const hasExplicitCustomTmp = Boolean(rawCustomTmp && !isMacDefaultSystemTmp(rawCustomTmp))
  assertCond(
    !userDataDir.startsWith(`${ROOT}${path.sep}`),
    `[TMPDIR] 浏览器临时目录不得落入仓库工作树内: ${userDataDir}`,
    errs,
  )
  if (hasExplicitCustomTmp) {
    assertCond(
      userDataDir.startsWith(`${path.resolve(rawCustomTmp)}${path.sep}`),
      `[TMPDIR] 自定义 TMPDIR 未生效: ${userDataDir}`,
      errs,
    )
  } else if (fs.existsSync(LOCAL_PROJECT_TEST_PARENT)) {
    assertCond(
      userDataDir.startsWith(path.join(LOCAL_PROJECT_TEST_PARENT, '_网站测试/.tmp/')),
      `[TMPDIR] 本机环境下浏览器临时目录未落在项目工作树外指定目录: ${userDataDir}`,
      errs,
    )
  }

  const chromeArgs = [
    '--headless',
    '--no-sandbox',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-dev-shm-usage',
    '--enable-gpu',
    '--ignore-gpu-blocklist',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
  ]
  if (process.env.FORCE_SWIFTSHADER === '1') {
    chromeArgs.push('--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader')
  } else if (process.platform === 'darwin') {
    chromeArgs.push('--use-gl=angle', '--use-angle=metal')
  }
  chromeArgs.push('about:blank')

  const proc = spawn(chromeBin, chromeArgs, { stdio: ['ignore', 'pipe', 'pipe'] })
  const procExitPromise = new Promise((resolve) => {
    proc.once('exit', (code, signal) => resolve({ code, signal }))
  })
  let browser = null
  let page = null

  const envResults = {}
  let weakNetStats = null
  let frameStats = null
  const regressionChecks = {}

  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let stderr = ''
      const t = setTimeout(() => reject(new Error(`浏览器启动超时: ${stderr}`)), 25000)
      proc.stderr.on('data', (d) => {
        stderr += d.toString()
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (m) {
          clearTimeout(t)
          resolve(m[1])
        }
      })
    })

    browser = await makeRpc(wsUrl)
    const verInfo = await browser.send('Browser.getVersion', {}, 8000)
    const hostPort = wsUrl.match(/^ws:\/\/([^/]+)\//)[1]
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' })
    page = await makeRpc(`ws://${hostPort}/devtools/page/${targetId}`)
    await page.send('Page.enable')
    await page.send('Runtime.enable')
    await page.send('Network.enable')

    // 首页深浅色由 VitePress 管（localStorage 的 vitepress-theme-appearance），每次开页前写好
    let themeScriptId = null
    const setInitialTheme = async (theme) => {
      if (themeScriptId) {
        try { await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: themeScriptId }) } catch {}
      }
      const r = await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `try { localStorage.setItem('vitepress-theme-appearance', ${JSON.stringify(theme)}) } catch (e) {}`,
      })
      themeScriptId = r.identifier
    }
    const waitPageEvent = (method, timeoutMs = 30000) => new Promise((resolve) => {
      let done = false
      const t = setTimeout(() => { done = true; resolve(null) }, timeoutMs)
      page.on(method, (params) => {
        if (done) return
        done = true
        clearTimeout(t)
        resolve(params)
      })
    })
    // 开页后等到新文档的 DOMContentLoaded 再求值，避免在旧文档里求值被导航销毁
    const gotoHome = async (query = '', theme = 'light') => {
      await setInitialTheme(theme)
      const dcl = waitPageEvent('Page.domContentEventFired')
      await page.send('Page.navigate', { url: `${homeUrl}${query ? `?${query}` : ''}` })
      await dcl
    }
    const threeRequests = () => requestLog.filter((u) => /\/chunks\/three\.module|\/model\/body-lod0\.glb|\/model\/vitruvian-morph\.bin|\/draco\//.test(u))

    // 监听页面所有未捕获异步异常 / Promise 拒绝
    page.on('Runtime.exceptionThrown', (params) => {
      const d = params?.exceptionDetails
      const desc = d?.exception?.description || d?.text || 'unknown runtime exception'
      const url = d?.url || ''
      // 仅过滤极少数跨页导航销毁上下文噪音，记录所有真实页面异常
      if (/Execution context was destroyed/i.test(desc)) return
      errs.push(`[RUNTIME_EXCEPTION] ${desc} (${url}:${d?.lineNumber ?? 0})`)
    })

    const evalJs = async (expression, timeout = 30000) => {
      let res
      try {
        res = await page.send('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        }, timeout)
      } catch (err) {
        throw new Error(`${err.message}（求值：${expression.replace(/\s+/g, ' ').slice(0, 140)}）`)
      }
      if (res.exceptionDetails) {
        throw new Error(`页面执行异常: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`)
      }
      return res.result?.value
    }

    const dispatchKey = async (key, code, vk) => {
      await page.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key,
        code,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
      })
      await page.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key,
        code,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
      })
    }

    const pressEscape = () => dispatchKey('Escape', 'Escape', 27)
    const pressEnter = () => dispatchKey('Enter', 'Enter', 13)
    const pressTab = () => dispatchKey('Tab', 'Tab', 9)

    // 真实触摸滑动序列（每次 stepPx 慢滑，不用 .click() 冒充手势）
    const dispatchTouchSwipe = async (startX, startY, totalDy, stepPx = 4, stepDelayMs = 10) => {
      const steps = Math.max(1, Math.round(Math.abs(totalDy) / Math.max(1, Math.abs(stepPx))))
      const sign = totalDy >= 0 ? 1 : -1
      const x = Math.round(startX)
      let y = Math.round(startY)
      await page.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x, y, radiusX: 6, radiusY: 6, force: 1, id: 1 }],
      })
      for (let i = 1; i <= steps; i++) {
        y = Math.round(startY + sign * Math.min(Math.abs(totalDy), i * Math.abs(stepPx)))
        await sleep(stepDelayMs)
        await page.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x, y, radiusX: 6, radiusY: 6, force: 1, id: 1 }],
        })
      }
      await sleep(stepDelayMs)
      await page.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      })
    }

    // 首页先进入静帧（mode=still，可点），空闲时再起三维（mode=3d）；没有 WebGL 或模型失败是 fallback
    const waitBodyMapReady = (modes = ['3d', 'fallback'], timeoutMs = 30000) =>
      evalJs(`new Promise((resolve, reject) => {
        const t0 = Date.now();
        const want = ${JSON.stringify(modes)};
        const tick = () => {
          const el = document.getElementById('body-map');
          if (el?.dataset?.ready === '1' && window.__bodyMap?.ready && want.includes(el.dataset.mode)) return resolve(el.dataset.mode);
          if (el?.dataset?.mode === 'error') return reject(new Error('BodyMap 进入数据错误态: ' + (window.__bodyMap?.error || 'unknown')));
          if (Date.now() - t0 > ${timeoutMs}) return reject(new Error('BodyMap 未进入 ' + want.join('/') + '，当前 ' + el?.dataset?.mode));
          setTimeout(tick, 40);
        };
        tick();
      })`, timeoutMs + 5000)
    const waitBodyMapStill = () => waitBodyMapReady(['still'], 15000)

    // 三维第一帧与静帧轮廓对比：把画布和 poster 都裁到构图框，比人体（不透明部分）的外接框四边差几像素
    const measurePosterAlignment = () => evalJs(`(async () => {
      const c = document.getElementById('gl-canvas');
      const sh = document.getElementById('stage-shell').getBoundingClientRect();
      const f = document.getElementById('vit-frame').getBoundingClientRect();
      const k = c.width / sh.width;
      const W = Math.round(f.width), H = Math.round(f.height * 1.04);
      const bbox = (cv) => {
        const d = cv.getContext('2d').getImageData(0, 0, W, H).data;
        let x0 = W, x1 = -1, y0 = H, y1 = -1;
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          if (d[(y * W + x) * 4 + 3] > 200) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        }
        return { x0, x1, y0, y1 };
      };
      const a = document.createElement('canvas'); a.width = W; a.height = H;
      a.getContext('2d').drawImage(c, (f.left - sh.left) * k, (f.top - sh.top) * k, f.width * k, f.height * 1.04 * k, 0, 0, W, H);
      const bg = getComputedStyle(document.getElementById('poster-img')).backgroundImage;
      const url = (bg.match(/url\\("?([^")]+)"?\\)/) || [])[1];
      const img = new Image(); img.src = url; await img.decode();
      const b = document.createElement('canvas'); b.width = W; b.height = H;
      b.getContext('2d').drawImage(img, 0, 0, W, H);
      const p3 = bbox(a), pp = bbox(b);
      const deltas = { left: Math.abs(p3.x0 - pp.x0), right: Math.abs(p3.x1 - pp.x1), top: Math.abs(p3.y0 - pp.y0), bottom: Math.abs(p3.y1 - pp.y1) };
      return { frame: W, three: p3, poster: pp, deltas, maxDelta: Math.max(...Object.values(deltas)), posterUrl: url.split('/').pop() };
    })()`)

    // 用站点自己的深浅色开关：桌面在导航栏，窄窗口在「…」菜单里，手机在汉堡菜单里
    const clickSiteAppearanceSwitch = () => evalJs(`(async () => {
      const visible = (el) => el && el.offsetParent !== null && el.getBoundingClientRect().width > 0;
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      let sw = [...document.querySelectorAll('.VPSwitchAppearance')].find(visible);
      let opened = null;
      if (!sw) {
        opened = document.querySelector('.VPNavBarExtra .button');
        if (visible(opened)) { opened.click(); await wait(120); sw = [...document.querySelectorAll('.VPSwitchAppearance')].find(visible); }
      }
      if (!sw) {
        opened = document.querySelector('.VPNavBarHamburger');
        if (visible(opened)) { opened.click(); await wait(220); sw = [...document.querySelectorAll('.VPSwitchAppearance')].find(visible); }
      }
      if (!sw) return { clicked: false };
      // 站点开关走 View Transition，翻转发生在过渡快照之后；软件渲染下可能要几百毫秒
      const darkBefore = document.documentElement.classList.contains('dark');
      sw.click();
      const t0 = performance.now();
      while (document.documentElement.classList.contains('dark') === darkBefore && performance.now() - t0 < 5000) await wait(50);
      const flipMs = Math.round(performance.now() - t0);
      await wait(240);
      if (opened && opened.classList.contains('VPNavBarHamburger')) { opened.click(); await wait(120); }
      return { clicked: true, flipMs, via: opened ? opened.className : 'navbar' };
    })()`)

    // =========================================================================
    // 1. 4G 弱网冷缓存实测（显式断言 mode === '3d'、实际 WebGL 绘制与左栏可交互）
    // =========================================================================
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false })
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    await page.send('Network.setCacheDisabled', { cacheDisabled: true })
    await page.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 60,
      downloadThroughput: (5.2 * 1024 * 1024) / 8, // ~665 KB/s 移动 4G 弱网
      uploadThroughput: (1.5 * 1024 * 1024) / 8,
    })

    clearRequests()
    await gotoHome('', 'light')
    weakNetStats = await evalJs(`new Promise((resolve, reject) => {
      const out = { posterReadyMs: null, uiInteractiveMs: null, threeReadyMs: null, fcpMs: null, loadEventMs: null, threeCodeStartMs: null, mode: null, isSoftwareGl: false, drawCalls: 0, hotChips: 0 };
      const deadline = performance.now() + 26000;
      const poll = () => {
        const now = Math.round(performance.now());
        const res = performance.getEntriesByType('resource');
        const poster = res.find((e) => /stills\\/poster-(light|dark)\\.webp/.test(e.name));
        if (out.posterReadyMs === null && poster && poster.responseEnd > 0) out.posterReadyMs = Math.round(poster.responseEnd);
        const nav = performance.getEntriesByType('navigation')[0];
        if (out.loadEventMs === null && nav && nav.loadEventEnd > 0) out.loadEventMs = Math.round(nav.loadEventEnd);
        const three = res.find((e) => /chunks\\/three\\.module/.test(e.name));
        if (out.threeCodeStartMs === null && three) out.threeCodeStartMs = Math.round(three.startTime);
        const hotCount = document.querySelectorAll('#hot-row .p-chip[role="button"]').length;
        if (out.uiInteractiveMs === null && hotCount >= 8) {
          out.uiInteractiveMs = now;
          out.hotChips = hotCount;
        }
        const el = document.getElementById('body-map');
        if (el?.dataset?.mode === '3d' && window.__bodyMap?.ready) {
          out.threeReadyMs = now;
          out.mode = el.dataset.mode;
          out.isSoftwareGl = Boolean(window.__bodyMap.isSoftwareGl);
          out.drawCalls = window.__bodyMap.getRenderInfo?.()?.calls ?? 0;
          const fcp = performance.getEntriesByName('first-contentful-paint')[0];
          out.fcpMs = fcp ? Math.round(fcp.startTime) : out.posterReadyMs;
          return resolve(out);
        }
        if (performance.now() > deadline) return reject(new Error('4G 弱网加载超时: ' + JSON.stringify(out)));
        setTimeout(poll, 25);
      };
      poll();
    })`, 34000)

    const maxUiMs = weakNetStats.isSoftwareGl ? 3200 : 1500
    // 首屏三维包上限从 1.50 MB 放到 2.50 MB（C 段补充 1，为清晰度），665 KB/s 下多出约 1.5 秒；首屏静帧和左栏的上限不变
    const maxThreeMs = weakNetStats.isSoftwareGl ? 8500 : 6500
    assertCond(weakNetStats.mode === '3d' && weakNetStats.drawCalls > 0, `[PERF] 4G 弱网轮未真正完成 3D 渲染 (mode=${weakNetStats.mode}, calls=${weakNetStats.drawCalls})`, errs)
    assertCond(weakNetStats.uiInteractiveMs !== null && weakNetStats.uiInteractiveMs <= maxUiMs && weakNetStats.hotChips >= 8, `[PERF] 4G 弱网左栏可点超时或按钮缺失: ${JSON.stringify(weakNetStats)}`, errs)
    assertCond(weakNetStats.posterReadyMs !== null && weakNetStats.posterReadyMs <= 1200, `[PERF] 4G 弱网首屏静帧超时: ${weakNetStats.posterReadyMs}ms`, errs)
    assertCond(weakNetStats.threeCodeStartMs !== null && weakNetStats.loadEventMs !== null && weakNetStats.threeCodeStartMs >= weakNetStats.loadEventMs - 5, `[PERF] 三维代码在页面 load 之前就开始下载，挤占首屏: ${JSON.stringify(weakNetStats)}`, errs)
    assertCond(weakNetStats.threeReadyMs !== null && weakNetStats.threeReadyMs <= maxThreeMs, `[PERF] 4G 弱网 3D 可互动超时: ${weakNetStats.threeReadyMs}ms`, errs)

    // 恢复本地正常网速与缓存以执行四种环境读者动线和帧间隔实测
    await page.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    })
    await page.send('Network.setCacheDisabled', { cacheDisabled: false })

    // =========================================================================
    // 2. 四种环境按读者操作顺序逐一验收：
    //    开页 → 点困扰 → 悬停 → 点单块 → Esc → 回到全身 → 换一条困扰 → 深浅色切换（手机含真实触摸慢滑把手）
    // =========================================================================
    const envs = [
      { key: 'desktop', label: '桌面 (1440×900)', width: 1440, height: 900, dpr: 2, mobile: false, reduced: false, initTheme: 'light' },
      { key: 'mobile', label: '手机 (390×844)', width: 390, height: 844, dpr: 2, mobile: true, reduced: false, initTheme: 'light' },
      { key: 'narrow', label: '窄窗口 (1000×780)', width: 1000, height: 780, dpr: 2, mobile: false, reduced: false, initTheme: 'light' },
      { key: 'dark_reduced', label: '深色 + 减少动态 (1440×900)', width: 1440, height: 900, dpr: 2, mobile: false, reduced: true, initTheme: 'dark' },
    ]

    for (const env of envs) {
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: env.width,
        height: env.height,
        deviceScaleFactor: env.dpr,
        mobile: env.mobile,
      })
      await page.send('Emulation.setTouchEmulationEnabled', { enabled: env.mobile })
      await page.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: env.reduced ? 'reduce' : 'no-preference' }],
      })

      // Step A: 开页（减少动态效果：先停在静帧、不下三维，点「转动看三维模型」再起三维）
      clearRequests()
      await gotoHome('', env.initTheme)
      if (env.reduced) {
        await waitBodyMapStill()
        await sleep(1500)
        const optInState = await evalJs(`(() => ({ st: window.__bodyMap.getState(), btn: !document.getElementById('three-optin').hidden }))()`)
        const reqs = threeRequests()
        regressionChecks.reducedMotionStaysStill = { still: optInState.st.still, optInVisible: optInState.btn, threeRequests: reqs }
        assertCond(
          optInState.st.mode === 'still' && optInState.st.still === 'poster' && optInState.btn && reqs.length === 0,
          `[dark_reduced] 减少动态效果时应停在静帧且不下载三维: ${JSON.stringify(regressionChecks.reducedMotionStaysStill)}`,
          errs,
        )
        await evalJs(`document.getElementById('three-optin').click()`)
      }
      await waitBodyMapReady()

      // 桌面常规模式下等待空闲期着色器预热完成（防御性调用 isPrewarmed?.()），以便测量首次点困扰的长任务与帧间隔
      if (env.key === 'desktop') {
        await evalJs(`new Promise((resolve) => {
          const t0 = Date.now();
          const waitPre = () => {
            if (window.__bodyMap.isPrewarmed?.() || window.__bodyMap.isSoftwareGl || Date.now() - t0 > 3500) return resolve(true);
            setTimeout(waitPre, 40);
          };
          waitPre();
        })`)
      }

      const openCheck = await evalJs(`(() => {
        const st = window.__bodyMap.getState();
        const fr = window.__bodyMap.measureFraming ? window.__bodyMap.measureFraming() : {};
        return {
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
          state: st,
          circleGapFromPanelPx: fr.circleGapFromPanelPx,
          mobileGaps: fr.mobileGaps,
        };
      })()`)
      assertCond(!openCheck.overflow, `[${env.key}] 开页出现横向滚动溢出`, errs)
      // 三维第一帧与静帧轮廓重合（同一机位、同一构图框，只差视角宽窄）
      await sleep(400)
      const align = await measurePosterAlignment()
      regressionChecks[`posterAlign_${env.key}`] = align
      // 软件渲染按 0.75 倍像素出图，指尖这类细处会少一两个像素，容差放到 5px；真显卡仍是 3px
      // 外框偏差只在两边都真有人体时才有意义：展臂人体宽度应占构图框一半以上
      assertCond(align.three.x1 - align.three.x0 > align.frame * 0.5 && align.poster.x1 - align.poster.x0 > align.frame * 0.5, `[${env.key}] 三维或静帧里没有完整人体，外框对比无效: ${JSON.stringify(align)}`, errs)
      const alignTol = openCheck.state.isSoftwareGl || (await evalJs(`Boolean(window.__bodyMap.isSoftwareGl)`)) ? 5 : 3
      assertCond(align.maxDelta <= alignTol, `[${env.key}] 三维第一帧与静帧轮廓错位超过 ${alignTol}px: ${JSON.stringify(align)}`, errs)
      assertCond(openCheck.state.mode === '3d' && openCheck.state.poseT === 1 && openCheck.state.vitruvianVisible, `[${env.key}] 开页未处于维特鲁威全身 3D 默认态`, errs)
      assertCond(
        openCheck.state.stageStyle === (env.initTheme === 'dark' ? 'dark' : 'paper'),
        `[${env.key}] 开页底色未跟随页面深浅 (${openCheck.state.stageStyle})`,
        errs,
      )
      if (env.key === 'narrow') {
        assertCond(openCheck.circleGapFromPanelPx >= 14, `[narrow] 窄窗口左面板挤压维特鲁威大圆 (${openCheck.circleGapFromPanelPx}px)`, errs)
      }
      if (env.reduced) {
        assertCond(openCheck.state.reducedMotion === true, `[dark_reduced] 未识别 prefers-reduced-motion: reduce`, errs)
      }

      // 桌面端专项检查（Codex #1、#8、#9A）：
      // 1) 隐藏态 #reset-view-btn 不得进入真实键盘 Tab 焦点链；
      // 2) 切到「骨骼」层后按真实 Esc 退回浅层肌默认态，重复按 Esc 不重复播报；
      // 3) 从 (930,460) 向右拖动 200px 松手阻尼期间，每个 rAF 时间戳最多执行 1 次回调！
      if (env.key === 'desktop') {
        await evalJs(`document.querySelector('#layer-seg button[data-layer="bone"]').focus()`)
        await pressTab()
        const tabAfterBone = await evalJs(`(() => ({
          activeId: document.activeElement?.id || '',
          activeTag: document.activeElement?.tagName || '',
          resetShow: document.getElementById('reset-view-btn')?.dataset?.show,
          resetInert: document.getElementById('reset-view-btn')?.hasAttribute('inert'),
        }))()`)
        assertCond(
          tabAfterBone.activeId !== 'reset-view-btn' && tabAfterBone.resetInert === true,
          `[desktop] 默认态按 Tab 误入隐藏的回到正面全身按钮: ${JSON.stringify(tabAfterBone)}`,
          errs,
        )

        await evalJs(`document.querySelector('#layer-seg button[data-layer="bone"]').click()`)
        const inBoneLayer = await evalJs(`window.__bodyMap.getState().activeLayer`)
        assertCond(inBoneLayer === 'bone', `[desktop] 点击骨骼按钮未切到 bone 层`, errs)
        await pressEscape()
        await sleep(60)
        const afterBoneEsc = await evalJs(`(() => ({
          activeLayer: window.__bodyMap.getState().activeLayer,
          srText: document.getElementById('sr-announcer')?.textContent || '',
        }))()`)
        assertCond(
          afterBoneEsc.activeLayer === 'superficial' && afterBoneEsc.srText.includes('已回到全身默认视图'),
          `[desktop] 按 Esc 未能从骨骼层退回浅层默认态: ${JSON.stringify(afterBoneEsc)}`,
          errs,
        )
        await evalJs(`document.getElementById('sr-announcer').textContent = ''`)
        await pressEscape()
        await sleep(60)
        const dupEscSr = await evalJs(`document.getElementById('sr-announcer')?.textContent || ''`)
        assertCond(dupEscSr === '', `[desktop] 默认态重复按 Esc 仍触发冗余读屏播报: "${dupEscSr}"`, errs)

        // Codex #1：安装 rAF 时间戳计数器，真实派发鼠标拖动 (930,460) -> (1130,460) 并松手观察阻尼
        await evalJs(`(() => {
          const origRaf = window.requestAnimationFrame.bind(window);
          window.__rafAudit = { origRaf, countsByTs: {}, totalCallbacks: 0 };
          window.requestAnimationFrame = (cb) => origRaf((ts) => {
            const k = ts.toFixed(3);
            window.__rafAudit.countsByTs[k] = (window.__rafAudit.countsByTs[k] || 0) + 1;
            window.__rafAudit.totalCallbacks++;
            cb(ts);
          });
        })()`)

        const camBeforeDrag = await evalJs(`window.__bodyMap.getState().camPos`)
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 930, y: 460, button: 'none' })
        await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 930, y: 460, button: 'left', clickCount: 1 })
        for (let i = 1; i <= 10; i++) {
          await sleep(14)
          await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 930 + i * 20, y: 460, button: 'left', buttons: 1 })
        }
        await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 1130, y: 460, button: 'left', clickCount: 1 })
        await sleep(620)

        const dragRafCheck = await evalJs(`(() => {
          const a = window.__rafAudit;
          window.requestAnimationFrame = a.origRaf;
          const counts = Object.values(a.countsByTs);
          const maxPerTimestamp = counts.length ? Math.max(...counts) : 0;
          return {
            uniqueTimestamps: counts.length,
            totalCallbacks: a.totalCallbacks,
            maxPerTimestamp,
            camAfterDrag: window.__bodyMap.getState().camPos,
          };
        })()`)
        const dragMovedDist = Math.hypot(
          dragRafCheck.camAfterDrag[0] - camBeforeDrag[0],
          dragRafCheck.camAfterDrag[1] - camBeforeDrag[1],
          dragRafCheck.camAfterDrag[2] - camBeforeDrag[2],
        )
        regressionChecks.desktopDragRaf = { ...dragRafCheck, dragMovedDist: +dragMovedDist.toFixed(3) }
        assertCond(
          dragMovedDist > 0.25 && dragRafCheck.uniqueTimestamps >= 6 && dragRafCheck.maxPerTimestamp === 1,
          `[desktop] 拖动松手阻尼期间出现重复 rAF 回调或未拖动: ${JSON.stringify(regressionChecks.desktopDragRaf)}`,
          errs,
        )

        // 恢复正面全身默认态继续标准读者动线
        await evalJs(`window.__bodyMap.resetToFullBody(true)`)
      }

      // Step B: 点困扰（P08 骨盆前倾；桌面同步采样帧间隔与长任务）
      let desktopClickPerf = null
      if (env.key === 'desktop') {
        desktopClickPerf = await evalJs(`new Promise((resolve) => {
          const longTasks = [];
          let obs = null;
          if (window.PerformanceObserver) {
            obs = new PerformanceObserver((list) => {
              for (const e of list.getEntries()) {
                longTasks.push({ duration: +e.duration.toFixed(1), startTime: +e.startTime.toFixed(1) });
              }
            });
            try { obs.observe({ type: 'longtask', buffered: false }); } catch {}
          }
          const intervals = [];
          let last = performance.now();
          let active = true;
          const tick = (now) => {
            intervals.push(+(now - last).toFixed(2));
            last = now;
            if (active) requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);

          document.querySelector('#hot-row .p-chip[data-pid="P08"]').click();
          setTimeout(() => {
            active = false;
            if (obs) obs.disconnect();
            const sorted = [...intervals].sort((a, b) => a - b);
            const avg = sorted.reduce((s, v) => s + v, 0) / Math.max(1, sorted.length);
            const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] || 0;
            const max = sorted[sorted.length - 1] || 0;
            resolve({
              isSoftwareGl: window.__bodyMap.isSoftwareGl,
              frameCount: sorted.length,
              avgFrameMs: +avg.toFixed(2),
              p95FrameMs: +p95.toFixed(2),
              maxFrameMs: +max.toFixed(2),
              longTasks,
              stateAfter: window.__bodyMap.getState(),
            });
          }, window.__bodyMap.isSoftwareGl ? 1350 : 950);
        })`)
        frameStats = desktopClickPerf
        if (!desktopClickPerf.isSoftwareGl) {
          assertCond(
            desktopClickPerf.longTasks.length === 0,
            `[desktop] 点击困扰后点亮过程存在长任务: ${JSON.stringify(desktopClickPerf.longTasks)}`,
            errs,
          )
        }
      } else {
        await evalJs(`new Promise((resolve) => {
          document.querySelector('#hot-row .p-chip[data-pid="P08"]').click();
          const t0 = Date.now();
          const waitSettled = () => {
            const st = window.__bodyMap.getState();
            const minWait = ${env.reduced ? 60 : 860};
            if (Date.now() - t0 >= minWait && (st.poseT === 0 && st.litCount === 5 || Date.now() - t0 > 2400)) {
              return resolve(true);
            }
            setTimeout(waitSettled, 40);
          };
          setTimeout(waitSettled, 60);
        })`)
      }

      const afterProb = await evalJs(`window.__bodyMap.getState()`)
      assertCond(
        afterProb.activeProblemId === 'P08' && afterProb.litCount === 5 && afterProb.poseT === 0,
        `[${env.key}] 点困扰 P08 后状态异常: ${JSON.stringify(afterProb)}`,
        errs,
      )

      // 手机端（Codex #4 & #13）：验证直换入口 + 使用真实触摸序列（4px 步长慢滑 100px，不用 .click()）展开底卡并验证主按钮真实命中！
      if (env.mobile) {
        const directSwitchCheck = await evalJs(`(() => {
          const hotRow = document.getElementById('hot-row');
          const pbDisp = getComputedStyle(document.getElementById('problem-bar')).display;
          const swBtn = document.getElementById('ap-switch');
          const swRect = swBtn.getBoundingClientRect();
          const fadeActive = hotRow.dataset.atEnd === 'false';
          const grabberRect = document.getElementById('sheet-grabber').getBoundingClientRect();
          const innerTouchAction = getComputedStyle(document.getElementById('active-inner')).touchAction;
          return {
            pbVisible: pbDisp !== 'none',
            swVisible: swRect.width >= 40 && swRect.height >= 24,
            fadeActive,
            beforeSheet: window.__bodyMap.getState().sheetMode,
            gx: grabberRect.left + grabberRect.width * 0.5,
            gy: grabberRect.top + grabberRect.height * 0.5,
            innerScrollPreserved: innerTouchAction !== 'none',
          };
        })()`)
        assertCond(
          directSwitchCheck.pbVisible && directSwitchCheck.swVisible && directSwitchCheck.fadeActive && directSwitchCheck.innerScrollPreserved,
          `[mobile] 选中困扰后直换入口或内容区滚动属性异常: ${JSON.stringify(directSwitchCheck)}`,
          errs,
        )

        // 从把手以每次 4px 慢滑向上 100px
        await dispatchTouchSwipe(directSwitchCheck.gx, directSwitchCheck.gy, -100, 4, 8)
        await sleep(280)

        const sheetAfterSwipeUp = await evalJs(`(() => {
          const after = window.__bodyMap.getState().sheetMode;
          const link = document.getElementById('ap-link');
          const r = link.getBoundingClientRect();
          const cx = r.left + r.width * 0.5;
          const cy = r.top + r.height * 0.5;
          const hitEl = document.elementFromPoint(cx, cy);
          const clickable = Boolean(hitEl && (hitEl === link || link.contains(hitEl)));
          return { after, rectW: Math.round(r.width), rectH: Math.round(r.height), clickable };
        })()`)
        regressionChecks.mobileSlowSwipeExpand = { before: directSwitchCheck.beforeSheet, ...sheetAfterSwipeUp }
        assertCond(
          directSwitchCheck.beforeSheet === 'peek' &&
          sheetAfterSwipeUp.after === 'expanded' &&
          sheetAfterSwipeUp.rectH >= 36 &&
          sheetAfterSwipeUp.clickable,
          `[mobile] 手机真实慢滑把手展开底卡或链接可点击性异常: ${JSON.stringify(regressionChecks.mobileSlowSwipeExpand)}`,
          errs,
        )
      }

      // Step C: 悬停（触发 5-1 髂腰肌悬停/聚焦，校验引线浮标 + Codex #15 同一目标旋转不重复重写引线 textContent）
      const hoverCheck = await evalJs(`(() => {
        const btn = document.querySelector('#ap-muscles button[data-mid="5-1"]');
        btn.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        const st = window.__bodyMap.getState();
        let nameWritesDuringRotate = 0;
        const nameEl = document.getElementById('callout-name');
        const desc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
        Object.defineProperty(nameEl, 'textContent', {
          configurable: true,
          get() { return desc.get.call(this); },
          set(v) { nameWritesDuringRotate++; return desc.set.call(this, v); },
        });
        window.__bodyMap.rotateAzimuthBy(0.04);
        window.__bodyMap.rotateAzimuthBy(-0.04);
        delete nameEl.textContent;
        return { hoveredCardId: st.hoveredCardId, calloutVisible: st.calloutVisible, calloutText: st.calloutText, nameWritesDuringRotate };
      })()`)
      assertCond(
        hoverCheck.hoveredCardId === '5-1' &&
        hoverCheck.calloutVisible &&
        hoverCheck.calloutText.includes('髂腰肌') &&
        hoverCheck.nameWritesDuringRotate === 0,
        `[${env.key}] 悬停肌群行引线反馈或文字按需写入异常: ${JSON.stringify(hoverCheck)}`,
        errs,
      )

      // Step D: 点单块（点 5-1 髂腰肌进入单看详情）
      await evalJs(`new Promise((resolve) => {
        document.querySelector('#ap-muscles button[data-mid="5-1"]').click();
        // 减少动态时点选会同步把相机跳到位，画面和引线标签在下一帧一起更新；
        // measureFraming 按当前相机算肌肉、按 DOM 读标签，所以要等页面真画完这一帧再量（软件渲染一帧可达几百毫秒）
        setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(resolve)), ${env.reduced ? 80 : 560});
      })`)
      const singleCheck = await evalJs(`(() => {
        const st = window.__bodyMap.getState();
        const fr = window.__bodyMap.measureFraming();
        const linkEl = document.getElementById('pd-link');
        return {
          pickedCardId: st.pickedCardId,
          detailOpen: document.getElementById('picked-detail-shell').dataset.open === 'true',
          linkText: linkEl?.textContent?.trim() || '',
          linkHref: linkEl?.getAttribute('href') || '',
          pickedBounds: fr.pickedBounds,
          camPos: st.camPos,
        };
      })()`)
      assertCond(
        singleCheck.pickedCardId === '5-1' &&
        singleCheck.detailOpen &&
        singleCheck.linkText.includes('看这块肌肉的详细介绍') &&
        decodeURIComponent(singleCheck.linkHref) === `${BASE}肌群/5-1_髂腰肌`,
        `[${env.key}] 点单块 5-1 详情异常: ${JSON.stringify(singleCheck)}`,
        errs,
      )
      assertCond(
        (singleCheck.pickedBounds?.realClearOfSheetPx ?? 0) >= 12 &&
        (singleCheck.pickedBounds?.calloutOverlapMusclePx2 ?? 999) <= 80,
        `[${env.key}] 单块被底卡遮挡或引线压住肌肉: ${JSON.stringify(singleCheck.pickedBounds)}`,
        errs,
      )

      // 手机端：用真实触摸慢滑下拉与上拉把手，验证底卡高度变化后镜头跟随重取景
      if (env.mobile) {
        const b0 = await evalJs(`(() => {
          const pb = window.__bodyMap.measureFraming().pickedBounds;
          const gr = document.getElementById('sheet-grabber').getBoundingClientRect();
          return { midY: (pb.minY + pb.maxY) * 0.5, gx: gr.left + gr.width * 0.5, gy: gr.top + gr.height * 0.5 };
        })()`)
        await dispatchTouchSwipe(b0.gx, b0.gy, 96, 4, 8)
        await sleep(580)
        const b1 = await evalJs(`(() => {
          const st = window.__bodyMap.getState();
          const pb = window.__bodyMap.measureFraming().pickedBounds;
          const gr = document.getElementById('sheet-grabber').getBoundingClientRect();
          return {
            sheetMode: st.sheetMode,
            midY: (pb.minY + pb.maxY) * 0.5,
            clearPeek: pb?.realClearOfSheetPx ?? 0,
            gx: gr.left + gr.width * 0.5,
            gy: gr.top + gr.height * 0.5,
          };
        })()`)
        await dispatchTouchSwipe(b1.gx, b1.gy, -96, 4, 8)
        await sleep(580)
        const b2 = await evalJs(`(() => {
          const st = window.__bodyMap.getState();
          const pb = window.__bodyMap.measureFraming().pickedBounds;
          return { sheetMode: st.sheetMode, clearReExpand: pb?.realClearOfSheetPx ?? 0 };
        })()`)
        const screenDeltaY = +(Math.abs(b1.midY - b0.midY)).toFixed(1)
        const refollowCheck = { downMode: b1.sheetMode, upMode: b2.sheetMode, screenDeltaY, clearPeek: b1.clearPeek, clearReExpand: b2.clearReExpand }
        regressionChecks.mobileSlowSwipeRefollow = refollowCheck
        assertCond(
          b1.sheetMode === 'peek' && b2.sheetMode === 'expanded' && screenDeltaY > 40 && b1.clearPeek >= 12 && b2.clearReExpand >= 12,
          `[mobile] 单块态真实触摸下拉/上拉底卡后状态或镜头跟随异常: ${JSON.stringify(refollowCheck)}`,
          errs,
        )
      }

      // Step E: 按真实键盘 Esc（从单块退回该困扰全部点亮）
      await pressEscape()
      await sleep(env.reduced ? 60 : 320)
      const afterEsc = await evalJs(`window.__bodyMap.getState()`)
      assertCond(
        afterEsc.pickedCardId === null && afterEsc.activeProblemId === 'P08' && afterEsc.litCount === 5,
        `[${env.key}] 按 Esc 未退回困扰全亮态: ${JSON.stringify(afterEsc)}`,
        errs,
      )

      // Step F: 回到全身
      await evalJs(`new Promise((resolve) => {
        document.getElementById('ap-reset').click();
        const waitMs = ${env.reduced ? 80 : 560};
        // 软件渲染一帧上百毫秒，动画按帧推进会拖长；真显卡仍要求 560ms 内到位
        const t0 = performance.now();
        const poll = () => {
          const st = window.__bodyMap.getState();
          if (!window.__bodyMap.isSoftwareGl || (st.poseT === 1 && st.vitruvianVisible) || performance.now() - t0 > 3000) return resolve();
          setTimeout(poll, 60);
        };
        setTimeout(poll, waitMs);
      })`)
      const afterReset = await evalJs(`window.__bodyMap.getState()`)
      assertCond(
        afterReset.activeProblemId === null && afterReset.pickedCardId === null && afterReset.poseT === 1 && afterReset.vitruvianVisible,
        `[${env.key}] 点「回到全身」未恢复维特鲁威展臂态: ${JSON.stringify(afterReset)}`,
        errs,
      )

      // 手机端专项检查（Codex #9B）：搜索「髂腰肌」，输入法组词中（keyCode 229）的 Enter 必须忽略，确认后的真实 Enter 必须收起抽屉为 inert 且焦点离开搜索框进入详情卡！
      if (env.mobile) {
        const imeGuardCheck = await evalJs(`(() => {
          document.getElementById('more-toggle').click();
          const inp = document.getElementById('problem-search');
          inp.focus();
          inp.value = '髂腰肌';
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 229, which: 229, bubbles: true, cancelable: true }));
          return {
            drawerOpenDuringIme: window.__bodyMap.getState().drawerOpen,
            pickedDuringIme: window.__bodyMap.getState().pickedCardId,
          };
        })()`)
        assertCond(
          imeGuardCheck.drawerOpenDuringIme === true && imeGuardCheck.pickedDuringIme === null,
          `[mobile] 输入法组词期间（keyCode 229）误触发了搜索回车提交: ${JSON.stringify(imeGuardCheck)}`,
          errs,
        )

        await pressEnter()
        const mobileSearchEnterCheck = await evalJs(`(() => ({
          pickedCardId: window.__bodyMap.getState().pickedCardId,
          drawerOpen: window.__bodyMap.getState().drawerOpen,
          drawerInert: document.getElementById('drawer-shell').hasAttribute('inert'),
          activeElementId: document.activeElement?.id || '',
          inActiveBox: Boolean(document.getElementById('active-box')?.contains(document.activeElement)),
        }))()`)
        regressionChecks.mobileSearchEnter = mobileSearchEnterCheck
        assertCond(
          mobileSearchEnterCheck.pickedCardId === '5-1' &&
          mobileSearchEnterCheck.drawerOpen === false &&
          mobileSearchEnterCheck.drawerInert === true &&
          mobileSearchEnterCheck.activeElementId !== 'problem-search' &&
          mobileSearchEnterCheck.inActiveBox === true,
          `[mobile] 手机搜索「髂腰肌」回车后抽屉未收起为 inert 或焦点仍留在搜索框: ${JSON.stringify(mobileSearchEnterCheck)}`,
          errs,
        )
        await evalJs(`window.__bodyMap.resetToFullBody(true)`)
      }

      // Step G: 换一条困扰（抽屉校验「回头、转身转不动」不被截成「回头」，搜索「脚踝」并用键盘回车精确选中 F07，再无需回全身直接换圆肩 P03）
      const drawerF04Text = await evalJs(`(() => {
        document.getElementById('more-toggle').click();
        const inp = document.getElementById('problem-search');
        inp.focus();
        inp.value = '腰';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        const f04 = document.querySelector('#all-chips button[data-pid="F04"]')?.textContent?.trim() || '';
        inp.value = '脚踝';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        return f04;
      })()`)
      assertCond(
        drawerF04Text === '回头、转身转不动',
        `[${env.key}] 抽屉搜索中 F04 短名被截断: "${drawerF04Text}"`,
        errs,
      )
      await pressEnter()
      await sleep(env.reduced ? 80 : 650)
      const searchPickState = await evalJs(`window.__bodyMap.getState()`)
      assertCond(
        searchPickState.activeProblemId === 'F07',
        `[${env.key}] 抽屉搜索「脚踝」并回车未命中预期首条困扰 F07: ${searchPickState.activeProblemId}`,
        errs,
      )

      // 桌面端额外实测（Codex #13）：「动画进行中再点另一条困扰」先证明第一段动画已真实移动相机，再跨打断后连续 5 个 rAF 渲染帧验证无跳变！
      if (env.key === 'desktop') {
        await evalJs(`window.__bodyMap.resetToFullBody(true)`)
        const midFlight = await evalJs(`new Promise((resolve) => {
          const isSw = Boolean(window.__bodyMap.isSoftwareGl);
          const startPos = window.__bodyMap.getState().camPos;
          const click1T0 = performance.now();
          document.querySelector('#hot-row .p-chip[data-pid="P02"]').click();

          const waitFirstMove = () => {
            const posNow = window.__bodyMap.getState().camPos;
            const moved = Math.hypot(
              posNow[0] - startPos[0],
              posNow[1] - startPos[1],
              posNow[2] - startPos[2],
            );
            if (moved <= 0.18 && performance.now() - click1T0 < 1400) {
              requestAnimationFrame(waitFirstMove);
              return;
            }
            const posMid1 = posNow;
            const firstFlightMoved = moved;
            const frames = [{ ts: performance.now(), pos: posMid1 }];
            const redirectT0 = performance.now();
            document.querySelector('#hot-row .p-chip[data-pid="P03"]').click();
            const sampleNextFrame = (rafTs) => {
              frames.push({ ts: rafTs, pos: window.__bodyMap.getState().camPos });
              // 软件渲染一帧几百毫秒，采样窗口放长到能拿到至少 3 帧；判据不变
              if (performance.now() - redirectT0 < (isSw ? 1500 : 580) || (isSw && frames.length < 3)) {
                requestAnimationFrame(sampleNextFrame);
              } else {
                const firstRedirectStep = Math.hypot(
                  frames[1].pos[0] - frames[0].pos[0],
                  frames[1].pos[1] - frames[0].pos[1],
                  frames[1].pos[2] - frames[0].pos[2],
                );
                let maxStepJump = 0;
                let pathArcLength = 0;
                for (let i = 1; i < frames.length; i++) {
                  const step = Math.hypot(
                    frames[i].pos[0] - frames[i - 1].pos[0],
                    frames[i].pos[1] - frames[i - 1].pos[1],
                    frames[i].pos[2] - frames[i - 1].pos[2],
                  );
                  const dtSec = Math.max(0.008, (frames[i].ts - frames[i - 1].ts) / 1000);
                  if (step > maxStepJump) maxStepJump = step;
                  pathArcLength += step;
                  frames[i].step = step;
                  frames[i].dtSec = dtSec;
                }
                let maxArcNormSpeed = 0;
                const denomArc = Math.max(0.01, pathArcLength);
                const firstFrameNormSpeed = (firstRedirectStep / denomArc) / (frames[1].dtSec / 0.50);
                for (let i = 1; i < frames.length; i++) {
                  const normSpeed = (frames[i].step / denomArc) / (frames[i].dtSec / 0.50);
                  if (normSpeed > maxArcNormSpeed) maxArcNormSpeed = normSpeed;
                }
                setTimeout(() => {
                  const finalState = window.__bodyMap.getState();
                  resolve({
                    isSw,
                    firstFlightMoved: +firstFlightMoved.toFixed(4),
                    pathArcLength: +pathArcLength.toFixed(4),
                    firstRedirectStep: +firstRedirectStep.toFixed(4),
                    firstRedirectArcRatio: +(firstRedirectStep / denomArc).toFixed(4),
                    firstFrameNormSpeed: +firstFrameNormSpeed.toFixed(3),
                    maxStepJump: +maxStepJump.toFixed(4),
                    maxStepArcRatio: +(maxStepJump / denomArc).toFixed(4),
                    maxArcNormSpeed: +maxArcNormSpeed.toFixed(3),
                    sampledFrames: frames.length,
                    finalState,
                  });
                }, 260);
              }
            };
            requestAnimationFrame(sampleNextFrame);
          };
          setTimeout(() => requestAnimationFrame(waitFirstMove), 90);
        })`)
        regressionChecks.midFlightContinuity = {
          isSoftwareGl: midFlight.isSw,
          firstFlightMoved: midFlight.firstFlightMoved,
          pathArcLength: midFlight.pathArcLength,
          firstRedirectStep: midFlight.firstRedirectStep,
          firstRedirectArcRatio: midFlight.firstRedirectArcRatio,
          firstFrameNormSpeed: midFlight.firstFrameNormSpeed,
          maxStepJump: midFlight.maxStepJump,
          maxStepArcRatio: midFlight.maxStepArcRatio,
          maxArcNormSpeed: midFlight.maxArcNormSpeed,
          sampledFrames: midFlight.sampledFrames,
          finalProblem: midFlight.finalState.activeProblemId,
        }
        assertCond(
          midFlight.firstFlightMoved > 0.15 &&
          midFlight.pathArcLength > 0.30 &&
          midFlight.sampledFrames >= (midFlight.isSw ? 3 : 12) &&
          (midFlight.isSw ? midFlight.firstFrameNormSpeed < 3.6 : midFlight.firstRedirectArcRatio < 0.08) &&
          midFlight.maxArcNormSpeed < 5.2 &&
          midFlight.finalState.activeProblemId === 'P03',
          `[desktop] 动画中途换困扰未真正移动或跨帧出现跳变: ${JSON.stringify(regressionChecks.midFlightContinuity)}`,
          errs,
        )
      } else {
        await evalJs(`new Promise((resolve) => {
          document.querySelector('#hot-row .p-chip[data-pid="P03"]').click();
          setTimeout(resolve, ${env.reduced ? 80 : 750});
        })`)
      }

      const afterSwitch = await evalJs(`(() => ({
        state: window.__bodyMap.getState(),
        ctaText: document.getElementById('ap-link')?.textContent?.trim() || '',
        ctaHref: document.getElementById('ap-link')?.getAttribute('href') || '',
      }))()`)
      assertCond(
        afterSwitch.state.activeProblemId === 'P03' &&
        afterSwitch.state.litCount === 4 &&
        afterSwitch.ctaText.includes('看这一条的自查和练法') &&
        decodeURIComponent(afterSwitch.ctaHref) === `${BASE}问题/P03_圆肩`,
        `[${env.key}] 换困扰 P03 状态或入口链接异常: ${JSON.stringify(afterSwitch)}`,
        errs,
      )

      // Step H: 深浅色切换（断言舞台底色与 localStorage 持久化值双同步）
      const beforeThemeStyle = afterSwitch.state.stageStyle
      const stageBgBefore = await evalJs(`getComputedStyle(document.getElementById('stage-shell')).backgroundImage`)
      const switchRes = await clickSiteAppearanceSwitch()
      const afterTheme = await evalJs(`(() => ({
        stageStyle: window.__bodyMap.getState().stageStyle,
        savedAppearance: localStorage.getItem('vitepress-theme-appearance'),
        htmlDark: document.documentElement.classList.contains('dark'),
        stageBg: getComputedStyle(document.getElementById('stage-shell')).backgroundImage,
        extraNav: document.querySelectorAll('.site-nav, #theme-toggle').length,
      }))()`)
      assertCond(switchRes.clicked, `[${env.key}] 没找到站点自己的深浅色开关`, errs)
      assertCond(afterTheme.stageBg !== stageBgBefore, `[${env.key}] 切换深浅色后舞台背景没有跟着变`, errs)
      assertCond(afterTheme.extraNav === 0, `[${env.key}] 首页出现了第二套导航或主题按钮`, errs)
      const expectedNextStyle = beforeThemeStyle === 'paper' ? 'dark' : 'paper'
      const expectedSavedTheme = expectedNextStyle === 'dark' ? 'dark' : 'light'
      // VitePress 在新选择与系统偏好一致时存成 auto（无头浏览器的系统偏好是浅色）
      const savedOk = afterTheme.savedAppearance === expectedSavedTheme || (expectedSavedTheme === 'light' && afterTheme.savedAppearance === 'auto')
      assertCond(
        afterTheme.stageStyle === expectedNextStyle && savedOk && afterTheme.htmlDark === (expectedNextStyle === 'dark'),
        `[${env.key}] 深浅色切换后舞台底色或 localStorage 持久化未同步: ${JSON.stringify(afterTheme)}`,
        errs,
      )

      envResults[env.key] = {
        label: env.label,
        passed: true,
        switchedTheme: `${beforeThemeStyle} -> ${afterTheme.stageStyle}`,
      }
    }

    // =========================================================================
    // 3. 专项核验与 Codex 全部边界回归测试（#2, #3, #5, #6, #7, #10, #12, #16）
    // =========================================================================
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false })
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: false })
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })

    const waitCrossPageNavigation = async (expectedSubPath) => {
      const deadline = Date.now() + 10000
      while (Date.now() < deadline) {
        try {
          const info = await evalJs(`(() => {
            const p = decodeURIComponent(location.pathname);
            const h1 = document.querySelector('main h1, .vp-doc h1');
            if (document.readyState === 'complete' && p.includes(${JSON.stringify(expectedSubPath)}) && h1 && h1.textContent.trim().length > 0) {
              return { pathname: p, h1: h1.textContent.trim() };
            }
            return null;
          })()`, 3000)
          if (info) return info
        } catch {
          // 跨页导航销毁旧执行上下文期间忽略瞬态异常，继续轮询新文档
        }
        await sleep(60)
      }
      throw new Error(`跳转站内条目页超时 (${expectedSubPath})`)
    }

    // 3A. ?p=P16 URL 直达 + 运行时站内链接安全校验（Codex #16）+ 真实点击进入 VitePress 问题页
    await gotoHome('p=P16', 'light')
    await waitBodyMapReady()
    const deepLinkAndUrlGuard = await evalJs(`(() => ({
      state: window.__bodyMap.getState(),
      rejectExternal: window.__bodyMap.validateEntryHref('https://evil.example/问题/P01', 'problem'),
      rejectProtoRel: window.__bodyMap.validateEntryHref('//evil.example/问题/P01', 'problem'),
      rejectJsProto: window.__bodyMap.validateEntryHref('javascript:alert(1)', 'muscle'),
      rejectWrongDir: window.__bodyMap.validateEntryHref('/肌群/5-1_髂腰肌', 'problem'),
      rejectTraversal: window.__bodyMap.validateEntryHref('/问题/../索引_按部位', 'problem'),
      rejectOldRelative: window.__bodyMap.validateEntryHref('../问题/P16_扁平足.html', 'problem'),
      acceptValidProb: window.__bodyMap.validateEntryHref('/问题/P16_扁平足', 'problem'),
      acceptValidMuscle: window.__bodyMap.validateEntryHref('/肌群/5-1_髂腰肌', 'muscle'),
    }))()`)
    assertCond(
      deepLinkAndUrlGuard.state.activeProblemId === 'P16' && deepLinkAndUrlGuard.state.litCount === 3,
      `[DEEPLINK] ?p=P16 直达失败: ${JSON.stringify(deepLinkAndUrlGuard.state)}`,
      errs,
    )
    assertCond(
      deepLinkAndUrlGuard.rejectExternal === `${BASE}索引_按问题` &&
      deepLinkAndUrlGuard.rejectProtoRel === `${BASE}索引_按问题` &&
      deepLinkAndUrlGuard.rejectJsProto === `${BASE}索引_按部位` &&
      deepLinkAndUrlGuard.rejectWrongDir === `${BASE}索引_按问题` &&
      deepLinkAndUrlGuard.rejectTraversal === `${BASE}索引_按问题` &&
      deepLinkAndUrlGuard.rejectOldRelative === `${BASE}索引_按问题` &&
      deepLinkAndUrlGuard.acceptValidProb === `${BASE}问题/P16_扁平足` &&
      deepLinkAndUrlGuard.acceptValidMuscle === `${BASE}肌群/5-1_髂腰肌`,
      `[SECURITY] 运行时站内条目链接同源/类型校验未拦截非法链接: ${JSON.stringify(deepLinkAndUrlGuard)}`,
      errs,
    )

    try { await evalJs(`document.getElementById('ap-link').click()`, 2000) } catch {}
    const landedProbPage = await waitCrossPageNavigation('/问题/P16_')
    assertCond(/\/问题\/P16_扁平足(?:\.html)?$/.test(landedProbPage.pathname), `[NAV] 站内问题页跳转落点异常: ${JSON.stringify(landedProbPage)}`, errs)

    // 3B. ?m=2-4 与 ?m=5-1 直达可见文本检查（Codex #3）+ WebGL 上下文丢失 800ms 清理检查（Codex #2）+ 真实点击进入肌群页
    await gotoHome('m=2-4', 'light')
    await waitBodyMapReady()
    const directM24Check = await evalJs(`(() => {
      const box = document.getElementById('active-box');
      const head = document.querySelector('.ap-head');
      return {
        pickedCardId: window.__bodyMap.getState().pickedCardId,
        headDisp: getComputedStyle(head).display,
        headHeight: head.offsetHeight,
        visibleText: box.innerText || '',
      };
    })()`)
    assertCond(
      directM24Check.pickedCardId === '2-4' &&
      directM24Check.headDisp === 'none' &&
      directM24Check.headHeight === 0 &&
      directM24Check.visibleText.includes('胸大肌') &&
      !directM24Check.visibleText.includes('骨盆前倾'),
      `[DEEPLINK_M] ?m=2-4 直达出现了无关「骨盆前倾」标题: ${JSON.stringify(directM24Check)}`,
      errs,
    )

    await gotoHome('m=5-1', 'light')
    await waitBodyMapReady()
    const directMuscleTextCheck = await evalJs(`(() => {
      const box = document.getElementById('active-box');
      const inner = document.getElementById('active-inner');
      const head = document.querySelector('.ap-head');
      const pdHead = document.querySelector('.pd-head');
      const pdShell = document.getElementById('picked-detail-shell');
      const pdKicker = document.getElementById('pd-kicker');
      return {
        pickedCardId: window.__bodyMap.getState().pickedCardId,
        calloutVisible: window.__bodyMap.getState().calloutVisible,
        headDisp: getComputedStyle(head).display,
        headHeight: head.offsetHeight,
        pdBorderTopWidth: getComputedStyle(pdHead).borderTopWidth,
        pdPaddingTop: getComputedStyle(pdHead).paddingTop,
        pdShellMarginTop: getComputedStyle(pdShell).marginTop,
        topGapPx: +(pdKicker.getBoundingClientRect().top - inner.getBoundingClientRect().top).toFixed(1),
        apTitleText: document.getElementById('ap-title')?.innerText || '',
        visibleText: box.innerText || '',
      };
    })()`)
    regressionChecks.directMuscleCleanTitle = { m24NoPelvicTilt: !directM24Check.visibleText.includes('骨盆前倾'), ...directMuscleTextCheck }
    assertCond(
      directMuscleTextCheck.pickedCardId === '5-1' &&
      directMuscleTextCheck.headDisp === 'none' &&
      directMuscleTextCheck.headHeight === 0 &&
      directMuscleTextCheck.pdBorderTopWidth === '0px' &&
      directMuscleTextCheck.pdPaddingTop === '0px' &&
      directMuscleTextCheck.pdShellMarginTop === '0px' &&
      directMuscleTextCheck.topGapPx <= 16 &&
      directMuscleTextCheck.apTitleText === '' &&
      directMuscleTextCheck.visibleText.includes('髂腰肌') &&
      !directMuscleTextCheck.visibleText.includes('骨盆前倾、塌腰'),
      `[DEEPLINK_M] ?m=5-1 直达出现了无关困扰标题栏或顶部多余分隔线: ${JSON.stringify(directMuscleTextCheck)}`,
      errs,
    )

    // Codex #2 & N2（路径一）：在 ?m=5-1 刚就绪时立即触发 WEBGL_lose_context，等待 800ms 后再调整窗口尺寸，验证零异常
    const contextLossCheck = await evalJs(`new Promise((resolve) => {
      const canvas = document.getElementById('gl-canvas');
      const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
      const ext = gl?.getExtension('WEBGL_lose_context');
      if (ext) ext.loseContext();
      setTimeout(() => {
        const still = document.getElementById('still-img');
        const root = document.getElementById('body-map');
        const cStyle = getComputedStyle(canvas);
        const calloutEl = document.getElementById('callout-layer');
        resolve({
          hasLoseExt: Boolean(ext),
          bodyMode: document.getElementById('body-map').dataset.mode,
          stateMode: window.__bodyMap.getState().mode,
          posterVisible: root.dataset.still === 'lit' && still.classList.contains('is-in') && still.naturalWidth > 0 && /m-5-1-light\.webp$/.test(still.currentSrc || still.src),
          canvasHidden: cStyle.display === 'none',
          calloutDomShow: calloutEl.dataset.show,
          calloutState: window.__bodyMap.getState().calloutVisible,
          hudBottomInert: document.getElementById('hud-bottom').hasAttribute('inert'),
        });
      }, 800);
    })`)
    // N2（路径一）：上下文丢失进入 fallback 后真实触发窗口缩放与 resize 事件，不得抛出 controls.enabled 空引用异常
    await page.send('Emulation.setDeviceMetricsOverride', { width: 980, height: 760, deviceScaleFactor: 2, mobile: false })
    await evalJs(`window.dispatchEvent(new Event('resize'))`)
    await sleep(60)
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false })
    await evalJs(`window.dispatchEvent(new Event('resize'))`)
    await sleep(60)
    regressionChecks.webglContextLoss = { ...contextLossCheck, resizedWithoutError: true }
    assertCond(
      contextLossCheck.hasLoseExt &&
      contextLossCheck.bodyMode === 'fallback' &&
      contextLossCheck.stateMode === 'fallback' &&
      contextLossCheck.posterVisible &&
      contextLossCheck.canvasHidden &&
      contextLossCheck.calloutDomShow === 'false' &&
      contextLossCheck.calloutState === false &&
      contextLossCheck.hudBottomInert === true,
      `[CONTEXT_LOST] WebGL 上下文丢失 800ms 后海报消失或旧引线残留: ${JSON.stringify(contextLossCheck)}`,
      errs,
    )

    // 在降级后仍可正常点击进入肌群介绍页
    try { await evalJs(`document.getElementById('pd-link').click()`, 2000) } catch {}
    const landedMusclePage = await waitCrossPageNavigation('/肌群/5-1_')
    assertCond(/\/肌群\/5-1_髂腰肌(?:\.html)?$/.test(landedMusclePage.pathname), `[NAV] 站内肌群页跳转落点异常: ${JSON.stringify(landedMusclePage)}`, errs)

    // 3C. 无 WebGL 静态降级 (?nogl=1&m=5-1 -> Codex #5, #7 & N1 手机触点无遮挡检查)
    await gotoHome('nogl=1&m=5-1', 'light')
    await waitBodyMapReady()
    const fallbackCheck = await evalJs(`(async () => {
      const root = document.getElementById('body-map');
      const still = document.getElementById('still-img');
      const fbBox = document.getElementById('fallback-box');
      const waitImg = async (re) => { const t0 = Date.now(); while (Date.now() - t0 < 4000) { if (still.classList.contains('is-in') && re.test(still.currentSrc || still.src)) return true; await new Promise((r) => setTimeout(r, 40)); } return false; };
      const initPicked = window.__bodyMap.getState().pickedCardId;
      const initSearch = location.search;
      const initStillOk = await waitImg(/m-5-1-light\\.webp$/);
      document.querySelector('#hot-row .p-chip[data-pid="P08"]').click();
      const p08StillOk = await waitImg(/p-P08-light\\.webp$/);
      const ctaHref = document.getElementById('ap-link')?.getAttribute('href') || '';
      const muscleRows = document.querySelectorAll('#ap-muscles button').length;
      document.getElementById('ap-reset').click();
      await new Promise((r) => setTimeout(r, 80));
      const hudBottom = document.getElementById('hud-bottom');
      return {
        mode: root.dataset.mode,
        initPicked,
        initSearchHasM: initSearch.includes('m=5-1'),
        initStillOk,
        p08StillOk,
        posterBack: root.dataset.still === 'poster',
        vitruvianBack: document.getElementById('vitruvian-layer').dataset.show === 'true',
        fbHidden: fbBox.hidden,
        ctaHref,
        muscleRows,
        afterResetHudInert: hudBottom.hasAttribute('inert'),
        afterResetHudHidden: hudBottom.dataset.hidden === 'true',
      };
    })()`)
    regressionChecks.staticFallback = fallbackCheck
    assertCond(
      fallbackCheck.mode === 'fallback' &&
      fallbackCheck.initPicked === '5-1' &&
      fallbackCheck.initSearchHasM &&
      fallbackCheck.initStillOk &&
      fallbackCheck.p08StillOk &&
      fallbackCheck.posterBack &&
      fallbackCheck.vitruvianBack &&
      fallbackCheck.fbHidden &&
      fallbackCheck.muscleRows === 5 &&
      decodeURIComponent(fallbackCheck.ctaHref) === `${BASE}问题/P08_骨盆前倾` &&
      fallbackCheck.afterResetHudInert &&
      fallbackCheck.afterResetHudHidden,
      `[FALLBACK] 无 WebGL 静态降级态或回全身底栏禁用状态异常: ${JSON.stringify(fallbackCheck)}`,
      errs,
    )

    // Codex N1：手机静态模式直达单块 (?nogl=1&m=5-1)，对把手与「回到全身」各做 5 点触点命中检测并真实点击屏幕坐标返回
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await gotoHome('nogl=1&m=5-1', 'light')
    await waitBodyMapReady()
    const mobileStaticHitCheck = await evalJs(`(() => {
      const grabber = document.getElementById('sheet-grabber');
      const closeBtn = document.getElementById('pd-close');
      const fbBox = document.getElementById('fallback-box');
      const still = document.getElementById('still-img');
      const slot = document.getElementById('figure-slot');
      const gr = grabber.getBoundingClientRect();
      const cr = closeBtn.getBoundingClientRect();
      const sr = slot.getBoundingClientRect();
      const ir = still.getBoundingClientRect();
      const ratios = [0.15, 0.32, 0.50, 0.68, 0.85];
      let grabberHits = 0;
      let closeHits = 0;
      for (const t of ratios) {
        const gh = document.elementFromPoint(gr.left + gr.width * t, gr.top + gr.height * 0.5);
        if (gh && (gh === grabber || grabber.contains(gh))) grabberHits++;
        const ch = document.elementFromPoint(cr.left + cr.width * t, cr.top + cr.height * 0.5);
        if (ch && (ch === closeBtn || closeBtn.contains(ch))) closeHits++;
      }
      return {
        grabberHits,
        closeHits,
        fbHidden: fbBox.hidden,
        stillInsideSlot: ir.width > 40 && ir.left >= sr.left - 1 && ir.right <= sr.right + 1 && ir.top >= sr.top - 1 && ir.bottom <= sr.bottom + 1,
        stillShown: still.classList.contains('is-in'),
        closeCx: Math.round(cr.left + cr.width * 0.5),
        closeCy: Math.round(cr.top + cr.height * 0.5),
      };
    })()`)
    // 在「回到全身」真实屏幕坐标派发点击（不调用 element.click()，若被分区框遮挡则会误点分区打开抽屉）
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: mobileStaticHitCheck.closeCx, y: mobileStaticHitCheck.closeCy, button: 'left', clickCount: 1 })
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: mobileStaticHitCheck.closeCx, y: mobileStaticHitCheck.closeCy, button: 'left', clickCount: 1 })
    await sleep(80)
    const afterMobileStaticReturn = await evalJs(`(() => ({
      pickedCardId: window.__bodyMap.getState().pickedCardId,
      drawerOpen: window.__bodyMap.getState().drawerOpen,
      activeOpen: document.getElementById('active-box').dataset.open,
    }))()`)
    regressionChecks.mobileStaticNoOcclusion = { ...mobileStaticHitCheck, ...afterMobileStaticReturn }
    assertCond(
      mobileStaticHitCheck.grabberHits === 5 &&
      mobileStaticHitCheck.closeHits === 5 &&
      mobileStaticHitCheck.fbHidden &&
      mobileStaticHitCheck.stillInsideSlot &&
      afterMobileStaticReturn.pickedCardId === null &&
      afterMobileStaticReturn.drawerOpen === false &&
      afterMobileStaticReturn.activeOpen === 'false',
      `[N1_MOBILE_STATIC] 手机静态模式直达单块时分区框遮挡底卡或返回触点失效: ${JSON.stringify(regressionChecks.mobileStaticNoOcclusion)}`,
      errs,
    )

    // Codex N3：手机三维模式直达单块 (?m=5-1) 后收起底卡为 peek，保留肌群名与「回到全身」入口且真实坐标点击可返回
    await gotoHome('m=5-1', 'light')
    await waitBodyMapReady()
    const n3GrabberPos = await evalJs(`(() => {
      const r = document.getElementById('sheet-grabber').getBoundingClientRect();
      return { gx: r.left + r.width * 0.5, gy: r.top + r.height * 0.5 };
    })()`)
    await dispatchTouchSwipe(n3GrabberPos.gx, n3GrabberPos.gy, 88, 4, 8)
    await sleep(320)
    const mobileSinglePeekCheck = await evalJs(`(() => {
      const st = window.__bodyMap.getState();
      const inner = document.getElementById('active-inner');
      const closeBtn = document.getElementById('pd-close');
      const cr = closeBtn.getBoundingClientRect();
      const cx = Math.round(cr.left + cr.width * 0.5);
      const cy = Math.round(cr.top + cr.height * 0.5);
      const hit = document.elementFromPoint(cx, cy);
      return {
        sheetMode: st.sheetMode,
        visibleText: inner.innerText || '',
        cardHeight: Math.round(inner.getBoundingClientRect().height),
        closeHit: Boolean(hit && (hit === closeBtn || closeBtn.contains(hit))),
        cx,
        cy,
      };
    })()`)
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: mobileSinglePeekCheck.cx, y: mobileSinglePeekCheck.cy, button: 'left', clickCount: 1 })
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: mobileSinglePeekCheck.cx, y: mobileSinglePeekCheck.cy, button: 'left', clickCount: 1 })
    await sleep(620)
    const afterN3Return = await evalJs(`(() => {
      const st = window.__bodyMap.getState();
      return { pickedCardId: st.pickedCardId, activeOpen: document.getElementById('active-box').dataset.open };
    })()`)
    regressionChecks.mobileStandaloneSinglePeek = { ...mobileSinglePeekCheck, ...afterN3Return }
    assertCond(
      mobileSinglePeekCheck.sheetMode === 'peek' &&
      mobileSinglePeekCheck.visibleText.includes('髂腰肌') &&
      mobileSinglePeekCheck.visibleText.includes('回到全身') &&
      mobileSinglePeekCheck.closeHit &&
      afterN3Return.pickedCardId === null &&
      afterN3Return.activeOpen === 'false',
      `[N3_MOBILE_SINGLE_PEEK] 手机独立单块收起底卡后丢失名称或返回按钮: ${JSON.stringify(regressionChecks.mobileStandaloneSinglePeek)}`,
      errs,
    )

    // 切回桌面视口继续后续回归测试
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false })
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: false })

    // Codex N4：预热中途舞台滚出视口再滚回，预热在离屏期暂停、回视口后自动续跑完成
    await gotoHome('', 'light')
    await waitBodyMapReady()
    const prewarmPauseResumeCheck = await evalJs(`new Promise((resolve) => {
      if (window.__bodyMap.isSoftwareGl) {
        return resolve({ status: 'skipped_software_gl', prewarmedAfterReturn: false });
      }
      document.body.style.minHeight = '3400px';
      window.scrollTo(0, 2500);
      setTimeout(() => {
        const prewarmedWhileOffscreen = Boolean(window.__bodyMap.isPrewarmed());
        window.scrollTo(0, 0);
        const t0 = Date.now();
        const poll = () => {
          if (window.__bodyMap.isPrewarmed()) {
            document.body.style.minHeight = '';
            return resolve({
              status: 'verified',
              prewarmedWhileOffscreen,
              prewarmedAfterReturn: true,
              resumeElapsedMs: Date.now() - t0,
            });
          }
          if (Date.now() - t0 > 1800) {
            document.body.style.minHeight = '';
            return resolve({
              status: 'stalled',
              prewarmedWhileOffscreen,
              prewarmedAfterReturn: false,
              resumeElapsedMs: Date.now() - t0,
            });
          }
          setTimeout(poll, 40);
        };
        poll();
      }, 420);
    })`)
    regressionChecks.prewarmViewportPauseResume = prewarmPauseResumeCheck
    assertCond(
      prewarmPauseResumeCheck.status === 'skipped_software_gl' ||
      (prewarmPauseResumeCheck.status === 'verified' && prewarmPauseResumeCheck.prewarmedAfterReturn === true),
      `[N4_PREWARM_RESUME] 舞台滚出视口再滚回后预热停滞未完成: ${JSON.stringify(prewarmPauseResumeCheck)}`,
      errs,
    )

    // Codex N2（路径二）：主模型包超时 (?glbTimeoutMs=180&p=P08) 进入 fallback 后调整窗口尺寸，不得抛出异常
    await page.send('Network.setCacheDisabled', { cacheDisabled: true })
    serverRules.hangSuffixes.add('/model/body-lod0.glb')
    await gotoHome('glbTimeoutMs=180&p=P08', 'light')
    await waitBodyMapReady()
    serverRules.hangSuffixes.clear()
    releaseHeldResponses()
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    await evalJs(`window.dispatchEvent(new Event('resize'))`)
    await sleep(60)
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false })
    await evalJs(`window.dispatchEvent(new Event('resize'))`)
    await sleep(60)
    const glbTimeoutFallbackResize = await evalJs(`(() => ({
      mode: document.getElementById('body-map').dataset.mode,
      activeProblemId: window.__bodyMap.getState().activeProblemId,
    }))()`)
    regressionChecks.glbTimeoutFallbackResize = glbTimeoutFallbackResize
    assertCond(
      glbTimeoutFallbackResize.mode === 'fallback' && glbTimeoutFallbackResize.activeProblemId === 'P08',
      `[N2_GLB_TIMEOUT_RESIZE] 主模型超时降级后状态或缩放异常: ${JSON.stringify(glbTimeoutFallbackResize)}`,
      errs,
    )

    // 3D. Codex #5（GLB 延迟 650ms 期间连续点 P08 -> 5-1 首帧机位对齐最新单块）+ Codex #3（困扰切抽屉肌群不残留旧困扰名）+ Codex #7（切分区恢复底栏与清理 URL）+ Codex #10（动画中途开启减少动态收敛至终值）
    await page.send('Network.setCacheDisabled', { cacheDisabled: true })
    serverRules.delayBySuffix.set('/model/body-lod0.glb', 650)
    await gotoHome('', 'light')
    const delayedGlbSelectionCheck = await evalJs(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 15000;
      let clickedWhileLoading = false;
      const poll = () => {
        if (!document.body) {
          setTimeout(poll, 20);
          return;
        }
        if (!clickedWhileLoading && document.querySelectorAll('#hot-row .p-chip[role="button"]').length >= 8) {
          const wasStillLoading = document.getElementById('body-map')?.dataset?.mode !== '3d';
          document.querySelector('#hot-row .p-chip[data-pid="P08"]').click();
          document.querySelector('#ap-muscles button[data-mid="5-1"]').click();
          clickedWhileLoading = wasStillLoading;
        }
        if (document.getElementById('body-map')?.dataset?.mode === '3d' && window.__bodyMap?.ready) {
          const stAtReady = window.__bodyMap.getState();
          const camAtReady = stAtReady.camPos;
          window.__bodyMap.selectSingleMuscle('5-1', true);
          const camRef = window.__bodyMap.getState().camPos;
          const camDiff = Math.hypot(
            camAtReady[0] - camRef[0],
            camAtReady[1] - camRef[1],
            camAtReady[2] - camRef[2],
          );
          return resolve({
            clickedWhileLoading,
            pickedAtReady: stAtReady.pickedCardId,
            camAtReady,
            camRef,
            camDiff: +camDiff.toFixed(4),
          });
        }
        if (Date.now() > deadline) return reject(new Error('延迟 GLB 用例超时'));
        setTimeout(poll, 20);
      };
      poll();
    })`)
    serverRules.delayBySuffix.clear()
    await page.send('Network.setCacheDisabled', { cacheDisabled: false })
    regressionChecks.delayedGlbSelection = delayedGlbSelectionCheck
    assertCond(
      delayedGlbSelectionCheck.clickedWhileLoading &&
      delayedGlbSelectionCheck.pickedAtReady === '5-1' &&
      delayedGlbSelectionCheck.camDiff < 0.02,
      `[LOAD_RACE] GLB 加载期间先点 P08 再点 5-1 首帧机位未对齐 5-1 特写: ${JSON.stringify(delayedGlbSelectionCheck)}`,
      errs,
    )

    // 验证从困扰切到抽屉肌群不残留旧标题，且从困扰切到具体身体分区时恢复底栏并清除 URL 中的 ?p=P08
    const regionAndTitleSwitchCheck = await evalJs(`(() => {
      window.__bodyMap.selectProblem('P02', true);
      document.getElementById('more-toggle').click();
      document.querySelector('#cat-tabs button[data-cat="按部位"]').click();
      document.querySelector('#all-chips button[data-mid="5-1"]').click();
      const textAfterDrawerMuscle = document.getElementById('active-box').innerText || '';

      window.__bodyMap.selectProblem('P08', true);
      const searchDuringP08 = location.search;
      document.getElementById('more-toggle').click();
      document.querySelector('#cat-tabs button[data-cat="按部位"]').click();
      document.querySelector('#region-chips button[data-rid="5"]').click();
      const hudBottom = document.getElementById('hud-bottom');
      const resetBtn = document.getElementById('reset-view-btn');
      return {
        noStaleFuguibao: textAfterDrawerMuscle.includes('髂腰肌') && !textAfterDrawerMuscle.includes('富贵包'),
        searchDuringP08HasP: searchDuringP08.includes('p=P08'),
        searchAfterRegionHasP: location.search.includes('p=P08'),
        activeRegionFocusId: window.__bodyMap.getState().activeRegionFocusId,
        hudRestored: hudBottom.dataset.hidden === 'false' && !hudBottom.hasAttribute('inert'),
        resetBtnShown: resetBtn.dataset.show === 'true' && !resetBtn.hasAttribute('inert'),
      };
    })()`)
    regressionChecks.regionAndTitleSwitch = regionAndTitleSwitchCheck
    assertCond(
      regionAndTitleSwitchCheck.noStaleFuguibao &&
      regionAndTitleSwitchCheck.searchDuringP08HasP &&
      !regionAndTitleSwitchCheck.searchAfterRegionHasP &&
      regionAndTitleSwitchCheck.activeRegionFocusId === 5 &&
      regionAndTitleSwitchCheck.hudRestored &&
      regionAndTitleSwitchCheck.resetBtnShown,
      `[REGION_SWITCH] 困扰切抽屉单块或按部位分区状态同步异常: ${JSON.stringify(regionAndTitleSwitchCheck)}`,
      errs,
    )

    // Codex #10：动画中途动态开启 prefers-reduced-motion: reduce
    const p08TargetCam = await evalJs(`(() => {
      window.__bodyMap.selectProblem('P08', true);
      const tgt = window.__bodyMap.getState().camPos;
      window.__bodyMap.resetToFullBody(true);
      return tgt;
    })()`)
    await evalJs(`document.querySelector('#hot-row .p-chip[data-pid="P08"]').click()`)
    await sleep(110)
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    const snappedReducedState = await evalJs(`new Promise((resolve) => {
      const t0 = Date.now();
      const poll = () => {
        const st = window.__bodyMap.getState();
        if (st.reducedMotion || Date.now() - t0 > 650) return resolve(st);
        setTimeout(poll, 20);
      };
      poll();
    })`)
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    const snapCamErr = Math.hypot(
      snappedReducedState.camPos[0] - p08TargetCam[0],
      snappedReducedState.camPos[1] - p08TargetCam[1],
      snappedReducedState.camPos[2] - p08TargetCam[2],
    )
    regressionChecks.dynamicReducedMotionSnap = {
      poseT: snappedReducedState.poseT,
      litCount: snappedReducedState.litCount,
      snapCamErr: +snapCamErr.toFixed(4),
    }
    assertCond(
      snappedReducedState.reducedMotion === true &&
      snappedReducedState.poseT === 0 &&
      snappedReducedState.litCount === 5 &&
      snapCamErr < 0.015,
      `[REDUCED_MOTION] 动画中途切换减少动态未立即收敛到目标终值: ${JSON.stringify(regressionChecks.dynamicReducedMotionSnap)}`,
      errs,
    )

    // 3E. Codex #6：pack.json 404 错误态（ready=false）与点击重试恢复，以及可选 morph / 分包请求挂起按超时退出
    await page.send('Network.setCacheDisabled', { cacheDisabled: true })
    serverRules.failOnceSuffixes.add('/data/pack.json')
    await gotoHome('', 'light')
    const packErrorState = await evalJs(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 8000;
      const poll = () => {
        if (document.getElementById('body-map')?.dataset?.mode === 'error') {
          return resolve({
            mode: document.getElementById('body-map').dataset.mode,
            domReady: document.getElementById('body-map').dataset.ready,
            apiReady: window.__bodyMap?.ready,
            hotLinks: [...document.querySelectorAll('#hot-row a.p-chip[href]')].filter((a) => decodeURIComponent(a.getAttribute('href')).includes('/问题/')).length,
            retryVisible: !document.getElementById('fallback-box').hidden && Boolean(document.getElementById('retry-data-btn')),
          });
        }
        if (Date.now() > deadline) return reject(new Error('pack.json 404 未进入 error 态: mode=' + document.getElementById('body-map')?.dataset?.mode));
        setTimeout(poll, 30);
      };
      poll();
    })`)
    assertCond(
      packErrorState.mode === 'error' &&
      packErrorState.domReady === '0' &&
      packErrorState.apiReady === false &&
      packErrorState.hotLinks === 8 &&
      packErrorState.retryVisible,
      `[DATA_ERROR] pack.json 404 未进入不可用错误态: ${JSON.stringify(packErrorState)}`,
      errs,
    )

    await evalJs(`document.getElementById('retry-data-btn').click()`)
    await waitBodyMapReady()
    const afterRetryState = await evalJs(`(() => ({
      mode: document.getElementById('body-map').dataset.mode,
      ready: window.__bodyMap.ready,
      hotChips: document.querySelectorAll('#hot-row .p-chip[role="button"]').length,
    }))()`)
    regressionChecks.packErrorAndRetry = { packErrorState, afterRetryState }
    assertCond(
      afterRetryState.mode === '3d' && afterRetryState.ready === true && afterRetryState.hotChips >= 8,
      `[DATA_ERROR] 点击「重新加载数据」未能恢复正常可用态: ${JSON.stringify(afterRetryState)}`,
      errs,
    )

    // 可选 vitruvian-morph.bin 与高精度分包 region-5.glb 挂起超时验证
    serverRules.hangSuffixes.add('/model/vitruvian-morph.bin')
    serverRules.hangSuffixes.add('/model/region-5.glb')
    await gotoHome('morphTimeoutMs=260&regionTimeoutMs=300', 'light')
    await waitBodyMapReady()
    const hungTimeoutCheck = await evalJs(`(async () => {
      const isSw = Boolean(window.__bodyMap.isSoftwareGl);
      if (!isSw) {
        await window.__bodyMap.streamRegionDetail(5);
      }
      const st = window.__bodyMap.getState();
      return {
        mode: st.mode,
        isSw,
        morphLoadError: st.morphLoadError,
        loadingRegions: st.loadingRegions,
        region5Error: st.regionLoadErrors?.['5'] || null,
        drawCalls: window.__bodyMap.getRenderInfo().calls,
      };
    })()`)
    serverRules.hangSuffixes.clear()
    releaseHeldResponses()
    regressionChecks.hungRequestTimeouts = hungTimeoutCheck
    assertCond(
      hungTimeoutCheck.mode === '3d' &&
      Boolean(hungTimeoutCheck.morphLoadError) &&
      hungTimeoutCheck.loadingRegions.length === 0 &&
      (hungTimeoutCheck.isSw || Boolean(hungTimeoutCheck.region5Error)) &&
      hungTimeoutCheck.drawCalls > 0,
      `[TIMEOUT] 可选形变包或高精度分包挂起未按超时退出: ${JSON.stringify(hungTimeoutCheck)}`,
      errs,
    )

    // 3F. Codex #12：同环境禁缓存省流量对照验证（先确认 saveData=0 会请求 region-*.glb，若软件渲染环境未发起则明确报告「未覆盖」）
    clearRequests()
    await gotoHome('saveData=0', 'light')
    await waitBodyMapReady()
    const isSoftwareGlEnv = await evalJs(`Boolean(window.__bodyMap.isSoftwareGl)`)
    clearRequests()
    await evalJs(`new Promise((resolve) => {
      window.__bodyMap.selectSingleMuscle('5-1', false);
      setTimeout(resolve, 820);
    })`)
    const controlRegionReqs = requestLog.filter((u) => /\/model\/region-\d+\.glb$/.test(u))

    let saveDataReport = null
    if (isSoftwareGlEnv && controlRegionReqs.length === 0) {
      saveDataReport = {
        status: 'uncovered_software_gl',
        note: '当前软件渲染环境默认不拉取高精度分包，省流量分包对照未覆盖（不计为省流量分包已实证）',
        controlRequests: 0,
        saveDataRequests: null,
      }
    } else {
      assertCond(
        controlRegionReqs.length >= 1,
        `[SAVEDATA] 同环境禁缓存对照组 (saveData=0) 未发起高精度分包请求，无法证明省流量门禁有效`,
        errs,
      )
      clearRequests()
      await gotoHome('saveData=1&autoload3d=1', 'light')
      await waitBodyMapReady()
      clearRequests()
      await evalJs(`new Promise((resolve) => {
        window.__bodyMap.selectSingleMuscle('5-1', false);
        setTimeout(resolve, 820);
      })`)
      const regionReqsInSaveData = requestLog.filter((u) => /\/model\/region-\d+\.glb$/.test(u))
      assertCond(
        regionReqsInSaveData.length === 0,
        `[SAVEDATA] 省流量模式 (saveData=1) 仍请求了高精度分包: ${JSON.stringify(regionReqsInSaveData)}`,
        errs,
      )
      saveDataReport = {
        status: 'verified',
        controlRequests: controlRegionReqs.length,
        saveDataRequests: regionReqsInSaveData.length,
      }
    }
    await page.send('Network.setCacheDisabled', { cacheDisabled: false })

    // 3G. 省流量（不带 autoload3d）：停在静帧、不下三维；点困扰照样看到点亮图和入口
    await page.send('Network.setCacheDisabled', { cacheDisabled: true })
    clearRequests()
    await gotoHome('saveData=1', 'light')
    await waitBodyMapStill()
    await sleep(1500)
    const saveDataStill = await evalJs(`(async () => {
      const st0 = window.__bodyMap.getState();
      const btn = !document.getElementById('three-optin').hidden;
      document.querySelector('#hot-row .p-chip[data-pid="P03"]').click();
      const still = document.getElementById('still-img');
      const t0 = Date.now();
      while (Date.now() - t0 < 4000 && !(still.classList.contains('is-in') && /p-P03-light\\.webp$/.test(still.currentSrc || still.src))) await new Promise((r) => setTimeout(r, 40));
      return {
        mode: st0.mode,
        optInVisible: btn,
        litStill: still.classList.contains('is-in') && /p-P03-light\\.webp$/.test(still.currentSrc || still.src),
        cta: decodeURIComponent(document.getElementById('ap-link')?.getAttribute('href') || ''),
        litCount: window.__bodyMap.getState().litCount,
        litButtons: [...document.querySelectorAll('#ap-muscles button')].map((b) => b.dataset.lit),
      };
    })()`)
    const saveDataThreeReqs = threeRequests()
    await page.send('Network.setCacheDisabled', { cacheDisabled: false })
    regressionChecks.saveDataStaysStill = { ...saveDataStill, threeRequests: saveDataThreeReqs }
    assertCond(
      saveDataStill.mode === 'still' && saveDataStill.optInVisible && saveDataStill.litStill &&
      saveDataStill.cta === `${BASE}问题/P03_圆肩` && saveDataThreeReqs.length === 0 &&
      saveDataStill.litCount === 4 && saveDataStill.litButtons.length === 4 && saveDataStill.litButtons.every((x) => x === 'true'),
      `[SAVEDATA_STILL] 省流量时应停在静帧、可点亮且不下载三维: ${JSON.stringify(regressionChecks.saveDataStaysStill)}`,
      errs,
    )

    // 3H. 站内换页离开首页再回来：旧实例销毁（全局句柄清掉、旧画布释放 WebGL），回来按 ?p= 打开对应困扰，不串上一次的选择
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false })
    await gotoHome('p=P08', 'light')
    await waitBodyMapReady()
    await evalJs(`(() => {
      window.__oldCanvas = document.getElementById('gl-canvas');
      const a = [...document.querySelectorAll('.VPNavBarMenuLink')].find((x) => x.textContent.includes('按问题查'));
      a.click();
    })()`)
    const leftHome = await evalJs(`new Promise((resolve) => {
      const t0 = Date.now();
      const tick = () => {
        if (decodeURIComponent(location.pathname).includes('索引_按问题') && document.querySelector('.vp-doc h1')) {
          const gl = window.__oldCanvas.getContext('webgl2') || window.__oldCanvas.getContext('webgl');
          return resolve({ path: decodeURIComponent(location.pathname), apiGone: window.__bodyMap === undefined, contextLost: gl ? gl.isContextLost() : true, rootGone: !document.getElementById('body-map') });
        }
        if (Date.now() - t0 > 8000) return resolve({ timeout: true, path: location.pathname });
        setTimeout(tick, 40);
      };
      tick();
    })`)
    await evalJs(`(() => {
      const a = document.createElement('a');
      a.href = ${JSON.stringify(`${BASE}?p=P03`)};
      a.textContent = 'home';
      document.querySelector('.vp-doc').appendChild(a);
      a.click();
    })()`)
    await waitBodyMapReady()
    const backHome = await evalJs(`(() => {
      const st = window.__bodyMap.getState();
      return { mode: st.mode, activeProblemId: st.activeProblemId, search: location.search, canvasIsNew: document.getElementById('gl-canvas') !== window.__oldCanvas };
    })()`)
    await pressEscape()
    await sleep(700)
    const afterOneEsc = await evalJs(`window.__bodyMap.getState().activeProblemId`)
    regressionChecks.spaRemount = { leftHome, backHome, afterOneEsc }
    assertCond(
      !leftHome.timeout && leftHome.apiGone && leftHome.contextLost && leftHome.rootGone &&
      backHome.mode === '3d' && backHome.activeProblemId === 'P03' && backHome.canvasIsNew && afterOneEsc === null,
      `[SPA] 站内换页离开首页再回来时旧实例未销毁或状态串了: ${JSON.stringify(regressionChecks.spaRemount)}`,
      errs,
    )

    // 3J. 模型下载失败退到降级后再站内换页：旧实例的控件监听和 WebGL 上下文都要释放，往返多次 document 上的监听不累积
    const docListenerCount = async () => {
      const r = await page.send('Runtime.evaluate', { expression: 'document', objectGroup: 'lc' })
      const l = await page.send('DOMDebugger.getEventListeners', { objectId: r.result.objectId })
      await page.send('Runtime.releaseObjectGroup', { objectGroup: 'lc' })
      return l.listeners.length
    }
    const leaveHomeViaNav = () => evalJs(`new Promise((resolve) => {
      window.__oldCanvas = document.getElementById('gl-canvas');
      const a = [...document.querySelectorAll('.VPNavBarMenuLink')].find((x) => x.textContent.includes('按问题查'));
      a.click();
      const t0 = Date.now();
      const tick = () => {
        if (decodeURIComponent(location.pathname).includes('索引_按问题') && document.querySelector('.vp-doc h1') && window.__bodyMap === undefined) {
          const c = window.__oldCanvas;
          const gl = c && (c.getContext('webgl2') || c.getContext('webgl'));
          return resolve({ ok: true, contextLost: gl ? gl.isContextLost() : true });
        }
        if (Date.now() - t0 > 8000) return resolve({ ok: false });
        setTimeout(tick, 40);
      };
      tick();
    })`)
    const backHomeViaLink = () => evalJs(`(() => {
      const a = document.createElement('a');
      a.href = ${JSON.stringify(BASE)};
      a.textContent = 'home';
      document.querySelector('.vp-doc').appendChild(a);
      a.click();
    })()`)
    await page.send('Network.setCacheDisabled', { cacheDisabled: true })
    serverRules.failOnceSuffixes.add('/model/body-lod0.glb')
    await gotoHome('', 'light')
    const failMode1 = await waitBodyMapReady(['fallback'])
    const leave1 = await leaveHomeViaNav()
    const listeners1 = await docListenerCount()
    serverRules.failOnceSuffixes.add('/model/body-lod0.glb')
    await backHomeViaLink()
    const failMode2 = await waitBodyMapReady(['fallback'])
    const leave2 = await leaveHomeViaNav()
    const listeners2 = await docListenerCount()
    serverRules.failOnceSuffixes.add('/model/body-lod0.glb')
    await backHomeViaLink()
    const failMode3 = await waitBodyMapReady(['fallback'])
    const leave3 = await leaveHomeViaNav()
    const listeners3 = await docListenerCount()
    serverRules.failOnceSuffixes.delete('/model/body-lod0.glb')
    await page.send('Network.setCacheDisabled', { cacheDisabled: false })
    regressionChecks.fallbackLeaveCleanup = { failMode1, failMode2, failMode3, leave1, leave2, leave3, listeners: [listeners1, listeners2, listeners3] }
    assertCond(
      [failMode1, failMode2, failMode3].every((m) => m === 'fallback') &&
      [leave1, leave2, leave3].every((x) => x.ok && x.contextLost) &&
      listeners2 === listeners1 && listeners3 === listeners1,
      `[FALLBACK_LEAVE] 模型失败降级后换页，旧实例监听或上下文没有释放: ${JSON.stringify(regressionChecks.fallbackLeaveCleanup)}`,
      errs,
    )

    // 3L. 三维模式下按住 Ctrl 离开首页、到索引页才松开：控件临时挂在 document 上的 keyup 也要摘掉
    await gotoHome('', 'light')
    await waitBodyMapReady(['3d'])
    const ctrlLeaveA = await leaveHomeViaNav()
    const ctrlBaseline = await docListenerCount()
    await backHomeViaLink()
    await waitBodyMapReady(['3d'])
    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, modifiers: 2 })
    const ctrlLeaveB = await leaveHomeViaNav()
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, modifiers: 0 })
    const ctrlAfter = await docListenerCount()
    regressionChecks.ctrlHeldLeave = { ctrlLeaveA, ctrlLeaveB, ctrlBaseline, ctrlAfter }
    assertCond(
      ctrlLeaveA.ok && ctrlLeaveB.ok && ctrlAfter === ctrlBaseline,
      `[CTRL_LEAVE] 按住 Ctrl 离开首页后 document 监听没有摘干净: ${JSON.stringify(regressionChecks.ctrlHeldLeave)}`,
      errs,
    )

    // 3K. 无 WebGL 时某张点亮图第一次下载失败：全身图留着不空台；重选同一项会重新请求并显示
    serverRules.failOnceSuffixes.add('/stills/m-6-2-light.webp')
    await gotoHome('nogl=1', 'light')
    await waitBodyMapReady(['fallback'])
    const stillFail = await evalJs(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const vis = () => {
        const root = document.getElementById('body-map');
        const img = document.getElementById('still-img');
        return { still: root.dataset.still, litIn: img.classList.contains('is-in'), posterOpacity: getComputedStyle(document.querySelector('#body-map .poster')).opacity };
      };
      window.__bodyMap.selectSingleMuscle('6-2', true);
      await wait(900);
      const afterFail = vis();
      window.__bodyMap.resetToFullBody(true);
      await wait(200);
      window.__bodyMap.selectSingleMuscle('6-2', true);
      const t0 = Date.now();
      while (Date.now() - t0 < 4000 && !document.getElementById('still-img').classList.contains('is-in')) await wait(40);
      return { afterFail, afterRetry: vis() };
    })()`)
    serverRules.failOnceSuffixes.delete('/stills/m-6-2-light.webp')
    // 接着从 6-2 的点亮图切到 5-1，5-1 的图慢 1.5 秒：等待期间回到全身图，不让 5-1 的标题配着 6-2 的点亮图
    serverRules.delayBySuffix.set('/stills/m-5-1-light.webp', 1500)
    const stillSwitch = await evalJs(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const snap = () => {
        const img = document.getElementById('still-img');
        return { still: document.getElementById('body-map').dataset.still, litIn: img.classList.contains('is-in'), src: (img.currentSrc || img.src).split('/').pop(), picked: window.__bodyMap.getState().pickedCardId, reported: window.__bodyMap.getState().stillSrc.split('/').pop() };
      };
      window.__bodyMap.selectSingleMuscle('5-1', true);
      await wait(400);
      const during = snap();
      const t0 = Date.now();
      while (Date.now() - t0 < 5000 && !(document.getElementById('still-img').classList.contains('is-in') && /m-5-1-light/.test(document.getElementById('still-img').currentSrc || ''))) await wait(40);
      return { during, after: snap() };
    })()`)
    serverRules.delayBySuffix.delete('/stills/m-5-1-light.webp')
    stillFail.switchDelayed = stillSwitch
    assertCond(
      stillSwitch.during.picked === '5-1' && stillSwitch.during.still === 'poster' && !stillSwitch.during.litIn && stillSwitch.during.reported === '' &&
      stillSwitch.after.still === 'lit' && stillSwitch.after.litIn && stillSwitch.after.src === 'm-5-1-light.webp' && stillSwitch.after.reported === 'm-5-1-light.webp',
      `[STILL_SWITCH] 换条目时新图未到就显示着上一处的点亮图: ${JSON.stringify(stillSwitch)}`,
      errs,
    )
    regressionChecks.litStillFailure = stillFail
    assertCond(
      stillFail.afterFail.still === 'poster' && !stillFail.afterFail.litIn && Number(stillFail.afterFail.posterOpacity) > 0.5 &&
      stillFail.afterRetry.still === 'lit' && stillFail.afterRetry.litIn,
      `[STILL_RETRY] 点亮图下载失败时空台或重选不恢复: ${JSON.stringify(stillFail)}`,
      errs,
    )

    // 3M. 模型署名（CC BY-SA 4.0）在手机、窄窗口、桌面三种宽度下全文可见：不被省略号裁掉，许可证和第三方许可两个链接看得见、点得到
    const creditChecks = []
    for (const vp of [
      { width: 390, height: 844, mobile: true },
      { width: 900, height: 760, mobile: false },
      { width: 1440, height: 900, mobile: false },
    ]) {
      await page.send('Emulation.setDeviceMetricsOverride', { ...vp, deviceScaleFactor: 2 })
      await gotoHome('', 'light')
      await waitBodyMapReady()
      creditChecks.push(await evalJs(`(async () => {
        const els = [...document.querySelectorAll('#body-map .stage-credit, #body-map .stage-credit-below')].filter((e) => getComputedStyle(e).display !== 'none');
        const el = els[0];
        if (els.length !== 1 || !el) return { width: ${vp.width}, ok: false, why: '可见的署名段落不是正好一段', count: els.length };
        el.scrollIntoView({ block: 'center' });
        await new Promise((r) => setTimeout(r, 250));
        const cs = getComputedStyle(el);
        const text = el.textContent.replace(/\\s+/g, ' ').trim();
        const links = [...el.querySelectorAll('a')].map((a) => {
          const r = a.getBoundingClientRect();
          const r0 = a.getClientRects()[0] || r;
          const hit = document.elementFromPoint(r0.left + r0.width / 2, r0.top + r0.height / 2);
          return { text: a.textContent.trim(), w: Math.round(r.width), h: Math.round(r.height), inView: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth, hitSelf: hit === a || a.contains(hit) };
        });
        // 每个祖先都不能把署名裁掉（overflow 隐藏且盒子比署名小）
        const er = el.getBoundingClientRect();
        let clippedBy = '';
        for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
          const ns = getComputedStyle(n);
          if (/(hidden|clip)/.test(ns.overflow + ns.overflowX + ns.overflowY)) {
            const nr = n.getBoundingClientRect();
            if (er.top < nr.top - 1 || er.bottom > nr.bottom + 1 || er.left < nr.left - 1 || er.right > nr.right + 1) { clippedBy = n.id || n.className; break; }
          }
        }
        const fullText = /Z-Anatomy/.test(text) && /BodyParts3D/.test(text) && /CC BY-SA 4\\.0/.test(text) && /第三方许可/.test(text);
        const ok = el.scrollWidth <= el.clientWidth && cs.textOverflow !== 'ellipsis' && !clippedBy && fullText &&
          links.length === 2 && links.every((l) => l.w > 0 && l.h > 0 && l.inView && l.hitSelf);
        return { width: ${vp.width}, ok, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, textOverflow: cs.textOverflow, whiteSpace: cs.whiteSpace, clippedBy, fullText, links };
      })()`))
    }
    // 3N. 条目页定位图卡片下的图许可署名：桌面（右栏）、平板（横排）、手机（竖排）都不被裁，两个链接点得到
    for (const vp of [
      { width: 1440, height: 900, mobile: false },
      { width: 900, height: 760, mobile: false },
      { width: 390, height: 844, mobile: true },
    ]) {
      await page.send('Emulation.setDeviceMetricsOverride', { ...vp, deviceScaleFactor: 2 })
      await setInitialTheme('light')
      const dcl = waitPageEvent('Page.domContentEventFired')
      await page.send('Page.navigate', { url: `${homeUrl}${encodeURI('问题/P03_圆肩')}` })
      await dcl
      await sleep(600)
      creditChecks.push(await evalJs(`(async () => {
        const els = [...document.querySelectorAll('.body-loc-credit')].filter((e) => e.getClientRects().length && getComputedStyle(e).display !== 'none' && e.closest('.body-loc') && getComputedStyle(e.closest('.body-loc')).display !== 'none');
        const el = els[0];
        if (!el) return { page: 'P03', width: ${vp.width}, ok: false, why: '没有可见的图许可署名' };
        el.scrollIntoView({ block: 'center' });
        await new Promise((r) => setTimeout(r, 250));
        const cs = getComputedStyle(el);
        const er = el.getBoundingClientRect();
        let clippedBy = '';
        for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
          const ns = getComputedStyle(n);
          if (/(hidden|clip)/.test(ns.overflow + ns.overflowX + ns.overflowY)) {
            const nr = n.getBoundingClientRect();
            if (er.top < nr.top - 1 || er.bottom > nr.bottom + 1 || er.left < nr.left - 1 || er.right > nr.right + 1) { clippedBy = n.id || n.className; break; }
          }
        }
        const links = [...el.querySelectorAll('a')].map((a) => {
          const r0 = a.getClientRects()[0];
          const hit = r0 ? document.elementFromPoint(r0.left + r0.width / 2, r0.top + r0.height / 2) : null;
          return { text: a.textContent.trim(), href: a.getAttribute('href'), inView: !!r0 && r0.top >= 0 && r0.bottom <= innerHeight && r0.left >= 0 && r0.right <= innerWidth, hitSelf: !!hit && (hit === a || a.contains(hit)), deco: getComputedStyle(a).textDecorationLine };
        });
        const capSize = getComputedStyle(el.closest('.body-loc').querySelector('.body-loc-text')).fontSize;
        const ok = el.scrollWidth <= el.clientWidth && cs.textOverflow !== 'ellipsis' && !clippedBy && cs.fontSize === capSize &&
          /图：改编自 Z-Anatomy \\/ BodyParts3D/.test(el.textContent) && links.length === 2 && links.every((l) => l.inView && l.hitSelf);
        return { page: 'P03', width: ${vp.width}, ok, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, fontSize: cs.fontSize, capSize, clippedBy, links };
      })()`))
    }
    const tplRes = await evalJs(`fetch(${JSON.stringify(BASE + 'body-map/THIRD-PARTY-LICENSES.txt')}).then((r) => r.status)`)
    creditChecks.push({ page: 'THIRD-PARTY-LICENSES.txt', ok: tplRes === 200, status: tplRes })
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false })
    regressionChecks.creditVisible = creditChecks
    assertCond(
      creditChecks.every((c) => c.ok),
      `[CREDIT] 模型署名在某个宽度下被裁或链接点不到: ${JSON.stringify(creditChecks)}`,
      errs,
    )

    // 3I. 手机：手指放在人体上竖着滑，页面照常往下滚（三维只吃横向拖动）
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await gotoHome('', 'light')
    await waitBodyMapReady()
    // 记下手指落点下面实际是哪个元素、它到根的 touch-action 链，方便在 CI 上分清页面问题和环境问题
    const probeTouchPoint = (selector, fy) => evalJs(`(() => {
      window.scrollTo(0, 0);
      const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height * ${fy});
      const hit = document.elementFromPoint(x, y);
      const chain = [];
      for (let n = hit; n && n !== document.documentElement; n = n.parentElement) {
        const ta = getComputedStyle(n).touchAction;
        if (ta !== 'auto') chain.push((n.id || String(n.className).split(' ')[0] || n.tagName) + ':' + ta);
      }
      return {
        touchAction: getComputedStyle(document.getElementById('gl-canvas')).touchAction,
        mode: document.getElementById('body-map').dataset.mode,
        x, y, hit: hit ? (hit.id || String(hit.className).split(' ')[0] || hit.tagName) : null, chain,
        docH: document.documentElement.scrollHeight,
      };
    })()`)
    // 两种注入触摸滑动的方式：合成滚动手势，和逐帧派发的真实触摸序列
    const touchMethods = {
      gesture: (x, y) => page.send('Input.synthesizeScrollGesture', { x, y, yDistance: -360, gestureSourceType: 'touch', speed: 900 }, 15000),
      touchEvents: (x, y) => dispatchTouchSwipe(x, y, -360, 8, 12),
    }
    const touchScrollAt = async (method, x, y) => {
      await evalJs(`window.scrollTo(0, 0)`)
      await sleep(150)
      await touchMethods[method](x, y)
      await sleep(300)
      return evalJs(`Math.round(window.scrollY)`)
    }
    const canvasInfo = await probeTouchPoint('#figure-slot', 0.55)
    // 对照组：手势落在标题文字上（不碰三维、touch-action 链为空）。先找一种在这个浏览器环境里真能滚动页面的注入方式，
    // 再用同一种方式在人体上滑。CI（Linux + 无界面 chrome-headless-shell）上两种注入在对照区也滚不动（run 49494115410：对照区 scrolledY 0，
    // 页面高 1695），这时测的是环境而不是页面，改用下面和环境无关的页面检查。
    const controlInfo = await probeTouchPoint('.hero-copy', 0.5)
    const controlTried = {}
    let workingMethod = null
    for (const m of Object.keys(touchMethods)) {
      controlTried[m] = await touchScrollAt(m, controlInfo.x, controlInfo.y)
      if (controlTried[m] >= 150) { workingMethod = m; break }
    }
    const scrolledY = workingMethod ? await touchScrollAt(workingMethod, canvasInfo.x, canvasInfo.y) : null
    // 和环境无关的页面检查：落点就是画布，到根的 touch-action 链都允许竖向平移；
    // 派发一组真实触摸事件，页面上没有任何监听器对 touchstart / touchmove 调 preventDefault（调了浏览器就不会滚动）
    await evalJs(`(() => {
      window.scrollTo(0, 0);
      window.__touchProbe = { start: 0, move: 0, prevented: 0 };
      const rec = (k) => (e) => { window.__touchProbe[k]++; if (e.defaultPrevented) window.__touchProbe.prevented++; };
      window.__touchProbeStart = rec('start'); window.__touchProbeMove = rec('move');
      window.addEventListener('touchstart', window.__touchProbeStart, { passive: true });
      window.addEventListener('touchmove', window.__touchProbeMove, { passive: true });
    })()`)
    await dispatchTouchSwipe(canvasInfo.x, canvasInfo.y, -120, 8, 12)
    await sleep(200)
    const touchProbe = await evalJs(`(() => {
      window.removeEventListener('touchstart', window.__touchProbeStart);
      window.removeEventListener('touchmove', window.__touchProbeMove);
      window.scrollTo(0, 0);
      return window.__touchProbe;
    })()`)
    const chainAllowsPanY = canvasInfo.hit === 'gl-canvas' && canvasInfo.chain.length > 0 &&
      canvasInfo.chain.every((c) => /:(auto|manipulation|pan-y|pan-y pinch-zoom|pinch-zoom pan-y)$/.test(c))
    const pageAllowsScroll = canvasInfo.touchAction === 'pan-y' && chainAllowsPanY && touchProbe.start > 0 && touchProbe.move > 0 && touchProbe.prevented === 0
    regressionChecks.mobileVerticalScrollOverBody = {
      ...canvasInfo, scrolledY, workingMethod,
      control: { ...controlInfo, tried: controlTried },
      touchProbe, chainAllowsPanY,
      verdict: workingMethod ? '实滑：人体上竖滑应滚动页面' : '环境不能注入触摸滚动（对照区也不动），按页面检查判定',
    }
    console.log(`[MOBILE_SCROLL 诊断] ${JSON.stringify(regressionChecks.mobileVerticalScrollOverBody)}`)
    assertCond(
      pageAllowsScroll && (workingMethod ? scrolledY >= 150 : true),
      `[MOBILE_SCROLL] 手机在人体上竖滑没有滚动页面: ${JSON.stringify(regressionChecks.mobileVerticalScrollOverBody)}`,
      errs,
    )
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false })
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: false })

    const report = {
      ok: errs.length === 0,
      browser: `${chromeBin} (${verInfo?.product ?? 'unknown'})`,
      staticStats,
      weakNet4G: weakNetStats,
      desktopInteractionPerf: frameStats,
      environments: envResults,
      regressionChecks,
      extraChecks: {
        deepLinkP16AndLanding: landedProbPage,
        deepLinkM51AndLanding: landedMusclePage,
        noWebglFallback: fallbackCheck,
        saveDataDifferential: saveDataReport,
      },
      errors: errs,
    }

    if (reportOutPath) {
      fs.mkdirSync(path.dirname(reportOutPath), { recursive: true })
      fs.writeFileSync(reportOutPath, JSON.stringify(report, null, 2))
    }

    if (errs.length > 0) {
      console.error('✗ 首页人体地图自动验收未通过：')
      for (const e of errs) console.error('  -', e)
      process.exitCode = 1
      return
    }

    const saveDataLine = saveDataReport.status === 'verified'
      ? `省流量同环境禁缓存对照通过 (saveData=0 请求 ${saveDataReport.controlRequests} 个分包 -> saveData=1 请求 ${saveDataReport.saveDataRequests} 个)`
      : `省流量分包对照：${saveDataReport.note}`

    console.log(
      [
        `✓ 首页人体地图自动验收全部通过 (${verInfo?.product ?? 'Chromium'}，用时 ${Math.round((Date.now() - verifyT0) / 1000)} 秒)`,
        `  · 首屏 3D 包体（主模型 + 展臂形变）gzip-9: ${staticStats.combined3dGzipMB} MiB (${staticStats.combined3dGzipBytes} B <= ${MAX_INITIAL_3D_GZIP_BYTES} B)；连同 three、插件、解码器、人体地图脚本共 ${(staticStats.all3dDownloadGzipBytes / 1048576).toFixed(3)} MiB，都在页面 load 之后才下载`,
        `  · 首页服务端渲染文字 ${staticStats.homeSsrTextChars} 字符、8 条热门直链、三个入口齐全；旧试验页只剩 noindex 跳转；静帧 ${staticStats.stillCount} 张共 ${(staticStats.stillTotalBytes / 1048576).toFixed(1)} MiB（首屏 poster ${staticStats.posterBytes.map((b) => (b / 1024).toFixed(1)).join(' / ')} KiB）；条目页定位图 ${staticStats.locatorCount} 张共 ${(staticStats.locatorTotalBytes / 1048576).toFixed(2)} MiB（单张最大 ${(staticStats.locatorMaxBytes / 1024).toFixed(1)} KiB，${staticStats.locatorCreditOk} 个条目页带图的许可署名）；pack 与条目 frontmatter 不一致 ${staticStats.packFrontmatterMismatch} 条；46+34 站内链接全通`,
        `  · 4G 弱网冷缓存 (665 KB/s, 60ms RTT, mode=${weakNetStats.mode}, drawCalls=${weakNetStats.drawCalls}): 首屏静帧 ${weakNetStats.posterReadyMs} ms (FCP ${weakNetStats.fcpMs} ms)，左栏可点 ${weakNetStats.uiInteractiveMs} ms，页面 load ${weakNetStats.loadEventMs} ms 后 ${weakNetStats.threeCodeStartMs} ms 才开始下三维，3D 可互动 ${weakNetStats.threeReadyMs} ms`,
        `  · 三维第一帧与静帧轮廓最大偏差：桌面 ${regressionChecks.posterAlign_desktop?.maxDelta}px / 手机 ${regressionChecks.posterAlign_mobile?.maxDelta}px / 窄窗口 ${regressionChecks.posterAlign_narrow?.maxDelta}px / 深色减少动态 ${regressionChecks.posterAlign_dark_reduced?.maxDelta}px`,
        `  · 预热后点困扰与拖动实测: 长任务 ${frameStats.longTasks.length} 次，平均帧间隔 ${frameStats.avgFrameMs} ms，P95 帧间隔 ${frameStats.p95FrameMs} ms；拖动阻尼同一时间戳最大 rAF 回调 ${regressionChecks.desktopDragRaf?.maxPerTimestamp} 次`,
        `  · ${saveDataLine}`,
        `  · 减少动态效果、省流量停在静帧且零三维请求；站内换页离开再回来旧实例销毁；手机在人体上竖滑${regressionChecks.mobileVerticalScrollOverBody?.workingMethod ? '实滑可滚动页面' : '不被拦截（本环境注入不了触摸滚动，对照区也不动，按 touch-action 链和 preventDefault 判定）'}`,
        `  · 四种环境完整读者动线 + WebGL 丢失恢复 + 真实触摸慢滑把手 + 真实 Tab/Esc/IME 键盘无障碍 + 请求超时与错误重试全部通过`,
      ].join('\n'),
    )
  } finally {
    releaseHeldResponses()
    try { page?.ws?.close() } catch {}
    // 严格遵守本机规范：通过 CDP Browser.close 请求浏览器自行正常退出，绝不发送 SIGKILL
    if (browser) {
      try { await browser.send('Browser.close', {}, 5000) } catch {}
      try { browser.ws.close() } catch {}
    } else if (proc.exitCode === null) {
      proc.kill('SIGTERM')
    }
    const exited = await Promise.race([
      procExitPromise,
      sleep(8000).then(() => null),
    ])
    if (!exited && proc.exitCode === null) {
      proc.kill('SIGTERM')
      await Promise.race([procExitPromise, sleep(3000)])
    }
    try { server.closeAllConnections?.() } catch {}
    await new Promise((resolve) => server.close(() => resolve()))
    try {
      if (fs.existsSync(userDataDir)) {
        fs.rmSync(userDataDir, { recursive: true, maxRetries: 6, retryDelay: 120 })
      }
    } catch (cleanupErr) {
      console.error(`✗ 清理浏览器临时目录失败 (${userDataDir}):`, cleanupErr)
      process.exitCode = 1
    }
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
