#!/usr/bin/env node
/**
 * 条目页人体定位图：46 个问题 + 34 张肌群卡，每条一张「正面 | 背面」两个小人体，浅深两套。
 *
 * 用首页同一个页面（?still=1）、同一份 pack.json 点亮这一条，手臂放下，机位转到全身正面和背面各拍一次，
 * 在页面里拼成一张、铺上舞台底色，存成 webp。读的是 .vitepress/dist，先 npm run build。
 *
 *   node tools/render-body-locators.mjs            # 全部
 *   node tools/render-body-locators.mjs --only P08,5-1
 *
 * 输出 public/body-map/locator/<id>-<light|dark>.webp。需要真 GPU，软件渲染出的图不作数。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BASE, startDistServer, resolveBrowserTempParentDir, launchBrowser, closeBrowser, openPage } from './lib/headless.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DIST = path.join(ROOT, '.vitepress/dist')
const OUT = path.join(ROOT, 'public/body-map/locator')
const PACK = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/body-map/data/pack.json'), 'utf8'))
// 默认左正面、右背面；正背面都看不清的条目换角度（和条目页组件读同一份）
const VIEWS = JSON.parse(fs.readFileSync(path.join(ROOT, '.vitepress/theme/locator-views.json'), 'utf8'))

const onlyIdx = process.argv.indexOf('--only')
const only = onlyIdx >= 0 ? new Set(process.argv[onlyIdx + 1].split(',')) : null

// 1440×900、DPR 2 下拍，单个人体裁成 0.40 倍画布高的竖条（两手不挨着），再缩到 CELL_W 宽
const VIEW = { width: 1440, height: 900, dpr: 2 }
const CELL_W = 280
const CROP_W_OVER_H = 0.40
const QUALITY = 0.8

async function main() {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) throw new Error('先 npm run build')
  fs.mkdirSync(OUT, { recursive: true })
  const srv = await startDistServer(DIST)
  const userDataDir = fs.mkdtempSync(path.join(resolveBrowserTempParentDir(), 'bodymap-locator-'))
  const b = await launchBrowser({ userDataDir })
  const entries = [
    ...PACK.problems.map((p) => ({ id: p.id, kind: 'p' })),
    ...PACK.muscles.map((m) => ({ id: m.id, kind: 'm' })),
  ].filter((e) => !only || only.has(e.id))
  let written = 0
  let bytes = 0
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
      if (await evalJs(`window.__bodyMap.isSoftwareGl`) && process.env.FORCE_SWIFTSHADER !== '1') {
        throw new Error('当前是软件渲染，定位图画质不作数；请在有 GPU 的机器上出')
      }
      await evalJs(`(${installLocatorCapture.toString()})(${CELL_W}, ${CROP_W_OVER_H})`)
      const settle = () => evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 80))))`)

      for (const e of entries) {
        await evalJs(`window.__bodyMap.resetToFullBody(true)`)
        if (e.kind === 'p') await evalJs(`window.__bodyMap.selectProblem(${JSON.stringify(e.id)}, true)`)
        else await evalJs(`window.__bodyMap.selectSingleMuscle(${JSON.stringify(e.id)}, true)`)
        await settle()
        const st = await evalJs(`window.__bodyMap.getState()`)
        if ((e.kind === 'p' ? st.activeProblemId : st.pickedCardId) !== e.id) throw new Error(`${e.id} 没有选中`)
        const views = VIEWS[e.id] ?? ['front', 'back']
        const dataUrl = await evalJs(`window.__captureLocator(${QUALITY}, ${JSON.stringify(views)})`, 30000)
        const m = /^data:image\/webp;base64,(.+)$/.exec(dataUrl || '')
        if (!m) throw new Error(`${e.id}：没拿到 webp`)
        const buf = Buffer.from(m[1], 'base64')
        fs.writeFileSync(path.join(OUT, `${e.id}-${theme}.webp`), buf)
        written++
        bytes += buf.length
        console.log(`  ${e.id}-${theme}.webp  ${(buf.length / 1024).toFixed(1)} KiB`)
      }
      await page.ws.close()
    }
  } finally {
    await closeBrowser(b)
    srv.server.close()
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
  console.log(`✓ 写出 ${written} 张定位图到 ${path.relative(ROOT, OUT)}/，共 ${(bytes / 1024 / 1024).toFixed(2)} MiB`)
}

// 页面里：正面拍一次、背面拍一次，各裁中间一条竖条，左右并排拼到舞台底色上
function installLocatorCapture(cellW, cropWOverH) {
  const stageBase = () => {
    const bg = getComputedStyle(document.getElementById('stage-shell')).backgroundImage
    const m = /rgba?\([^)]+\)/.exec(bg)
    return m ? m[0] : '#f2ece0'
  }
  const grab = (g, side, dx, cellH) => {
    window.__bodyMap.locatorView(side)
    const c = document.getElementById('gl-canvas')
    const ch = c.height
    const cw = Math.round(ch * cropWOverH)
    const sx = Math.round((c.width - cw) / 2)
    g.drawImage(c, sx, 0, cw, ch, dx, 0, cellW, cellH)
  }
  window.__captureLocator = (q, views) => {
    const c = document.getElementById('gl-canvas')
    const cellH = Math.round(cellW / cropWOverH)
    const o = document.createElement('canvas')
    o.width = cellW * 2
    o.height = cellH
    const g = o.getContext('2d')
    g.imageSmoothingEnabled = true
    g.imageSmoothingQuality = 'high'
    g.fillStyle = stageBase()
    g.fillRect(0, 0, o.width, o.height)
    grab(g, views[0], 0, cellH)
    grab(g, views[1], cellW, cellH)
    void c
    return o.toDataURL('image/webp', q)
  }
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
