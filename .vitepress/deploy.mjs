// 构建结束后按部署目标补文件：robots.txt、Cloudflare Pages 的 _headers / _redirects、旧地址跳转。
// 什么环境变量都不设时，这里一个文件都不写，GitHub Pages 的产物和以前一样。
import fs from 'node:fs'
import path from 'node:path'
import { SITE_BASE, CANONICAL_ROOT, REDIRECT_ROOT, IS_CLOUDFLARE_PAGES, encodeRelPath } from './site-env.mjs'

// GitHub Pages 用过的路径前缀：有人把 github.io 链接里的域名换成新域名时，还能落到同一页。
// /Body-Manual/ 是现在的仓库名；/body-asymmetry-guide/ 是 2026-12-15 改名前的旧名，已经发出去的链接里还有
const LEGACY_GITHUB_BASES = ['/Body-Manual/', '/body-asymmetry-guide/']

export const CLOUDFLARE_HEADERS = [
  '# 由 .vitepress/deploy.mjs 在 Cloudflare Pages 构建时生成',
  '# 页面和没有哈希的文件（人体模型、定位图等）：浏览器每次回源确认，内容改了马上生效',
  '/*',
  '  Cache-Control: public, max-age=0, must-revalidate',
  '',
  '# assets/ 里的脚本、样式、字体文件名带内容哈希，内容一改文件名就变，可以长期缓存',
  '/assets/*',
  '  ! Cache-Control',
  '  Cache-Control: public, max-age=31536000, immutable',
  '',
  '# pages.dev 默认地址只作备用，不让搜索引擎收录',
  'https://:project.pages.dev/*',
  '  X-Robots-Tag: noindex',
  '',
].join('\n')

export const CLOUDFLARE_REDIRECTS = [
  '# 由 .vitepress/deploy.mjs 在 Cloudflare Pages 构建时生成',
  '# 把 github.io 链接的域名换成新域名、路径里还带着 /Body-Manual/ 或改名前的 /body-asymmetry-guide/ 时，去掉这段前缀（静态规则在前）',
  ...LEGACY_GITHUB_BASES.flatMap((b) => [`${b.slice(0, -1)} / 301`, `${b}* /:splat 301`]),
  '',
].join('\n')

export function writeDeployFiles(outDir) {
  if (SITE_BASE === '/' && !REDIRECT_ROOT) {
    fs.writeFileSync(path.join(outDir, 'robots.txt'), `User-agent: *\nAllow: /\n\nSitemap: ${CANONICAL_ROOT}sitemap.xml\n`)
  }
  if (IS_CLOUDFLARE_PAGES) {
    fs.writeFileSync(path.join(outDir, '_headers'), CLOUDFLARE_HEADERS)
    fs.writeFileSync(path.join(outDir, '_redirects'), CLOUDFLARE_REDIRECTS)
  }
}

function walkHtml(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) walkHtml(full, out)
    else if (ent.name.endsWith('.html')) out.push(full)
  }
  return out
}

// 构建目录里的 HTML 文件 → 站内相对网址（cleanUrls：去掉 .html；目录页留结尾斜杠）。404 页返回 null
export function htmlFileToRel(outDir, file) {
  const rel = path.relative(outDir, file).split(path.sep).join('/')
  if (rel === '404.html') return null
  if (rel === 'index.html' || rel.endsWith('/index.html')) return rel.slice(0, -'index.html'.length)
  return rel.slice(0, -'.html'.length)
}

const escAttr = (t) => t.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

export const REDIRECT_MARK = 'data-redirect-to-new-site'

export function redirectSnippet(rel, html) {
  const target = REDIRECT_ROOT + (rel === null ? '' : encodeRelPath(rel))
  const parts = []
  if (!/<meta\s+name="robots"\s+content="[^"]*noindex/i.test(html)) parts.push('<meta name="robots" content="noindex">')
  if (rel !== null && !/<link\s+rel="canonical"/i.test(html)) parts.push(`<link rel="canonical" href="${escAttr(target)}">`)
  // 脚本保留路径、查询参数和锚点；关掉脚本的浏览器走 meta refresh，落到同一页（不带查询参数和锚点）
  parts.push(
    `<script ${REDIRECT_MARK}>(function(){var b=${JSON.stringify(SITE_BASE)},p=location.pathname;` +
    `p=p.indexOf(b)===0?p.slice(b.length):'';location.replace(${JSON.stringify(REDIRECT_ROOT)}+p+location.search+location.hash)})()</script>`,
  )
  parts.push(`<meta http-equiv="refresh" content="0; url=${escAttr(target)}">`)
  return parts.join('')
}

// 跳转构建：每个 HTML 文件在 <meta charset> 后面插入跳转，越早执行越好。
// 短链页和旧 body-map-preview 这类本身就是跳转的小页面整页换掉，只留一次跳转，免得两段脚本抢着跳
export function injectRedirects(outDir) {
  for (const file of walkHtml(outDir)) {
    const html = fs.readFileSync(file, 'utf-8')
    if (html.includes(REDIRECT_MARK)) continue
    const rel = htmlFileToRel(outDir, file)
    if (/location\.replace\(/.test(html) && !html.includes('<div id="app"')) {
      // 原页的 canonical 如果是相对地址（如 body-map-preview 的 ../），换算成新地址
      const href = html.match(/<link\s+rel="canonical"\s+href="([^"]*)"/i)?.[1] ?? ''
      let canonical = ''
      if (href) {
        const resolved = new URL(href, 'https://old.invalid' + SITE_BASE + (rel ?? ''))
        const abs = /^https?:/i.test(href) ? href
          : REDIRECT_ROOT + (resolved.pathname.startsWith(SITE_BASE) ? resolved.pathname.slice(SITE_BASE.length) : '')
        canonical = `<link rel="canonical" href="${escAttr(abs)}">`
      }
      fs.writeFileSync(file,
        `<!doctype html><meta charset="utf-8">${canonical}${redirectSnippet(rel, canonical)}` +
        `<meta name="viewport" content="width=device-width,initial-scale=1"><title>网站已搬到新地址</title>` +
        `<p>网站已搬到新地址：<a href="${escAttr(REDIRECT_ROOT + (rel === null ? '' : encodeRelPath(rel)))}">${escAttr(REDIRECT_ROOT)}</a></p>`)
      continue
    }
    const snippet = redirectSnippet(rel, html)
    const m = html.match(/<meta\s+charset=[^>]*>/i) ?? html.match(/<head[^>]*>/i)
    const at = m ? m.index + m[0].length : 0
    fs.writeFileSync(file, html.slice(0, at) + snippet + html.slice(at))
  }
}
