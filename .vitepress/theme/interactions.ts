// 页面上的状态变化都在这里交代清楚：出处展开收起、引用编号跳转与返回、落点提示、换页、深浅色切换。
// 全站只用 custom.css 里那一套时长和曲线；系统开了「减少动态效果」时全部直接到位。

const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches
const cssVar = (name: string, fallback: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback
const ms = (name: string, fallback: number) => {
  const v = cssVar(name, '')
  const n = parseFloat(v)
  return Number.isFinite(n) ? (v.endsWith('ms') ? n : n * 1000) : fallback
}
const EASE_OUT = () => cssVar('--ease-out', 'cubic-bezier(0.22, 1, 0.36, 1)')

/* ───────── 出处：展开收起有过程，过程中再点能接上 ───────── */
const running = new WeakMap<HTMLElement, Animation>()

export function setRefs(d: HTMLDetailsElement, open: boolean, animate = true) {
  const body = d.querySelector<HTMLElement>('.refs-body')
  if (!body) { d.open = open; return }
  const from = d.open ? body.getBoundingClientRect().height : 0
  running.get(body)?.cancel()
  d.dataset.state = open ? 'open' : 'closed'
  if (open) d.open = true
  const full = body.scrollHeight
  if (!animate || reduced()) { body.style.overflow = ''; d.open = open; return }
  // 只动看得见的那一段：出处很长时，超出一屏的部分直接到位
  const cap = window.innerHeight
  const to = open ? Math.min(full, Math.max(cap, from)) : 0
  const start = Math.min(from, cap)
  body.style.overflow = 'hidden'
  const a = body.animate(
    [{ height: start + 'px', opacity: open ? 0.4 : 1 }, { height: to + 'px', opacity: open ? 1 : 0 }],
    { duration: ms(open ? '--dur-panel' : '--dur-state', open ? 220 : 160), easing: open ? EASE_OUT() : cssVar('--ease-standard', 'cubic-bezier(0.2, 0, 0, 1)') },
  )
  running.set(body, a)
  // 只收拾自己这一段：被新的操作顶掉时，裁剪交给新动画管
  a.onfinish = () => {
    if (running.get(body) !== a) return
    body.style.overflow = ''
    if (!open) d.open = false
    running.delete(body)
  }
}

/* ───────── 落点提示：跳到哪一段，那一段亮一下 ───────── */
export function flash(el: Element | null) {
  if (!el || reduced()) return
  el.animate(
    [{ backgroundColor: 'rgba(255, 107, 74, 0.22)' }, { backgroundColor: 'rgba(255, 107, 74, 0)' }],
    { duration: 1100, easing: 'ease-out', delay: 120 },
  )
}

function targetOfHash(): HTMLElement | null {
  const h = decodeURIComponent(location.hash.slice(1))
  return h ? document.getElementById(h) : null
}

// 链接直接指向出处或某一条出处时，替读者把折叠打开
export function revealHashTarget(withFlash = true) {
  const el = targetOfHash()
  if (!el) return
  const d = el.closest<HTMLDetailsElement>('details.refs')
  if (d && !d.open) {
    setRefs(d, true, false)
    requestAnimationFrame(() => el.scrollIntoView({ block: el === d ? 'start' : 'center' }))
  }
  if (withFlash) flash(el.matches('details') ? el.querySelector('summary') : el)
}

/* ───────── 页内滚动：固定时长，路远也不拖；读者自己一动就让开 ───────── */
let scrollRaf = 0
function stopScroll() {
  cancelAnimationFrame(scrollRaf)
  scrollRaf = 0
  for (const t of ['wheel', 'touchstart', 'keydown', 'pointerdown']) window.removeEventListener(t, stopScroll)
}
function scrollToY(top: number) {
  stopScroll()
  const max = document.documentElement.scrollHeight - window.innerHeight
  const to = Math.max(0, Math.min(top, max))
  const from = window.scrollY
  if (reduced() || Math.abs(to - from) < 2) { window.scrollTo(0, to); return }
  const dur = 450
  const t0 = performance.now()
  for (const t of ['wheel', 'touchstart', 'keydown', 'pointerdown']) window.addEventListener(t, stopScroll, { passive: true, once: true })
  const step = (now: number) => {
    const p = Math.min(1, (now - t0) / dur)
    const e = 1 - Math.pow(1 - p, 4)
    window.scrollTo(0, from + (to - from) * e)
    if (p < 1) scrollRaf = requestAnimationFrame(step)
    else stopScroll()
  }
  scrollRaf = requestAnimationFrame(step)
}

/* ───────── 引用编号：点一下到对应出处，再点一下回到刚才读的地方 ───────── */
let back: { top: number; from: HTMLElement; btn: HTMLButtonElement } | null = null

function clearBack() {
  back?.btn.remove()
  back = null
}

function jumpToRef(a: HTMLAnchorElement) {
  const li = document.getElementById('ref-' + a.dataset.ref)
  const d = li?.closest<HTMLDetailsElement>('details.refs')
  if (!li || !d) return
  clearBack()
  // 记的是这个编号当时在屏幕上的位置，不是页面坐标：中途转屏、改窗口大小后照样回得准
  const top = a.getBoundingClientRect().top
  if (!d.open || d.dataset.state === 'closed') setRefs(d, true, false)
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'ref-back'
  btn.textContent = '回到刚才读的地方'
  li.appendChild(btn)
  back = { top, from: a, btn }
  btn.addEventListener('click', () => {
    const b = back
    if (!b) return
    clearBack()
    // 窗口变矮后原来的位置可能已经在屏幕外，那就放到屏幕中间
    const keep = b.top >= 0 && b.top <= window.innerHeight - 20 ? b.top : window.innerHeight / 2
    scrollToY(window.scrollY + b.from.getBoundingClientRect().top - keep)
    flash(b.from.closest('.cite'))
  })
  const r = li.getBoundingClientRect()
  scrollToY(window.scrollY + r.top - (window.innerHeight - r.height) / 2)
  flash(li)
}

export function onDocClick(e: MouseEvent) {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
  const t = e.target as HTMLElement
  const cite = t.closest<HTMLAnchorElement>('.vp-doc .cite a[data-ref]')
  if (cite) {
    // 不改地址栏：这是页内的一次来回，不该占一格浏览器后退
    e.preventDefault()
    e.stopPropagation()
    jumpToRef(cite)
    return
  }
  const summary = t.closest<HTMLElement>('details.refs > summary')
  if (summary) {
    e.preventDefault()
    const d = summary.parentElement as HTMLDetailsElement
    const isOpen = d.open && d.dataset.state !== 'closed'
    if (isOpen) clearBack()
    setRefs(d, !isOpen)
  }
}

/* ───────── 换页：新内容轻轻落位，侧栏和顶栏不动 ───────── */
export function pageEnter() {
  clearBack()
  stopScroll()
  if (reduced()) return
  const el = document.querySelector<HTMLElement>('.VPDoc .content-container, .VPHome, .NotFound')
  // 只淡入，不带位移：翻页要安静
  el?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: ms('--dur-state', 160), easing: cssVar('--ease-standard', 'cubic-bezier(0.2, 0, 0, 1)') })
}

/* ───────── 搜索：读者有要搜的意思时先把索引取好，打开就能出结果 ───────── */
let warmed = false
export function warmSearch() {
  if (warmed) return
  if ((navigator as any).connection?.saveData) return
  warmed = true
  // @ts-ignore 由 VitePress 提供的虚拟模块
  import('@localSearchIndex').then((m) => Promise.all(Object.values(m.default as Record<string, () => Promise<unknown>>).map((f) => f()))).then(() => { ready = true }).catch(() => { warmed = false })
}
let ready = false
export const isSearchWarm = () => ready
// 解析好的索引留在这里：解析一次要占主线程近 200 毫秒，只在第一次打开搜索时付这一次
export const searchCache: { index?: unknown } = {}
