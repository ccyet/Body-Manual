#!/usr/bin/env node
/**
 * 出首页人体地图的静帧（public/body-map/stills/）。
 *
 * 静帧是首屏先给读者看的那张图，也是省流量、减少动态效果、不支持 WebGL 时的全部画面，所以直接用真实页面的三维出：
 *   - poster-<light|dark>.webp：正面全身展臂，按 #vit-frame（圆的外接正方形）裁，向下多留 4% 给脚下的影子；
 *   - p-<困扰号>-<light|dark>.webp：46 条困扰各自点亮后的画面；
 *   - m-<肌群卡号>-<light|dark>.webp：34 张肌群卡单看时的画面。
 * 画布本身透明，图也是透明底，页面的深浅色渐变从后面透出来；点亮图四边羽化，放进手机的竖格子里不露硬边。
 *
 * 用法：npm run build 之后 `node tools/render-body-map-stills.mjs [--only poster,p-P08,m-5-1]`
 * 出完要重新 build 一次，新图才会进 dist。默认 Metal（macOS），FORCE_SWIFTSHADER=1 走软件渲染（只用于排查，画质不作数）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BASE, sleep, startDistServer, resolveBrowserTempParentDir, launchBrowser, closeBrowser, openPage,
} from './lib/headless.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DIST = path.join(ROOT, '.vitepress/dist')
const OUT = path.join(ROOT, 'public/body-map/stills')
const PACK = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/body-map/data/pack.json'), 'utf8'))

const onlyIdx = process.argv.indexOf('--only')
const only = onlyIdx >= 0 ? new Set(process.argv[onlyIdx + 1].split(',')) : null
const want = (key) => !only || only.has(key)

// 桌面 1440×900、DPR 2：构图框约 1400 像素见方；点亮静帧按人体区宽度约 1600 像素，够 2 倍屏不放大
const VIEW = { width: 1440, height: 900, dpr: 2 }
const POSTER_W = 1400
const LIT_W = 1600

async function main() {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) throw new Error('先 npm run build')
  fs.mkdirSync(OUT, { recursive: true })
  const srv = await startDistServer(DIST)
  const userDataDir = fs.mkdtempSync(path.join(resolveBrowserTempParentDir(), 'bodymap-stills-'))
  const b = await launchBrowser({ userDataDir })
  let written = 0
  try {
    for (const theme of ['light', 'dark']) {
      const { page, evalJs, waitFor } = await openPage(b.hostPort, b.browser)
      await page.send('Emulation.setDeviceMetricsOverride', { width: VIEW.width, height: VIEW.height, deviceScaleFactor: VIEW.dpr, mobile: false })
      await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `try { localStorage.setItem('vitepress-theme-appearance', '${theme}') } catch (e) {}`,
      })
      await page.send('Page.navigate', { url: `http://127.0.0.1:${srv.port}${BASE}?still=1` })
      const ok = await waitFor(`window.__bodyMap?.getState?.().mode === '3d' && window.__bodyMap.getState().poseT === 1`, 60000)
      if (!ok) throw new Error(`${theme}：三维没有在 60 秒内就绪`)
      const gpu = await evalJs(`window.__bodyMap.isSoftwareGl`)
      if (gpu && process.env.FORCE_SWIFTSHADER !== '1') throw new Error('当前是软件渲染，静帧画质不作数；请在有 GPU 的机器上出')

      await evalJs(`(${installCapture.toString()})()`)
      const settle = () => evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 120)))))`)
      const save = async (name, kind, w, q) => {
        const dataUrl = await evalJs(`window.__captureStill(${JSON.stringify(kind)}, ${w}, ${q})`, 30000)
        const m = /^data:image\/webp;base64,(.+)$/.exec(dataUrl || '')
        if (!m) throw new Error(`${name}：没拿到 webp`)
        const buf = Buffer.from(m[1], 'base64')
        fs.writeFileSync(path.join(OUT, `${name}-${theme}.webp`), buf)
        written++
        console.log(`  ${name}-${theme}.webp  ${(buf.length / 1024).toFixed(1)} KiB`)
      }

      if (want('poster')) {
        await evalJs(`window.__bodyMap.resetToFullBody(true)`)
        await settle()
        await save('poster', 'poster', POSTER_W, 0.84)
      }
      for (const p of PACK.problems) {
        if (!want(`p-${p.id}`)) continue
        await evalJs(`window.__bodyMap.resetToFullBody(true)`)
        await evalJs(`window.__bodyMap.selectProblem(${JSON.stringify(p.id)}, true)`)
        await settle()
        const st = await evalJs(`window.__bodyMap.getState()`)
        if (st.activeProblemId !== p.id) throw new Error(`${p.id} 没有选中`)
        await save(`p-${p.id}`, "lit", LIT_W, 0.70)
      }
      for (const m of PACK.muscles) {
        if (!want(`m-${m.id}`)) continue
        await evalJs(`window.__bodyMap.resetToFullBody(true)`)
        await evalJs(`window.__bodyMap.selectSingleMuscle(${JSON.stringify(m.id)}, true)`)
        await settle()
        const st = await evalJs(`window.__bodyMap.getState()`)
        if (st.pickedCardId !== m.id) throw new Error(`${m.id} 没有选中`)
        await save(`m-${m.id}`, "lit", LIT_W, 0.70)
      }
      await page.ws.close()
    }
  } finally {
    await closeBrowser(b)
    srv.server.close()
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
  console.log(`✓ 写出 ${written} 张静帧到 ${path.relative(ROOT, OUT)}/`)
}

// 在页面里裁画布：poster 按构图框，点亮图按右侧人体区（从舞台顶到署名之上），点亮图四边羽化
function installCapture() {
  window.__captureStill = (kind, outW, q) => {
    const c = document.getElementById('gl-canvas')
    const sh = document.getElementById('stage-shell').getBoundingClientRect()
    const k = c.width / sh.width
    let r
    if (kind === 'poster') {
      const f = document.getElementById('vit-frame').getBoundingClientRect()
      r = { x: f.left - sh.left, y: f.top - sh.top, w: f.width, h: f.height * 1.04 }
    } else {
      const s = document.getElementById('figure-slot').getBoundingClientRect()
      r = { x: s.left - sh.left, y: 0, w: s.width, h: s.bottom - sh.top }
    }
    const outH = Math.round(outW * r.h / r.w)
    const o = document.createElement('canvas')
    o.width = outW
    o.height = outH
    const g = o.getContext('2d')
    g.imageSmoothingEnabled = true
    g.imageSmoothingQuality = 'high'
    g.drawImage(c, r.x * k, r.y * k, r.w * k, r.h * k, 0, 0, outW, outH)
    if (kind === 'lit') {
      g.globalCompositeOperation = 'destination-in'
      const fx = g.createLinearGradient(0, 0, outW, 0)
      fx.addColorStop(0, 'rgba(0,0,0,0)')
      fx.addColorStop(0.07, 'rgba(0,0,0,1)')
      fx.addColorStop(0.93, 'rgba(0,0,0,1)')
      fx.addColorStop(1, 'rgba(0,0,0,0)')
      g.fillStyle = fx
      g.fillRect(0, 0, outW, outH)
      const fy = g.createLinearGradient(0, 0, 0, outH)
      fy.addColorStop(0, 'rgba(0,0,0,0)')
      fy.addColorStop(0.06, 'rgba(0,0,0,1)')
      fy.addColorStop(0.93, 'rgba(0,0,0,1)')
      fy.addColorStop(1, 'rgba(0,0,0,0)')
      g.fillStyle = fy
      g.fillRect(0, 0, outW, outH)
    }
    return o.toDataURL('image/webp', q)
  }
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
