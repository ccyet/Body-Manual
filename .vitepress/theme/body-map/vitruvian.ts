// 维特鲁威线稿的几何：画在「圆的外接正方形」里，边长记作 1000。
// 圆心在肚脐，圆的下缘就是足底；正方形从足底到头顶、边长等于身高。数据来自 pack.json 的 vitruvian（导出模型时量出来的比例）。
export interface VitruvianMeta {
  navelRatio: number
  pubisRatio: number
  chinRatio: number
  ghostPolylines: [number, number][][]
}

export interface VitruvianGeometry {
  circle: { cx: number; cy: number; r: number }
  square: { x: number; y: number; size: number }
  main: string
  guides: string
  ghosts: string[]
}

const f = (n: number) => Math.round(n * 10) / 10

export function buildVitruvian(v: VitruvianMeta): VitruvianGeometry {
  const navelR = v.navelRatio || 0.605
  const H = 1000 / (2 * navelR) // 身高在这个坐标里的长度
  const cx = 500
  const sole = 1000
  const top = sole - H
  const left = cx - H / 2
  const right = cx + H / 2
  const px = 1000 / 720 // 线稿按约 720px 大小设计细节长度
  const seg = (x1: number, y1: number, x2: number, y2: number) => `M${f(x1)} ${f(y1)}L${f(x2)} ${f(y2)}`

  // 底部比例标尺：24 等分，四分点长刻度，两端各一掌的短刻度
  const rulerY = sole + Math.max(8 * px, H * 0.017)
  const main: string[] = [seg(left, rulerY, right, rulerY)]
  for (let i = 0; i <= 24; i++) {
    const quarter = i % 6 === 0
    if (!quarter && i >= 6 && i <= 18) continue
    const x = left + (i / 24) * H
    const len = (quarter ? 6.2 : 3.4) * px
    main.push(seg(x, rulerY - len / 2, x, rulerY + len / 2))
  }

  // 辅助刻度：中轴、肚脐水平、下巴 / 3/4 / 耻骨 / 1/4 分段、四角外延
  const g: string[] = [
    seg(cx, -6 * px, cx, top),
    seg(cx, sole, cx, rulerY + 4 * px),
    seg(left - 7 * px, 500, left + 6 * px, 500),
    seg(right - 6 * px, 500, right + 7 * px, 500),
  ]
  for (const r of [v.chinRatio || 0.875, 0.75, v.pubisRatio || 0.5, 0.25]) {
    const y = sole - r * H
    const half = Math.abs(r - (v.pubisRatio || 0.5)) < 0.01
    const tin = (half ? 12 : 7.5) * px
    const tout = (half ? 6 : 0) * px
    g.push(seg(left - tout, y, left + tin, y), seg(right - tin, y, right + tout, y))
  }
  for (const u of [-0.25, 0, 0.25]) g.push(seg(cx + u * H, top - 4 * px, cx + u * H, top + 4 * px))
  const ext = 9 * px
  for (const [sx, dx] of [[left, -ext], [right, ext]] as const) {
    g.push(seg(sx, top, sx + dx, top), seg(sx, sole, sx + dx, sole), seg(sx, top, sx, top - ext), seg(sx, sole, sx, sole + ext))
  }

  // 原画里的第二重肢体：只当很淡的线稿出现
  const ghosts = (v.ghostPolylines || [])
    .filter((p) => p.length >= 4)
    .map((p) => p.map(([u, vv], i) => `${i ? 'L' : 'M'}${f(cx + u * H)} ${f(sole - vv * H)}`).join(''))

  return {
    circle: { cx, cy: 500, r: 500 },
    square: { x: f(left), y: f(top), size: f(H) },
    main: main.join(''),
    guides: g.join(''),
    ghosts,
  }
}
