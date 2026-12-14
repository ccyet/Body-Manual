#!/usr/bin/env node
/**
 * 人体地图 B 段试验版（/body-map-preview/）端到端自动验收脚本
 *
 * 零外部依赖（仅使用 Node 原生模块 + 本机无头 Chromium CDP）：
 * 1. 构建产物静态门禁：校验首页零入口、sitemap 零收录、真实 <meta name="robots" content="noindex">、
 *    首屏 3D 包体 gzip-9 <= 1.50 MB、零视频标题、零「脚腕」/「你的说法」、46+34 条站内链接同源与路径类型校验及真实落盘、
 *    THIRD-PARTY-LICENSES.txt 含 Three.js MIT 全文 + Draco Apache 2.0 完整条款与 NOTICE 核验 + Z-Anatomy CC BY-SA 4.0；
 * 2. 四种环境完整读者操作动线：
 *    「开页 → 点困扰 → 悬停 → 点单块 → Esc → 回到全身 → 换一条困扰 → 深浅色切换 → 手机真实触摸慢滑把手展开/收起底卡」
 *    覆盖：桌面（1440×900）、手机（390×844）、窄窗口（1000×780）、深色 + 减少动态效果；
 * 3. 性能与边界回归门禁：
 *    - 4G 弱网冷缓存实测（显式断言 mode === '3d'、真实 drawCalls > 0、左栏可交互、静帧 <=1.2s、3D <=5.0s）；
 *    - 桌面拖动松手阻尼期间 rAF 去重（同一时间戳回调次数严格 <= 1）；
 *    - WebGL 上下文丢失（WEBGL_lose_context）800ms 后静帧保持可见、画布隐藏、旧引线清除；
 *    - ?m=5-1 单块直达及困扰切单块时可见文本无无关困扰标题残留；
 *    - GLB 延迟下载期间连续改选（P08 -> 5-1）首帧机位对齐最新选择，以及 ?nogl=1&m=5-1 保留单块状态与 URL；
 *    - pack.json 404 进入 error 态（ready=false）并点击重试恢复，可选 morph / 分包挂起按超时退出不死锁；
 *    - 静态降级回全身后底部三维层切换保持 inert，桌面从困扰切具体身体分区恢复底栏并同步清理 URL；
 *    - Esc 退出骨骼/深层肌且默认态重复按 Esc 不重复播报，隐藏的「回到正面全身」不进入真实 Tab 焦点链；
 *    - 手机搜索输入法组词 Enter 忽略、确认回车收起抽屉为 inert 并将焦点移入详情卡；
 *    - 动画中途动态开启 prefers-reduced-motion: reduce 立即收敛至目标终值并停止惯性；
 *    - 动画中途换困扰跨连续 rAF 渲染帧采样相机位移平滑无跳变；
 *    - 同环境禁缓存对照验证省流量模式（先证明 saveData=0 确实请求 region-*.glb，软件渲染未发起则如实标明未覆盖）；
 *    - 监听页面未捕获异常，手机静态模式直达单块无分区框遮挡（N1）、两条降级路径缩放零异常（N2）、手机独立单块收起保留名称与返回（N3）、
 *      预热中途离屏再回视口自动续跑（N4）、单块直达零多余顶部分隔线、本机临时目录统一落入工作树外 _网站测试/.tmp/ 并经 CDP Browser.close 正常退出清理。
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DIST = path.join(ROOT, '.vitepress/dist')
const PREVIEW_DIST = path.join(DIST, 'body-map-preview')
const BASE = '/body-asymmetry-guide/'
const PREVIEW_URL_PATH = `${BASE}body-map-preview/`
const MAX_INITIAL_3D_GZIP_BYTES = 1500000 // 严格按十进制 1.50 MB 上限（二进制 1.5 MiB 为 1,572,864 B）

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.bin': 'application/octet-stream',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
}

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

function findHeadlessBrowserBinary() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN
  const candidates = []
  if (process.platform === 'darwin') {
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

function validateStaticEntryUrl(rawHref, expectedSubDir, itemId, errs) {
  const basePage = 'https://ccyet.github.io/body-asymmetry-guide/body-map-preview/index.html'
  if (typeof rawHref !== 'string' || /^\/\//.test(rawHref.trim()) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawHref.trim())) {
    errs.push(`[STATIC] ${itemId} 链接必须为站内相对路径: ${rawHref}`)
    return
  }
  const parsed = new URL(rawHref, basePage)
  const decodedPath = decodeURIComponent(parsed.pathname)
  const expectedPrefix = `${BASE}${expectedSubDir}/`
  assertCond(parsed.origin === 'https://ccyet.github.io', `[STATIC] ${itemId} 链接非同源: ${parsed.href}`, errs)
  assertCond(
    decodedPath.startsWith(expectedPrefix) && /\.html$/i.test(decodedPath) && !decodedPath.slice(expectedPrefix.length).includes('/'),
    `[STATIC] ${itemId} 链接路径不符合 ${expectedPrefix}*.html: ${decodedPath}`,
    errs,
  )
  const targetPath = path.resolve(PREVIEW_DIST, rawHref)
  const distWithSep = DIST.endsWith(path.sep) ? DIST : `${DIST}${path.sep}`
  assertCond(
    targetPath.startsWith(distWithSep) && fs.existsSync(targetPath) && fs.statSync(targetPath).isFile(),
    `[STATIC] ${itemId} 站内链接未命中构建产物内真实文件：${rawHref}`,
    errs,
  )
}

function runStaticBuildChecks(errs) {
  if (!fs.existsSync(PREVIEW_DIST)) {
    throw new Error(`未找到构建目录 ${PREVIEW_DIST}，请先运行 npm run build`)
  }

  const homeHtml = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8')
  assertCond(!homeHtml.includes('body-map-preview'), '[STATIC] 首页 dist/index.html 不应包含 body-map-preview 入口', errs)

  const sitemapXml = fs.readFileSync(path.join(DIST, 'sitemap.xml'), 'utf8')
  assertCond(!sitemapXml.includes('body-map-preview'), '[STATIC] sitemap.xml 不应收录 body-map-preview', errs)

  const previewHtml = fs.readFileSync(path.join(PREVIEW_DIST, 'index.html'), 'utf8')
  assertCond(hasRealRobotsNoindexMeta(previewHtml), '[STATIC] body-map-preview/index.html 缺少真实 <meta name="robots" content="noindex">', errs)

  const licensePath = path.join(PREVIEW_DIST, 'THIRD-PARTY-LICENSES.txt')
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
  }

  const lod0Path = path.join(PREVIEW_DIST, 'model/body-lod0.glb')
  const morphPath = path.join(PREVIEW_DIST, 'model/vitruvian-morph.bin')
  const lod0Gz = zlib.gzipSync(fs.readFileSync(lod0Path), { level: 9 }).length
  const morphGz = zlib.gzipSync(fs.readFileSync(morphPath), { level: 9 }).length
  const combinedGz = lod0Gz + morphGz
  assertCond(
    combinedGz <= MAX_INITIAL_3D_GZIP_BYTES,
    `[STATIC] 首屏 3D 包体 gzip-9 超预算：${combinedGz} B > ${MAX_INITIAL_3D_GZIP_BYTES} B`,
    errs,
  )

  for (const pf of ['poster.webp', 'poster-dark.webp']) {
    const fp = path.join(PREVIEW_DIST, 'model', pf)
    assertCond(fs.existsSync(fp), `[STATIC] 缺少首屏静帧 ${pf}`, errs)
    if (fs.existsSync(fp)) {
      const buf = fs.readFileSync(fp)
      const isWebp = buf.length > 1024 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP'
      assertCond(isWebp, `[STATIC] ${pf} 不是有效 WebP 图像`, errs)
    }
  }

  const packRaw = fs.readFileSync(path.join(PREVIEW_DIST, 'data/pack.json'), 'utf8')
  const pack = JSON.parse(packRaw)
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

  for (const rel of ['index.html', 'app.js', 'style.css', 'data/pack.json']) {
    const txt = fs.readFileSync(path.join(PREVIEW_DIST, rel), 'utf8')
    assertCond(!txt.includes('脚腕'), `[STATIC] ${rel} 出现禁用词「脚腕」`, errs)
    assertCond(!txt.includes('你的说法'), `[STATIC] ${rel} 出现禁用词「你的说法」`, errs)
    assertCond(!/\bEP\s*0?\d+\b|第\s*\d+\s*期视频/i.test(txt), `[STATIC] ${rel} 疑似泄露视频期号或标题`, errs)
  }

  return {
    lod0GzipBytes: lod0Gz,
    morphGzipBytes: morphGz,
    combined3dGzipBytes: combinedGz,
    combined3dGzipMB: +(combinedGz / (1024 * 1024)).toFixed(3),
  }
}

function startDistServer(distDir) {
  const gzCache = new Map()
  const requestLog = []
  const compressible = new Set(['.html', '.js', '.css', '.json', '.xml', '.txt', '.wasm', '.glb', '.bin', '.svg'])
  const heldResponses = new Set()

  const serverRules = {
    delayBySuffix: new Map(),     // suffix -> delayMs
    failOnceSuffixes: new Set(),  // suffix -> HTTP 404 once
    hangSuffixes: new Set(),      // suffix -> keep pending until client aborts or releaseHeld()
  }

  const releaseHeldResponses = () => {
    for (const res of heldResponses) {
      try { res.destroy() } catch {}
    }
    heldResponses.clear()
  }

  const server = http.createServer((req, res) => {
    const rawUrl = (req.url ?? '/').split('?')[0]
    requestLog.push(rawUrl)
    if (!rawUrl.startsWith(BASE)) {
      res.writeHead(404)
      res.end('Not Found')
      return
    }

    for (const suffix of serverRules.failOnceSuffixes) {
      if (rawUrl.endsWith(suffix)) {
        serverRules.failOnceSuffixes.delete(suffix)
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end('Simulated 404')
        return
      }
    }

    for (const suffix of serverRules.hangSuffixes) {
      if (rawUrl.endsWith(suffix)) {
        heldResponses.add(res)
        req.on('close', () => heldResponses.delete(res))
        return
      }
    }

    let delayMs = 0
    for (const [suffix, ms] of serverRules.delayBySuffix.entries()) {
      if (rawUrl.endsWith(suffix)) delayMs = Math.max(delayMs, ms)
    }

    const serveFile = () => {
      const rel = decodeURIComponent(rawUrl.slice(BASE.length))
      let fp = path.join(distDir, rel)
      if (fs.existsSync(fp) && fs.statSync(fp).isDirectory()) {
        fp = path.join(fp, 'index.html')
      } else if (!fs.existsSync(fp) && fs.existsSync(`${fp}.html`)) {
        fp = `${fp}.html`
      }
      if (!fp.startsWith(distDir) || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
        res.writeHead(404)
        res.end('Not Found')
        return
      }
      const ext = path.extname(fp).toLowerCase()
      const acceptGz = /\bgzip\b/i.test(req.headers['accept-encoding'] || '')
      if (acceptGz && compressible.has(ext)) {
        let gz = gzCache.get(fp)
        if (!gz) {
          gz = zlib.gzipSync(fs.readFileSync(fp), { level: 9 })
          gzCache.set(fp, gz)
        }
        res.writeHead(200, {
          'Content-Type': MIME[ext] || 'application/octet-stream',
          'Content-Encoding': 'gzip',
          'Content-Length': gz.length,
        })
        res.end(gz)
        return
      }
      const raw = fs.readFileSync(fp)
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': raw.length,
      })
      res.end(raw)
    }

    if (delayMs > 0) {
      setTimeout(serveFile, delayMs)
    } else {
      serveFile()
    }
  })

  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        requestLog,
        serverRules,
        releaseHeldResponses,
        clearRequests: () => { requestLog.length = 0 },
      })
    })
  })
}

async function makeRpc(url, timeoutMs = 15000) {
  const ws = new WebSocket(url)
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`CDP 握手超时: ${url}`)), timeoutMs)
    ws.addEventListener('open', () => { clearTimeout(t); resolve() }, { once: true })
    ws.addEventListener('error', (e) => { clearTimeout(t); reject(new Error(`CDP 连接失败: ${e?.message || url}`)) }, { once: true })
  })
  let nextId = 1
  const pending = new Map()
  const listeners = new Map()
  ws.addEventListener('message', (ev) => {
    let msg
    try { msg = JSON.parse(String(ev.data)) } catch { return }
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id)
      clearTimeout(p.timer)
      pending.delete(msg.id)
      if (msg.error) p.reject(new Error(`CDP ${p.method}: ${msg.error.message}`))
      else p.resolve(msg.result)
    } else if (msg.method && listeners.has(msg.method)) {
      for (const fn of listeners.get(msg.method)) {
        try { fn(msg.params) } catch {}
      }
    }
  })
  ws.addEventListener('close', () => {
    for (const [, p] of pending) {
      clearTimeout(p.timer)
      if (p.method === 'Browser.close') p.resolve({})
      else p.reject(new Error(`CDP 连接已关闭: ${p.method}`))
    }
    pending.clear()
  })
  const send = (method, params = {}, rpcTimeout = 30000) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`CDP 超时 (${rpcTimeout}ms): ${method}`))
      }, rpcTimeout)
      pending.set(id, { method, timer, resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
  const on = (method, fn) => {
    if (!listeners.has(method)) listeners.set(method, [])
    listeners.get(method).push(fn)
  }
  return { ws, send, on }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const LOCAL_PROJECT_TEST_PARENT = '/Volumes/ccOUT/自媒体营业/_ops/开源库与agent群_20261211'

function isMacDefaultSystemTmp(p) {
  return /^\/(?:private\/)?(?:var\/folders|tmp)(?:\/|$)/.test(path.resolve(p))
}

function resolveBrowserTempParentDir() {
  const rawCustom = (process.env.BODYMAP_TMPDIR || process.env.TMPDIR || '').trim()
  if (rawCustom && !isMacDefaultSystemTmp(rawCustom)) {
    const resolved = path.resolve(rawCustom)
    fs.mkdirSync(resolved, { recursive: true })
    return resolved
  }
  if (fs.existsSync(LOCAL_PROJECT_TEST_PARENT)) {
    const dir = path.join(LOCAL_PROJECT_TEST_PARENT, '_网站测试/.tmp')
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }
  return os.tmpdir()
}

async function main() {
  const reportArgIdx = process.argv.indexOf('--report')
  const reportOutPath = reportArgIdx >= 0 ? process.argv[reportArgIdx + 1] : null

  const errs = []
  const staticStats = runStaticBuildChecks(errs)

  const chromeBin = findHeadlessBrowserBinary()
  if (!chromeBin) {
    throw new Error('未找到无头 Chromium 可执行文件，无法执行端到端浏览器验收')
  }

  const { server, port, requestLog, serverRules, releaseHeldResponses, clearRequests } = await startDistServer(DIST)
  const previewOriginUrl = `http://127.0.0.1:${port}${PREVIEW_URL_PATH}`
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
      const res = await page.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      }, timeout)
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

    const waitBodyMapReady = () =>
      evalJs(`new Promise((resolve, reject) => {
        const t0 = Date.now();
        const tick = () => {
          if (document.body?.dataset?.ready === '1' && window.__bodyMap?.ready) return resolve(true);
          if (document.body?.dataset?.mode === 'error') return reject(new Error('BodyMap 进入数据错误态: ' + (window.__bodyMap?.error || 'unknown')));
          if (Date.now() - t0 > 22000) return reject(new Error('BodyMap 初始化超时'));
          setTimeout(tick, 40);
        };
        tick();
      })`)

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

    await page.send('Page.navigate', { url: `${previewOriginUrl}?theme=light` })
    weakNetStats = await evalJs(`new Promise((resolve, reject) => {
      const out = { posterReadyMs: null, uiInteractiveMs: null, threeReadyMs: null, fcpMs: null, mode: null, isSoftwareGl: false, drawCalls: 0, hotChips: 0 };
      const deadline = performance.now() + 22000;
      const poll = () => {
        const now = Math.round(performance.now());
        const poster = document.getElementById('poster-img');
        if (out.posterReadyMs === null && poster && poster.complete && poster.naturalWidth > 0) {
          out.posterReadyMs = now;
        }
        const hotCount = document.querySelectorAll('#hot-row .p-chip').length;
        if (out.uiInteractiveMs === null && hotCount >= 8) {
          out.uiInteractiveMs = now;
          out.hotChips = hotCount;
        }
        if (document.body?.dataset?.ready === '1' && window.__bodyMap?.ready) {
          out.threeReadyMs = now;
          out.mode = document.body.dataset.mode;
          out.isSoftwareGl = Boolean(window.__bodyMap.isSoftwareGl);
          out.drawCalls = window.__bodyMap.getRenderInfo?.()?.calls ?? 0;
          out.hotChips = document.querySelectorAll('#hot-row .p-chip').length;
          const fcp = performance.getEntriesByName('first-contentful-paint')[0];
          out.fcpMs = fcp ? Math.round(fcp.startTime) : out.posterReadyMs;
          return resolve(out);
        }
        if (performance.now() > deadline) return reject(new Error('4G 弱网加载超时: ' + JSON.stringify(out)));
        setTimeout(poll, 25);
      };
      poll();
    })`, 30000)

    const maxUiMs = weakNetStats.isSoftwareGl ? 3200 : 1500
    const maxThreeMs = weakNetStats.isSoftwareGl ? 7000 : 5000
    assertCond(weakNetStats.mode === '3d' && weakNetStats.drawCalls > 0, `[PERF] 4G 弱网轮未真正完成 3D 渲染 (mode=${weakNetStats.mode}, calls=${weakNetStats.drawCalls})`, errs)
    assertCond(weakNetStats.uiInteractiveMs !== null && weakNetStats.uiInteractiveMs <= maxUiMs && weakNetStats.hotChips >= 8, `[PERF] 4G 弱网左栏可点超时或按钮缺失: ${JSON.stringify(weakNetStats)}`, errs)
    assertCond(weakNetStats.posterReadyMs !== null && weakNetStats.posterReadyMs <= 1200, `[PERF] 4G 弱网首帧静帧超时: ${weakNetStats.posterReadyMs}ms`, errs)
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

      // Step A: 开页
      await page.send('Page.navigate', { url: `${previewOriginUrl}?theme=${env.initTheme}` })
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
        setTimeout(resolve, ${env.reduced ? 80 : 560});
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
        decodeURIComponent(singleCheck.linkHref).endsWith('5-1_髂腰肌.html'),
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
        const waitMs = ${env.reduced ? 80 : 560} + (window.__bodyMap.isSoftwareGl ? 360 : 0);
        setTimeout(resolve, waitMs);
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
              if (performance.now() - redirectT0 < 580) {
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
        decodeURIComponent(afterSwitch.ctaHref).endsWith('P03_圆肩.html'),
        `[${env.key}] 换困扰 P03 状态或入口链接异常: ${JSON.stringify(afterSwitch)}`,
        errs,
      )

      // Step H: 深浅色切换（断言舞台底色与 localStorage 持久化值双同步）
      const beforeThemeStyle = afterSwitch.state.stageStyle
      await evalJs(`new Promise((resolve) => {
        document.getElementById('theme-toggle').click();
        setTimeout(resolve, 180);
      })`)
      const afterTheme = await evalJs(`(() => ({
        stageStyle: window.__bodyMap.getState().stageStyle,
        savedAppearance: localStorage.getItem('vitepress-theme-appearance'),
      }))()`)
      const expectedNextStyle = beforeThemeStyle === 'paper' ? 'dark' : 'paper'
      const expectedSavedTheme = expectedNextStyle === 'dark' ? 'dark' : 'light'
      assertCond(
        afterTheme.stageStyle === expectedNextStyle && afterTheme.savedAppearance === expectedSavedTheme,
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
    await page.send('Page.navigate', { url: `${previewOriginUrl}?p=P16&theme=light` })
    await waitBodyMapReady()
    const deepLinkAndUrlGuard = await evalJs(`(() => ({
      state: window.__bodyMap.getState(),
      rejectExternal: window.__bodyMap.validateEntryHref('https://evil.example/问题/P01.html', 'problem'),
      rejectProtoRel: window.__bodyMap.validateEntryHref('//evil.example/问题/P01.html', 'problem'),
      rejectJsProto: window.__bodyMap.validateEntryHref('javascript:alert(1)', 'muscle'),
      rejectWrongDir: window.__bodyMap.validateEntryHref('../肌群/5-1_髂腰肌.html', 'problem'),
      acceptValidProb: window.__bodyMap.validateEntryHref('../问题/P16_扁平足.html', 'problem'),
      acceptValidMuscle: window.__bodyMap.validateEntryHref('../肌群/5-1_髂腰肌.html', 'muscle'),
    }))()`)
    assertCond(
      deepLinkAndUrlGuard.state.activeProblemId === 'P16' && deepLinkAndUrlGuard.state.litCount === 3,
      `[DEEPLINK] ?p=P16 直达失败: ${JSON.stringify(deepLinkAndUrlGuard.state)}`,
      errs,
    )
    assertCond(
      decodeURIComponent(deepLinkAndUrlGuard.rejectExternal).endsWith('/索引_按问题.html') &&
      decodeURIComponent(deepLinkAndUrlGuard.rejectProtoRel).endsWith('/索引_按问题.html') &&
      decodeURIComponent(deepLinkAndUrlGuard.rejectJsProto).endsWith('/索引_按部位.html') &&
      decodeURIComponent(deepLinkAndUrlGuard.rejectWrongDir).endsWith('/索引_按问题.html') &&
      decodeURIComponent(deepLinkAndUrlGuard.acceptValidProb).endsWith('/问题/P16_扁平足.html') &&
      decodeURIComponent(deepLinkAndUrlGuard.acceptValidMuscle).endsWith('/肌群/5-1_髂腰肌.html'),
      `[SECURITY] 运行时站内条目链接同源/类型校验未拦截非法链接: ${JSON.stringify(deepLinkAndUrlGuard)}`,
      errs,
    )

    try { await evalJs(`document.getElementById('ap-link').click()`, 2000) } catch {}
    const landedProbPage = await waitCrossPageNavigation('/问题/P16_')
    assertCond(/\/问题\/P16_扁平足(?:\.html)?$/.test(landedProbPage.pathname), `[NAV] 站内问题页跳转落点异常: ${JSON.stringify(landedProbPage)}`, errs)

    // 3B. ?m=2-4 与 ?m=5-1 直达可见文本检查（Codex #3）+ WebGL 上下文丢失 800ms 清理检查（Codex #2）+ 真实点击进入肌群页
    await page.send('Page.navigate', { url: `${previewOriginUrl}?m=2-4&theme=light` })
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

    await page.send('Page.navigate', { url: `${previewOriginUrl}?m=5-1&theme=light` })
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
        const poster = document.getElementById('poster-img');
        const pStyle = getComputedStyle(poster);
        const cStyle = getComputedStyle(canvas);
        const calloutEl = document.getElementById('callout-layer');
        resolve({
          hasLoseExt: Boolean(ext),
          bodyMode: document.body.dataset.mode,
          stateMode: window.__bodyMap.getState().mode,
          posterVisible: pStyle.display !== 'none' && Number(pStyle.opacity) > 0.9 && !poster.classList.contains('is-hidden'),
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
    await page.send('Page.navigate', { url: `${previewOriginUrl}?nogl=1&m=5-1&theme=light` })
    await waitBodyMapReady()
    const fallbackCheck = await evalJs(`(() => {
      const poster = document.getElementById('poster-img');
      const fbBox = document.getElementById('fallback-box');
      const regBtns = document.querySelectorAll('#fb-regions button').length;
      const initPicked = window.__bodyMap.getState().pickedCardId;
      const initSearch = location.search;
      document.querySelector('#hot-row .p-chip[data-pid="P08"]').click();
      const ctaHref = document.getElementById('ap-link')?.getAttribute('href') || '';
      const muscleRows = document.querySelectorAll('#ap-muscles button').length;
      document.getElementById('ap-reset').click();
      const hudBottom = document.getElementById('hud-bottom');
      return {
        mode: document.body.dataset.mode,
        initPicked,
        initSearchHasM: initSearch.includes('m=5-1'),
        posterVisible: getComputedStyle(poster).display !== 'none' && poster.naturalWidth > 0,
        fbVisible: !fbBox.hidden,
        regBtns,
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
      fallbackCheck.posterVisible &&
      fallbackCheck.fbVisible &&
      fallbackCheck.regBtns === 7 &&
      fallbackCheck.muscleRows === 5 &&
      decodeURIComponent(fallbackCheck.ctaHref).endsWith('P08_骨盆前倾.html') &&
      fallbackCheck.afterResetHudInert &&
      fallbackCheck.afterResetHudHidden,
      `[FALLBACK] 无 WebGL 静态降级态或回全身底栏禁用状态异常: ${JSON.stringify(fallbackCheck)}`,
      errs,
    )

    // Codex N1：手机静态模式直达单块 (?nogl=1&m=5-1)，对把手与「回到全身」各做 5 点触点命中检测并真实点击屏幕坐标返回
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await page.send('Page.navigate', { url: `${previewOriginUrl}?nogl=1&m=5-1&theme=light` })
    await waitBodyMapReady()
    const mobileStaticHitCheck = await evalJs(`(() => {
      const grabber = document.getElementById('sheet-grabber');
      const closeBtn = document.getElementById('pd-close');
      const fbBox = document.getElementById('fallback-box');
      const activeInner = document.getElementById('active-inner');
      const gr = grabber.getBoundingClientRect();
      const cr = closeBtn.getBoundingClientRect();
      const fr = fbBox.getBoundingClientRect();
      const ar = activeInner.getBoundingClientRect();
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
        fbBottom: +fr.bottom.toFixed(1),
        activeTop: +ar.top.toFixed(1),
        clearancePx: +(ar.top - fr.bottom).toFixed(1),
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
      mobileStaticHitCheck.clearancePx >= 20 &&
      afterMobileStaticReturn.pickedCardId === null &&
      afterMobileStaticReturn.drawerOpen === false &&
      afterMobileStaticReturn.activeOpen === 'false',
      `[N1_MOBILE_STATIC] 手机静态模式直达单块时分区框遮挡底卡或返回触点失效: ${JSON.stringify(regressionChecks.mobileStaticNoOcclusion)}`,
      errs,
    )

    // Codex N3：手机三维模式直达单块 (?m=5-1) 后收起底卡为 peek，保留肌群名与「回到全身」入口且真实坐标点击可返回
    await page.send('Page.navigate', { url: `${previewOriginUrl}?m=5-1&theme=light` })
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
    await page.send('Page.navigate', { url: `${previewOriginUrl}?theme=light` })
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
    await page.send('Page.navigate', { url: `${previewOriginUrl}?glbTimeoutMs=180&p=P08&theme=light` })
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
      mode: document.body.dataset.mode,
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
    await page.send('Page.navigate', { url: `${previewOriginUrl}?theme=light` })
    const delayedGlbSelectionCheck = await evalJs(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 15000;
      let clickedWhileLoading = false;
      const poll = () => {
        if (!document.body) {
          setTimeout(poll, 20);
          return;
        }
        if (!clickedWhileLoading && document.querySelectorAll('#hot-row .p-chip').length >= 8) {
          const wasStillLoading = document.body?.dataset?.ready !== '1';
          document.querySelector('#hot-row .p-chip[data-pid="P08"]').click();
          document.querySelector('#ap-muscles button[data-mid="5-1"]').click();
          clickedWhileLoading = wasStillLoading;
        }
        if (document.body?.dataset?.ready === '1' && window.__bodyMap?.ready) {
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
    await page.send('Page.navigate', { url: `${previewOriginUrl}?theme=light` })
    const packErrorState = await evalJs(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 8000;
      const poll = () => {
        if (document.body?.dataset?.mode === 'error') {
          return resolve({
            mode: document.body.dataset.mode,
            domReady: document.body.dataset.ready,
            apiReady: window.__bodyMap?.ready,
            hotChips: document.querySelectorAll('#hot-row .p-chip').length,
            retryVisible: !document.getElementById('fb-error-actions').hidden,
          });
        }
        if (Date.now() > deadline) return reject(new Error('pack.json 404 未进入 error 态: mode=' + document.body?.dataset?.mode));
        setTimeout(poll, 30);
      };
      poll();
    })`)
    assertCond(
      packErrorState.mode === 'error' &&
      packErrorState.domReady === '0' &&
      packErrorState.apiReady === false &&
      packErrorState.hotChips === 0 &&
      packErrorState.retryVisible,
      `[DATA_ERROR] pack.json 404 未进入不可用错误态: ${JSON.stringify(packErrorState)}`,
      errs,
    )

    await evalJs(`document.getElementById('retry-data-btn').click()`)
    await waitBodyMapReady()
    const afterRetryState = await evalJs(`(() => ({
      mode: document.body.dataset.mode,
      ready: window.__bodyMap.ready,
      hotChips: document.querySelectorAll('#hot-row .p-chip').length,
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
    await page.send('Page.navigate', { url: `${previewOriginUrl}?morphTimeoutMs=260&regionTimeoutMs=300&theme=light` })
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
    await page.send('Page.navigate', { url: `${previewOriginUrl}?saveData=0&theme=light` })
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
      await page.send('Page.navigate', { url: `${previewOriginUrl}?saveData=1&theme=light` })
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
      console.error('✗ 人体地图 B 段自动验收未通过：')
      for (const e of errs) console.error('  -', e)
      process.exitCode = 1
      return
    }

    const saveDataLine = saveDataReport.status === 'verified'
      ? `省流量同环境禁缓存对照通过 (saveData=0 请求 ${saveDataReport.controlRequests} 个分包 -> saveData=1 请求 ${saveDataReport.saveDataRequests} 个)`
      : `省流量分包对照：${saveDataReport.note}`

    console.log(
      [
        `✓ 人体地图 B 段自动验收全部通过 (${verInfo?.product ?? 'Chromium'})`,
        `  · 首屏 3D 包体 gzip-9: ${staticStats.combined3dGzipMB} MiB (${staticStats.combined3dGzipBytes} B <= ${MAX_INITIAL_3D_GZIP_BYTES} B)，首页零入口，noindex 生效，许可证全文齐全，46+34 站内链接全通`,
        `  · 4G 弱网冷缓存 (665 KB/s, 60ms RTT, mode=${weakNetStats.mode}, drawCalls=${weakNetStats.drawCalls}): 首帧静帧 ${weakNetStats.posterReadyMs} ms (FCP ${weakNetStats.fcpMs} ms)，左栏可点 ${weakNetStats.uiInteractiveMs} ms，3D 可互动 ${weakNetStats.threeReadyMs} ms`,
        `  · 预热后点困扰与拖动实测: 长任务 ${frameStats.longTasks.length} 次，平均帧间隔 ${frameStats.avgFrameMs} ms，P95 帧间隔 ${frameStats.p95FrameMs} ms；拖动阻尼同一时间戳最大 rAF 回调 ${regressionChecks.desktopDragRaf?.maxPerTimestamp} 次`,
        `  · ${saveDataLine}`,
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
