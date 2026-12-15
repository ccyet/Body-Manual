// 人体地图两支工具（check-body-map.mjs、render-body-map-stills.mjs）共用：起本地静态服务、找无头浏览器、开 CDP 会话。
// 零外部依赖：只用 Node 自带模块和全局 WebSocket（Node 22+）。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

import { SITE_BASE } from '../../.vitepress/site-env.mjs'

// 站点路径前缀跟构建一致，由环境变量 SITE_BASE 决定（默认 /body-asymmetry-guide/）
export const BASE = SITE_BASE

export const MIME = {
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

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function findHeadlessBrowserBinary() {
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
    candidates.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium-browser', '/usr/bin/chromium')
  }
  return candidates.find((p) => fs.existsSync(p)) ?? null
}

// 构建产物的本地静态服务：带 gzip、请求日志，以及按后缀延迟 / 失败一次 / 挂起，用来模拟弱网和出错
export function startDistServer(distDir) {
  const gzCache = new Map()
  const requestLog = []
  const compressible = new Set(['.html', '.js', '.css', '.json', '.xml', '.txt', '.wasm', '.glb', '.bin', '.svg'])
  const heldResponses = new Set()
  const serverRules = {
    delayBySuffix: new Map(),
    failOnceSuffixes: new Set(),
    hangSuffixes: new Set(),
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
      if (fs.existsSync(fp) && fs.statSync(fp).isDirectory()) fp = path.join(fp, 'index.html')
      else if (!fs.existsSync(fp) && fs.existsSync(`${fp}.html`)) fp = `${fp}.html`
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
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Encoding': 'gzip', 'Content-Length': gz.length })
        res.end(gz)
        return
      }
      const raw = fs.readFileSync(fp)
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': raw.length })
      res.end(raw)
    }
    if (delayMs > 0) setTimeout(serveFile, delayMs)
    else serveFile()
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

export async function makeRpc(url, timeoutMs = 15000) {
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

const LOCAL_PROJECT_TEST_PARENT = '/Volumes/ccOUT/自媒体营业/_ops/开源库与agent群_20261211'
export function isMacDefaultSystemTmp(p) {
  return /^\/(?:private\/)?(?:var\/folders|tmp)(?:\/|$)/.test(path.resolve(p))
}
// 浏览器用户目录放工作树外：本机落到 _网站测试/.tmp/（外置盘），CI 用系统临时目录
export function resolveBrowserTempParentDir() {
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
export { LOCAL_PROJECT_TEST_PARENT }

// 起无头浏览器并连上：返回 browser / hostPort / proc，用 closeBrowser() 正常关闭（Browser.close），不强杀
export async function launchBrowser({ userDataDir, swiftshader = process.env.FORCE_SWIFTSHADER === '1' } = {}) {
  const chromeBin = findHeadlessBrowserBinary()
  if (!chromeBin) throw new Error('未找到无头 Chromium 可执行文件')
  const args = [
    '--headless', '--no-sandbox', '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage',
    '--enable-gpu', '--ignore-gpu-blocklist', '--enable-webgl', '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`,
  ]
  if (swiftshader) args.push('--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader')
  else if (process.platform === 'darwin') args.push('--use-gl=angle', '--use-angle=metal')
  args.push('about:blank')
  const proc = spawn(chromeBin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const exitPromise = new Promise((resolve) => proc.once('exit', (code, signal) => resolve({ code, signal })))
  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = ''
    const t = setTimeout(() => reject(new Error(`浏览器启动超时: ${stderr}`)), 25000)
    proc.stderr.on('data', (d) => {
      stderr += d.toString()
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (m) { clearTimeout(t); resolve(m[1]) }
    })
  })
  const browser = await makeRpc(wsUrl)
  const hostPort = wsUrl.match(/^ws:\/\/([^/]+)\//)[1]
  return { browser, hostPort, proc, exitPromise, chromeBin }
}

export async function closeBrowser({ browser, proc, exitPromise }) {
  try { await browser?.send('Browser.close', {}, 8000) } catch {}
  const done = await Promise.race([exitPromise, sleep(8000).then(() => null)])
  if (!done && proc && proc.exitCode === null) {
    try { proc.kill('SIGTERM') } catch {}
    await Promise.race([exitPromise, sleep(4000)])
  }
}

export async function openPage(hostPort, browser) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' })
  const page = await makeRpc(`ws://${hostPort}/devtools/page/${targetId}`)
  await page.send('Page.enable')
  await page.send('Runtime.enable')
  const evalJs = async (expression, timeout = 30000) => {
    const res = await page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeout)
    if (res.exceptionDetails) {
      throw new Error(`页面执行异常: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`)
    }
    return res.result?.value
  }
  const waitFor = async (expression, timeoutMs = 30000, stepMs = 100) => {
    const t0 = Date.now()
    while (Date.now() - t0 < timeoutMs) {
      try { if (await evalJs(`Boolean(${expression})`, 5000)) return true } catch {}
      await sleep(stepMs)
    }
    return false
  }
  return { page, targetId, evalJs, waitFor }
}
