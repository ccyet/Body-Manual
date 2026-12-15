// 站点地址、旧地址跳转和备案号，全部由环境变量决定；构建配置、搜索门禁和人体地图验收脚本共用这一份。
// 什么都不设时和改造前完全一样：GitHub Pages 子路径 /body-asymmetry-guide/。
//
//   SITE_BASE      站点路径前缀。默认 /body-asymmetry-guide/；自有域名时设 /
//   SITE_URL       站点网址，用于 sitemap、canonical、robots.txt、短链等所有绝对地址。
//                  默认 https://ccyet.github.io/body-asymmetry-guide/。只写域名（https://www.example.com）时接上 SITE_BASE，这时 SITE_BASE 必须设
//   REDIRECT_TO    新网站的域名（如 https://www.example.com）。设了以后，这份构建的每个页面都跳到新域名下的同一路径（只给 GitHub Pages 那份构建用）
//   ICP_NUMBER     ICP 备案号，例：京ICP备2026000000号-1。不设不显示
//   GONGAN_NUMBER  公安备案号，例：京公网安备11010502000000号。不设不显示

const DEFAULT_BASE = '/body-asymmetry-guide/'
const DEFAULT_URL = 'https://ccyet.github.io/body-asymmetry-guide/'

const env = (name) => String(process.env[name] ?? '').trim()

function normalizeBase(raw) {
  let b = raw || DEFAULT_BASE
  if (!b.startsWith('/')) b = '/' + b
  if (!b.endsWith('/')) b += '/'
  if (!/^\/(?:[A-Za-z0-9._-]+\/)*$/.test(b)) {
    throw new Error(`SITE_BASE 只能由字母、数字、点、下划线、连字符和斜杠组成，现在是「${raw}」`)
  }
  return b
}

// 网址只认 https；本机回环地址允许 http，方便本地测试
function parseHttpsUrl(name, raw) {
  let u
  try { u = new URL(raw) } catch { throw new Error(`${name} 不是有效网址：「${raw}」`) }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)
  if (u.protocol !== 'https:' && !(loopback && u.protocol === 'http:')) {
    throw new Error(`${name} 要用 https:// 开头，现在是「${raw}」`)
  }
  if (u.hostname.endsWith('.')) {
    throw new Error(`${name} 的域名末尾不要带点：「${raw}」`)
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new Error(`${name} 不要带账号、查询参数或 # 锚点：「${raw}」`)
  }
  return u
}

function resolveSiteRoot(raw, base) {
  const u = parseHttpsUrl('SITE_URL', raw || DEFAULT_URL)
  let p = u.pathname.endsWith('/') ? u.pathname : u.pathname + '/'
  if (p === '/') {
    // 只写了域名：SITE_BASE 也设了才接上它；SITE_BASE 没设多半是漏了，直接报错
    if (raw && !env('SITE_BASE')) {
      throw new Error(`SITE_URL 只写了域名（${raw}），SITE_BASE 却没设。自有域名请同时设 SITE_BASE=/`)
    }
    p = base
  }
  if (p !== base) {
    throw new Error(`SITE_URL 的路径「${p}」和 SITE_BASE「${base}」对不上。自有域名请同时设 SITE_BASE=/ 和 SITE_URL=https://www.<域名>`)
  }
  return u.origin + p
}

// 跳转目标只认新域名的根路径；和旧站同源会在旧站里自己跳自己（404 页会不停往路径里加前缀）
function resolveRedirectRoot(raw, siteRoot) {
  if (!raw) return ''
  const u = parseHttpsUrl('REDIRECT_TO', raw)
  if (u.pathname !== '/' && u.pathname !== '') {
    throw new Error(`REDIRECT_TO 只写新网站的域名，不要带路径：「${raw}」`)
  }
  if (u.origin === new URL(siteRoot).origin) {
    throw new Error(`REDIRECT_TO（${u.origin}）和现在的站点同一个域名，会自己跳自己`)
  }
  return u.origin + '/'
}

// 备案号只会有汉字、字母、数字、连字符和空格；其他字符（尖括号、引号等）会进页面脚本，直接拒绝
function checkFilingNumber(name, raw) {
  if (!raw) return ''
  if (raw.length > 40 || !/^[\u4e00-\u9fa5A-Za-z0-9\- ]+$/.test(raw)) {
    throw new Error(`${name} 只能包含汉字、字母、数字、连字符和空格，最长 40 个字：「${raw}」`)
  }
  return raw
}

// 公安备案号里取出数字编码，用来拼查询链接；取不出就只显示文字
function gonganCode(num) {
  const m = num.match(/(\d{10,20})/)
  return m ? m[1] : ''
}

export const SITE_BASE = normalizeBase(env('SITE_BASE'))
export const SITE_ROOT = resolveSiteRoot(env('SITE_URL'), SITE_BASE)
export const REDIRECT_ROOT = resolveRedirectRoot(env('REDIRECT_TO'), SITE_ROOT)
// 搜索引擎认的地址：跳转构建认新地址，其余认本站地址
export const CANONICAL_ROOT = REDIRECT_ROOT || SITE_ROOT
export const ICP_NUMBER = checkFilingNumber('ICP_NUMBER', env('ICP_NUMBER'))
export const GONGAN_NUMBER = checkFilingNumber('GONGAN_NUMBER', env('GONGAN_NUMBER'))
export const GONGAN_CODE = gonganCode(GONGAN_NUMBER)

// Cloudflare Pages 构建时平台会设 CF_PAGES=1；那边只用根路径，漏设 SITE_BASE 时一开始就停下
export const IS_CLOUDFLARE_PAGES = process.env.CF_PAGES === '1'
if (IS_CLOUDFLARE_PAGES && SITE_BASE !== '/') {
  throw new Error('Cloudflare Pages 构建要设 SITE_BASE=/ 和 SITE_URL=https://www.<域名>（见 部署说明.md 第一步）')
}

// 站内相对路径（不带开头斜杠，如「问题/P10_长短腿」）编码成网址路径
export const encodeRelPath = (rel) => rel.split('/').map(encodeURIComponent).join('/')
export const canonicalUrl = (rel) => CANONICAL_ROOT + encodeRelPath(rel)
