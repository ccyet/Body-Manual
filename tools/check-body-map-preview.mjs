#!/usr/bin/env node
/**
 * 人体地图 B 段试验版（/body-map-preview/）端到端自动验收脚本
 *
 * 零外部依赖（仅使用 Node 原生模块 + 本机无头 Chromium CDP）：
 * 1. 构建产物静态门禁：校验首页零入口、sitemap 零收录、真实 <meta name="robots" content="noindex">、
 *    首屏 3D 包体 gzip-9 <= 1.50 MB、零视频标题、零「脚腕」/「你的说法」、46+34 条站内链接全部真实落盘；
 * 2. 四种环境完整读者操作动线：
 *    「开页 → 点困扰 → 悬停 → 点单块 → Esc → 回到全身 → 换一条困扰 → 深浅色切换 → 手机上拉底卡」
 *    覆盖：桌面（1440×900）、手机（390×844）、窄窗口（1000×780）、深色 + 减少动态效果，
 *    以及键盘（Tab / Enter / Esc）、抽屉搜索、?p= 直达、站内真实条目跳转、无 WebGL 静态降级、省流量不拉高模分包；
 * 3. 性能实测：4G 弱网冷缓存首帧静帧时间与 3D 可互动时间、空闲预热后点困扰零长任务、交互帧间隔与动画中途打断连续性。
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

  for (const item of [...pack.problems, ...pack.muscles]) {
    assertCond(typeof item.hasVideo === 'boolean', `[STATIC] ${item.id} hasVideo 应为布尔值`, errs)
    for (const k of Object.keys(item)) {
      assertCond(
        !/video.*(title|name)|ep\d+/i.test(k),
        `[STATIC] ${item.id} 不应携带视频标题字段 ${k}`,
        errs,
      )
    }
    const targetPath = path.resolve(PREVIEW_DIST, item.link)
    assertCond(fs.existsSync(targetPath), `[STATIC] ${item.id} 站内链接未命中真实构建文件：${item.link}`, errs)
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

  const server = http.createServer((req, res) => {
    const rawUrl = (req.url ?? '/').split('?')[0]
    requestLog.push(rawUrl)
    if (!rawUrl.startsWith(BASE)) {
      res.writeHead(404)
      res.end('Not Found')
      return
    }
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
  })

  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        requestLog,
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
  ws.addEventListener('message', (ev) => {
    let msg
    try { msg = JSON.parse(String(ev.data)) } catch { return }
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id)
      clearTimeout(p.timer)
      pending.delete(msg.id)
      if (msg.error) p.reject(new Error(`CDP ${p.method}: ${msg.error.message}`))
      else p.resolve(msg.result)
    }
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
  return { ws, send }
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

  const { server, port, requestLog, clearRequests } = await startDistServer(DIST)
  const previewOriginUrl = `http://127.0.0.1:${port}${PREVIEW_URL_PATH}`
  const userDataDir = fs.mkdtempSync(path.join(ROOT, '.vitepress/.tmp-bodymap-verify-'))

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
  if (process.platform === 'darwin') {
    chromeArgs.push('--use-gl=angle', '--use-angle=metal')
  }
  chromeArgs.push('about:blank')

  const proc = spawn(chromeBin, chromeArgs, { stdio: ['ignore', 'pipe', 'pipe'] })
  let browser = null
  let page = null

  const envResults = {}
  let weakNetStats = null
  let frameStats = null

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

    const pressEscape = async () => {
      await page.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
      })
      await page.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
      })
    }

    const pressEnter = async () => {
      await page.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      })
      await page.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      })
    }

    const waitBodyMapReady = () =>
      evalJs(`new Promise((resolve, reject) => {
        const t0 = Date.now();
        const tick = () => {
          if (document.body?.dataset?.ready === '1' && window.__bodyMap?.ready) return resolve(true);
          if (Date.now() - t0 > 22000) return reject(new Error('BodyMap 初始化超时'));
          setTimeout(tick, 40);
        };
        tick();
      })`)

    // =========================================================================
    // 1. 4G 弱网冷缓存实测（首帧静帧时间、左栏可点时间、3D 可互动时间）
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
      const out = { posterReadyMs: null, uiInteractiveMs: null, threeReadyMs: null, fcpMs: null };
      const deadline = performance.now() + 22000;
      const poll = () => {
        const now = Math.round(performance.now());
        const poster = document.getElementById('poster-img');
        if (out.posterReadyMs === null && poster && poster.complete && poster.naturalWidth > 0) {
          out.posterReadyMs = now;
        }
        if (out.uiInteractiveMs === null && document.querySelectorAll('#hot-row .p-chip').length >= 8) {
          out.uiInteractiveMs = now;
        }
        if (document.body?.dataset?.ready === '1' && window.__bodyMap?.ready) {
          out.threeReadyMs = now;
          const fcp = performance.getEntriesByName('first-contentful-paint')[0];
          out.fcpMs = fcp ? Math.round(fcp.startTime) : out.posterReadyMs;
          return resolve(out);
        }
        if (performance.now() > deadline) return reject(new Error('4G 弱网加载超时: ' + JSON.stringify(out)));
        setTimeout(poll, 25);
      };
      poll();
    })`, 30000)

    assertCond(weakNetStats.posterReadyMs !== null && weakNetStats.posterReadyMs <= 1200, `[PERF] 4G 弱网首帧静帧超时: ${weakNetStats.posterReadyMs}ms`, errs)
    assertCond(weakNetStats.threeReadyMs !== null && weakNetStats.threeReadyMs <= 5000, `[PERF] 4G 弱网 3D 可互动超时: ${weakNetStats.threeReadyMs}ms`, errs)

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
    //    开页 → 点困扰 → 悬停 → 点单块 → Esc → 回到全身 → 换一条困扰 → 深浅色切换（手机含上拉底卡）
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

      // 桌面常规模式下等待空闲期着色器预热完成，以便精确测量首次点困扰的长任务与帧间隔
      if (env.key === 'desktop') {
        await evalJs(`new Promise((resolve) => {
          const t0 = Date.now();
          const waitPre = () => {
            if (window.__bodyMap.isPrewarmed() || window.__bodyMap.isSoftwareGl || Date.now() - t0 > 3500) return resolve(true);
            setTimeout(waitPre, 40);
          };
          waitPre();
        })`)
      }

      const openCheck = await evalJs(`(() => {
        const st = window.__bodyMap.getState();
        const fr = window.__bodyMap.measureFraming();
        return {
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
          state: st,
          circleGapFromPanelPx: fr.circleGapFromPanelPx,
          mobileGaps: fr.mobileGaps,
        };
      })()`)
      assertCond(!openCheck.overflow, `[${env.key}] 开页出现横向滚动溢出`, errs)
      assertCond(openCheck.state.poseT === 1 && openCheck.state.vitruvianVisible, `[${env.key}] 开页未处于维特鲁威全身默认态`, errs)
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

      // Step B: 点困扰（P08 骨盆前倾；桌面同步采样帧间隔、长任务与动画中途打断连续性）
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
          }, 950);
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
          setTimeout(resolve, ${env.reduced ? 80 : 880});
        })`)
      }

      const afterProb = await evalJs(`window.__bodyMap.getState()`)
      assertCond(
        afterProb.activeProblemId === 'P08' && afterProb.litCount === 5 && afterProb.poseT === 0,
        `[${env.key}] 点困扰 P08 后状态异常: ${JSON.stringify(afterProb)}`,
        errs,
      )

      // 手机端：验证无需先退回全身即可直接换困扰（「换一个」按钮 + 顶部热门药丸渐隐提示）与上拉底卡
      if (env.mobile) {
        const directSwitchCheck = await evalJs(`(() => {
          const hotRow = document.getElementById('hot-row');
          const pbDisp = getComputedStyle(document.getElementById('problem-bar')).display;
          const swBtn = document.getElementById('ap-switch');
          const swRect = swBtn.getBoundingClientRect();
          const fadeActive = hotRow.dataset.atEnd === 'false';
          return {
            pbVisible: pbDisp !== 'none',
            swVisible: swRect.width >= 40 && swRect.height >= 24,
            fadeActive,
          };
        })()`)
        assertCond(
          directSwitchCheck.pbVisible && directSwitchCheck.swVisible && directSwitchCheck.fadeActive,
          `[mobile] 选中困扰后直换入口或右缘渐隐提示缺失: ${JSON.stringify(directSwitchCheck)}`,
          errs,
        )

        const sheetCheck = await evalJs(`new Promise((resolve) => {
          const before = window.__bodyMap.getState().sheetMode;
          document.getElementById('sheet-grabber').click();
          setTimeout(() => {
            const after = window.__bodyMap.getState().sheetMode;
            const linkRect = document.getElementById('ap-link').getBoundingClientRect();
            resolve({ before, after, linkVisible: linkRect.height >= 36 && linkRect.width >= 120 });
          }, 260);
        })`)
        assertCond(
          sheetCheck.before === 'peek' && sheetCheck.after === 'expanded' && sheetCheck.linkVisible,
          `[mobile] 手机上拉底卡展开异常: ${JSON.stringify(sheetCheck)}`,
          errs,
        )
      }

      // Step C: 悬停（触发 5-1 髂腰肌悬停/聚焦，校验引线浮标）
      const hoverCheck = await evalJs(`(() => {
        const btn = document.querySelector('#ap-muscles button[data-mid="5-1"]');
        btn.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        const st = window.__bodyMap.getState();
        return { hoveredCardId: st.hoveredCardId, calloutVisible: st.calloutVisible, calloutText: st.calloutText };
      })()`)
      assertCond(
        hoverCheck.hoveredCardId === '5-1' && hoverCheck.calloutVisible && hoverCheck.calloutText.includes('髂腰肌'),
        `[${env.key}] 悬停肌群行引线反馈异常: ${JSON.stringify(hoverCheck)}`,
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
        singleCheck.linkHref.endsWith('5-1_髂腰肌.html'),
        `[${env.key}] 点单块 5-1 详情异常: ${JSON.stringify(singleCheck)}`,
        errs,
      )
      assertCond(
        (singleCheck.pickedBounds?.realClearOfSheetPx ?? 0) >= 12 &&
        (singleCheck.pickedBounds?.calloutOverlapMusclePx2 ?? 999) <= 80,
        `[${env.key}] 单块被底卡遮挡或引线压住肌肉: ${JSON.stringify(singleCheck.pickedBounds)}`,
        errs,
      )

      // 手机端：单块态下拉与上拉底卡时镜头跟随底卡高度重新取景
      if (env.mobile) {
        const refollowCheck = await evalJs(`new Promise((resolve) => {
          const b0 = window.__bodyMap.measureFraming().pickedBounds;
          const midYExpanded = (b0.minY + b0.maxY) * 0.5;
          document.getElementById('sheet-grabber').click();
          setTimeout(() => {
            const b1 = window.__bodyMap.measureFraming().pickedBounds;
            const midYPeek = (b1.minY + b1.maxY) * 0.5;
            const clearPeek = b1?.realClearOfSheetPx ?? 0;
            document.getElementById('sheet-grabber').click();
            setTimeout(() => {
              const b2 = window.__bodyMap.measureFraming().pickedBounds;
              const clearReExpand = b2?.realClearOfSheetPx ?? 0;
              const screenDeltaY = Math.abs(midYPeek - midYExpanded);
              resolve({ screenDeltaY: +screenDeltaY.toFixed(1), clearPeek, clearReExpand });
            }, 580);
          }, 580);
        })`)
        assertCond(
          refollowCheck.screenDeltaY > 40 && refollowCheck.clearPeek >= 12 && refollowCheck.clearReExpand >= 12,
          `[mobile] 单块态底卡高度变化后镜头未跟随重取景: ${JSON.stringify(refollowCheck)}`,
          errs,
        )
      }

      // Step E: 按真实键盘 Esc（从单块退回该困扰全部点亮）
      await pressEscape()
      await evalJs(`new Promise((r) => setTimeout(r, ${env.reduced ? 60 : 320}))`)
      const afterEsc = await evalJs(`window.__bodyMap.getState()`)
      assertCond(
        afterEsc.pickedCardId === null && afterEsc.activeProblemId === 'P08' && afterEsc.litCount === 5,
        `[${env.key}] 按 Esc 未退回困扰全亮态: ${JSON.stringify(afterEsc)}`,
        errs,
      )

      // Step F: 回到全身
      await evalJs(`new Promise((resolve) => {
        document.getElementById('ap-reset').click();
        setTimeout(resolve, ${env.reduced ? 80 : 560});
      })`)
      const afterReset = await evalJs(`window.__bodyMap.getState()`)
      assertCond(
        afterReset.activeProblemId === null && afterReset.pickedCardId === null && afterReset.poseT === 1 && afterReset.vitruvianVisible,
        `[${env.key}] 点「回到全身」未恢复维特鲁威展臂态: ${JSON.stringify(afterReset)}`,
        errs,
      )

      // Step G: 换一条困扰（抽屉校验「回头、转身转不动」不被截成「回头」，搜索「脚踝」并用键盘回车选中，再无需回全身直接换圆肩 P03）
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
      await evalJs(`new Promise((r) => setTimeout(r, ${env.reduced ? 80 : 650}))`)
      const searchPickState = await evalJs(`window.__bodyMap.getState()`)
      assertCond(
        Boolean(searchPickState.activeProblemId),
        `[${env.key}] 抽屉搜索「脚踝」并回车未能直达困扰`,
        errs,
      )

      // 桌面端额外实测「动画进行中再点另一条困扰」无缝衔接零跳变
      if (env.key === 'desktop') {
        const midFlight = await evalJs(`new Promise((resolve) => {
          document.querySelector('#hot-row .p-chip[data-pid="P02"]').click();
          setTimeout(() => {
            const posBefore = window.__bodyMap.getState().camPos;
            document.querySelector('#hot-row .p-chip[data-pid="P03"]').click();
            const posImmediate = window.__bodyMap.getState().camPos;
            const jump = Math.hypot(
              posImmediate[0] - posBefore[0],
              posImmediate[1] - posBefore[1],
              posImmediate[2] - posBefore[2],
            );
            setTimeout(() => {
              resolve({ jump: +jump.toFixed(4), finalState: window.__bodyMap.getState() });
            }, 820);
          }, 180);
        })`)
        assertCond(midFlight.jump < 0.05 && midFlight.finalState.activeProblemId === 'P03', `[desktop] 动画中途换困扰出现跳变: ${JSON.stringify(midFlight)}`, errs)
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
        afterSwitch.ctaHref.endsWith('P03_圆肩.html'),
        `[${env.key}] 换困扰 P03 状态或入口链接异常: ${JSON.stringify(afterSwitch)}`,
        errs,
      )

      // Step H: 深浅色切换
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
      assertCond(
        afterTheme.stageStyle === expectedNextStyle,
        `[${env.key}] 深浅色切换后舞台底色未同步 (${beforeThemeStyle} -> ${afterTheme.stageStyle})`,
        errs,
      )

      envResults[env.key] = {
        label: env.label,
        passed: true,
        switchedTheme: `${beforeThemeStyle} -> ${afterTheme.stageStyle}`,
      }
    }

    // =========================================================================
    // 3. 专项核验：?p= 直达、真实站内条目点击落点、无 WebGL 静态降级、省流量不自动拉高模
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
        await new Promise((r) => setTimeout(r, 60))
      }
      throw new Error(`跳转站内条目页超时 (${expectedSubPath})`)
    }

    // 3A. ?p=P16 URL 直达 + 真实点击「看这一条的自查和练法」进入 VitePress 成品问题页
    await page.send('Page.navigate', { url: `${previewOriginUrl}?p=P16&theme=light` })
    await waitBodyMapReady()
    const deepLinkState = await evalJs(`window.__bodyMap.getState()`)
    assertCond(deepLinkState.activeProblemId === 'P16' && deepLinkState.litCount === 3, `[DEEPLINK] ?p=P16 直达失败: ${JSON.stringify(deepLinkState)}`, errs)

    try { await evalJs(`document.getElementById('ap-link').click()`, 2000) } catch {}
    const landedProbPage = await waitCrossPageNavigation('/问题/P16_')
    assertCond(/\/问题\/P16_扁平足(?:\.html)?$/.test(landedProbPage.pathname), `[NAV] 站内问题页跳转落点异常: ${JSON.stringify(landedProbPage)}`, errs)

    // 3B. ?m=5-1 直达 + 真实点击「看这块肌肉的详细介绍」进入 VitePress 成品肌群页
    await page.send('Page.navigate', { url: `${previewOriginUrl}?m=5-1&theme=light` })
    await waitBodyMapReady()
    try { await evalJs(`document.getElementById('pd-link').click()`, 2000) } catch {}
    const landedMusclePage = await waitCrossPageNavigation('/肌群/5-1_')
    assertCond(/\/肌群\/5-1_髂腰肌(?:\.html)?$/.test(landedMusclePage.pathname), `[NAV] 站内肌群页跳转落点异常: ${JSON.stringify(landedMusclePage)}`, errs)

    // 3C. 无 WebGL 静态降级 (?nogl=1)：功能不断
    await page.send('Page.navigate', { url: `${previewOriginUrl}?nogl=1&theme=light` })
    await waitBodyMapReady()
    const fallbackCheck = await evalJs(`(() => {
      const poster = document.getElementById('poster-img');
      const fbBox = document.getElementById('fallback-box');
      const regBtns = document.querySelectorAll('#fb-regions button').length;
      document.querySelector('#hot-row .p-chip[data-pid="P08"]').click();
      const ctaHref = document.getElementById('ap-link')?.getAttribute('href') || '';
      const muscleRows = document.querySelectorAll('#ap-muscles button').length;
      return {
        mode: document.body.dataset.mode,
        posterVisible: getComputedStyle(poster).display !== 'none' && poster.naturalWidth > 0,
        fbVisible: !fbBox.hidden,
        regBtns,
        ctaHref,
        muscleRows,
      };
    })()`)
    assertCond(
      fallbackCheck.mode === 'fallback' &&
      fallbackCheck.posterVisible &&
      fallbackCheck.fbVisible &&
      fallbackCheck.regBtns === 7 &&
      fallbackCheck.muscleRows === 5 &&
      fallbackCheck.ctaHref.endsWith('P08_骨盆前倾.html'),
      `[FALLBACK] 无 WebGL 静态降级态异常: ${JSON.stringify(fallbackCheck)}`,
      errs,
    )

    // 3D. 省流量模式 (?saveData=1)：不自动拉取 region-1..7.glb 高精度分包
    clearRequests()
    await page.send('Page.navigate', { url: `${previewOriginUrl}?saveData=1&theme=light` })
    await waitBodyMapReady()
    await evalJs(`new Promise((resolve) => {
      window.__bodyMap.selectSingleMuscle('5-1', false);
      setTimeout(resolve, 750);
    })`)
    const regionReqsInSaveData = requestLog.filter((u) => /\/model\/region-\d+\.glb$/.test(u))
    assertCond(
      regionReqsInSaveData.length === 0,
      `[SAVEDATA] 省流量模式仍请求了高精度分包: ${JSON.stringify(regionReqsInSaveData)}`,
      errs,
    )

    const report = {
      ok: errs.length === 0,
      browser: `${chromeBin} (${verInfo?.product ?? 'unknown'})`,
      staticStats,
      weakNet4G: weakNetStats,
      desktopInteractionPerf: frameStats,
      environments: envResults,
      extraChecks: {
        deepLinkP16AndLanding: landedProbPage,
        deepLinkM51AndLanding: landedMusclePage,
        noWebglFallback: fallbackCheck,
        saveDataRegionRequests: regionReqsInSaveData.length,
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

    console.log(
      [
        `✓ 人体地图 B 段自动验收全部通过 (${verInfo?.product ?? 'Chromium'})`,
        `  · 首屏 3D 包体 gzip-9: ${staticStats.combined3dGzipMB} MiB (${staticStats.combined3dGzipBytes} B <= ${MAX_INITIAL_3D_GZIP_BYTES} B)，首页零入口，noindex 生效，46+34 站内链接全通`,
        `  · 4G 弱网冷缓存 (665 KB/s, 60ms RTT): 首帧静帧 ${weakNetStats.posterReadyMs} ms (FCP ${weakNetStats.fcpMs} ms)，左栏可点 ${weakNetStats.uiInteractiveMs} ms，3D 可互动 ${weakNetStats.threeReadyMs} ms`,
        `  · 预热后点困扰交互实测: 长任务 ${frameStats.longTasks.length} 次，平均帧间隔 ${frameStats.avgFrameMs} ms，P95 帧间隔 ${frameStats.p95FrameMs} ms (${frameStats.frameCount} 帧)`,
        `  · 四种环境完整读者动线 (桌面 / 手机含上拉底卡 / 窄窗口 / 深色+减少动态) + ?p= 直达 + 无 WebGL 降级 + 省流量门禁全部通过`,
      ].join('\n'),
    )
  } finally {
    try { page?.ws?.close() } catch {}
    try { browser?.ws?.close() } catch {}
    await new Promise((resolve) => {
      proc.once('exit', () => setTimeout(resolve, 160))
      proc.kill('SIGKILL')
      setTimeout(resolve, 700)
    })
    server.close()
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {}
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
