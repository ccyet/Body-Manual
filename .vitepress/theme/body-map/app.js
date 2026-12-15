// three 和三个插件按需加载：省流量、减少动态效果、不支持 WebGL 的读者停在静帧，不下载这部分代码。
let THREE = null
let OrbitControls = null
let GLTFLoader = null
let DRACOLoader = null
let threeModulesPromise = null
function loadThreeModules() {
  if (!threeModulesPromise) {
    threeModulesPromise = Promise.all([
      import('three'),
      import('./vendor/addons/controls/OrbitControls.js'),
      import('./vendor/addons/loaders/GLTFLoader.js'),
      import('./vendor/addons/loaders/DRACOLoader.js'),
    ]).then(([three, oc, gl, dr]) => {
      THREE = three
      OrbitControls = oc.OrbitControls
      GLTFLoader = gl.GLTFLoader
      DRACOLoader = dr.DRACOLoader
    }).catch((err) => {
      threeModulesPromise = null
      throw err
    })
  }
  return threeModulesPromise
}

// 首页人体地图。组件挂载后调用 createBodyMap()，拿到的句柄负责换深浅色、开三维和销毁。
// 只碰 root 里面的节点；全局监听都经 listen() 登记，destroy() 时一并解绑，换页离开首页不留残留。
export function createBodyMap({ root, assetBase, siteBase = '/', isDark = false } = {}) {
  const asset = (p) => assetBase + String(p).replace(/^\.?\//, '')
  const listeners = []
  function listen(target, type, fn, opts) {
    target.addEventListener(type, fn, opts)
    listeners.push([target, type, fn, opts])
  }
  function unlisten(target, type, fn) {
    target.removeEventListener(type, fn)
    const i = listeners.findIndex((x) => x[0] === target && x[1] === type && x[2] === fn)
    if (i >= 0) listeners.splice(i, 1)
  }
  let destroyed = false


  const params = new URLSearchParams(location.search)
  const IS_STILL = params.get('still') === '1'
  if (IS_STILL) root.classList.add('is-still')
  const manualClock = params.get('manualClock') === '1'

  // 在任何 URL 同步之前一次性快照初始查询参数，防止主题初始化或降级路径覆盖 ?p= / ?m=
  const INITIAL_QUERY = {
    prob: params.get('p') || params.get('problem') || null,
    card: params.get('m') || params.get('card') || null,
    layer: params.get('layer') || null,
    waitHi: params.get('waitHi') === '1',
  }

  function clampTimeoutParam(paramName, fallbackMs) {
    const raw = Number(params.get(paramName))
    if (!Number.isFinite(raw) || raw <= 0) return fallbackMs
    return Math.min(60000, Math.max(120, Math.round(raw)))
  }

  const REQ_TIMEOUT_PACK_MS = clampTimeoutParam('packTimeoutMs', 8000)
  const REQ_TIMEOUT_GLB_MS = clampTimeoutParam('glbTimeoutMs', 20000)
  const REQ_TIMEOUT_MORPH_MS = clampTimeoutParam('morphTimeoutMs', 8000)
  const REQ_TIMEOUT_REGION_MS = clampTimeoutParam('regionTimeoutMs', 12000)

  const motionQuery = matchMedia('(prefers-reduced-motion: reduce)')
  let reducedMotion = motionQuery.matches || params.get('reducedMotion') === '1'
  if (reducedMotion) root.classList.add('is-reduced-motion')

  function isDataSaverEnabled() {
    if (params.get('saveData') === '1') return true
    if (params.get('saveData') === '0') return false
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection
    if (!conn) return false
    return Boolean(conn.saveData || ['slow-2g', '2g'].includes(conn.effectiveType || ''))
  }

  const HOT_IDS = ['P08', 'P02', 'P03', 'R07', 'P05', 'P12', 'P14', 'P16']
  const $ = (id) => document.getElementById(id)

  let srAnnounceTimer = null
  function announceSr(text) {
    const el = $('sr-announcer')
    if (!el || !text) return
    if (srAnnounceTimer) clearTimeout(srAnnounceTimer)
    el.textContent = ''
    srAnnounceTimer = setTimeout(() => {
      srAnnounceTimer = null
      el.textContent = text
    }, 16)
  }

  function setInertState(el, shouldBeInert) {
    if (!el) return
    if (shouldBeInert) el.setAttribute('inert', '')
    else el.removeAttribute('inert')
  }

  function cubicBezier(p1x, p1y, p2x, p2y) {
    return (x) => {
      if (x <= 0) return 0
      if (x >= 1) return 1
      let t = x
      for (let i = 0; i < 6; i++) {
        const cx = 3 * p1x * t * (1 - t) * (1 - t) + 3 * p2x * t * t * (1 - t) + t * t * t - x
        const dx = 3 * (1 - t) * (1 - t) * p1x + 6 * (1 - t) * t * (p2x - p1x) + 3 * t * t * (1 - p2x)
        if (Math.abs(dx) < 1e-6) break
        t = Math.min(1, Math.max(0, t - cx / dx))
      }
      return 3 * p1y * t * (1 - t) * (1 - t) + 3 * p2y * t * t * (1 - t) + t * t * t
    }
  }
  const easeOut = cubicBezier(0.22, 1.0, 0.36, 1.0)
  const easeStandard = cubicBezier(0.2, 0.0, 0.0, 1.0)

  let pack = null
  let muscleMap = {}
  let problemMap = {}
  let regionMap = {}
  let cardAnchors = {}
  let vitMeta = null

  let drawerOpen = false
  let activeCat = '体态'          // '体态' | '功能' | '康复' | '按部位'
  let activeBrowseRegion = 0      // 0 = 全部部位, 1..7 = 指定分区
  let activeRegionFocusId = null  // 分区飞入激活态
  let searchQuery = ''
  let activeProblemId = null
  let activeLayer = 'superficial' // 'superficial' | 'deep' | 'bone'
  let stageStyle = isDark ? 'dark' : 'paper'   // 浅色页 -> 'paper'，深色页 -> 'dark'
  let pickedCardId = null
  let hoveredCardId = null
  let suppressHoverUntil = 0
  let sheetMode = 'peek'
  let userMovedView = false
  let headClippedByCrop = false   // 当非头颈局部特写上缘将裁切头部时，自动隐去半透明头壳避免半截脏裁切
  let inViewport = true
  let modelReady = false
  let isSoftwareGl = false
  let firstDrawCostMs = 0
  let locatorFarBackup = null
  let prewarmDone = false
  let isFallbackMode = false
  let isDataErrorMode = false
  let hasVitruvianMorph = false
  let uiBound = false
  let initialQueryApplied = false
  let urlStateReady = false
  let bootRunId = 0

  let posterHideTimer = null
  let threeOnScreen = false       // 三维画布已经完全盖住静帧
  let threeRequested = false      // 已开始加载三维（自动或读者点了「转动看三维」）
  let prewarmTimerId = null
  let prewarmIdleId = null
  let prewarmContinuation = null
  let threeResizeHandler = null
  let stageResizeObserver = null
  let uiResizeObserver = null
  let stageIntersectionObserver = null
  let morphLoadError = null
  const regionLoadErrors = {}

  let lastCalloutKey = ''
  let cachedCalloutW = 0
  let cachedCalloutH = 0

  function isStageActiveAndVisible() {
    return inViewport && !document.hidden && !isFallbackMode && !isDataErrorMode
  }

  // 条目链接只认站内两类地址：/问题/xxx 与 /肌群/xxx（pack.json 里不带站点前缀），其余一律退回对应目录页
  function resolveSafeInSiteEntryHref(rawHref, expectedType) {
    const subDir = expectedType === 'problem' ? '问题/' : '肌群/'
    const fallback = siteBase + (expectedType === 'problem' ? '索引_按问题' : '索引_按部位')
    if (typeof rawHref !== 'string') return fallback
    const rel = rawHref.trim().replace(/^\//, '')
    if (!rel.startsWith(subDir)) return fallback
    const rest = rel.slice(subDir.length)
    if (!rest || /[/\\?#:]|\.\./.test(rest) || /\.html$/i.test(rest)) return fallback
    return siteBase + subDir + rest
  }

  let curPoseT = 1.0              // 1.0 = 维特鲁威展臂默认态，0.0 = 自然垂臂站姿
  let poseFlight = null
  const morphBuckets = []

  let staggerTimers = []
  let staggerQueue = []
  let staggerElapsed = 0
  let deferredStreamTimer = null

  let renderer, scene, camera, controls, dracoLoader, gltfLoader
  let hemiLight, keyLight, fillLight, rimBack, shadowPlane
  const bucketEntries = []
  const bucketByMesh = new Map()
  const loadedRegions = new Set()
  const loadingRegions = new Map()

  let ySole = 0.0067
  let yCrown = 1.6980
  let bodyHeight = 1.6913
  let curShiftX = -0.16
  let curShiftY = 0.0
  let camFlight = null
  let mobileSpinVel = 0

  // 定稿材质（暖灰象牙石膏 × 提亮铁胆墨褐素描，陶土红仅用于点亮与主按钮）
  let PALETTE = null
  function makePalette() {
    return {
      dark: {
        muscleSup: new THREE.Color(0x9b9589),
        muscleDeep: new THREE.Color(0x868075),
        statueFace: new THREE.Color(0xaea89c),
        boneDefault: new THREE.Color(0xcbc4b6),
        boneRef: new THREE.Color(0xbab3a6),
        ghost: new THREE.Color(0x333539),
        headGhost: new THREE.Color(0x43464c),
        ghostRimCol: new THREE.Color(0x8e877a),
        hiGroup: new THREE.Color(0xcc6248),
        hiGroupDeep: new THREE.Color(0xa84f39),
        hiPick: new THREE.Color(0xdc6c4f),
        hiDim: new THREE.Color(0x633c32),
        cutawayInk: new THREE.Color(0xb2aa9c),
        emGroup: new THREE.Color(0x160401),
        emGroupDeep: new THREE.Color(0x0c0200),
        emPick: new THREE.Color(0x280903),
        emDim: new THREE.Color(0x050100),
        sculptMuscle: 0.88,
        sculptFace: 0.56,
        sculptBone: 0.48,
        shadowOp: 0.54,
        bgStops: ['#1b1e23', '#13161b', '#0d0f13'],
        vitMain: 'rgba(218, 211, 197, 0.31)',
        vitGuide: 'rgba(218, 211, 197, 0.16)',
        vitGhost: 'rgba(218, 211, 197, 0.095)',
        vitDot: 'rgba(218, 211, 197, 0.34)',
      },
      paper: {
        muscleSup: new THREE.Color(0xa69a89),
        muscleDeep: new THREE.Color(0x908474),
        statueFace: new THREE.Color(0xb5aa9a),
        boneDefault: new THREE.Color(0xd2cab9),
        boneRef: new THREE.Color(0xc2baa9),
        ghost: new THREE.Color(0x938a7d),
        headGhost: new THREE.Color(0x999083),
        ghostRimCol: new THREE.Color(0x706759),
        hiGroup: new THREE.Color(0xc65c42),
        hiGroupDeep: new THREE.Color(0xa24934),
        hiPick: new THREE.Color(0xd26245),
        hiDim: new THREE.Color(0x86574b),
        cutawayInk: new THREE.Color(0x6b6052),
        emGroup: new THREE.Color(0x110301),
        emGroupDeep: new THREE.Color(0x090100),
        emPick: new THREE.Color(0x220702),
        emDim: new THREE.Color(0x040100),
        sculptMuscle: 0.94,
        sculptFace: 0.60,
        sculptBone: 0.56,
        shadowOp: 0.18,
        bgStops: ['#f2ece0', '#eae3d3', '#dfd6c3'],
        vitMain: 'rgba(64, 54, 43, 0.33)',
        vitGuide: 'rgba(64, 54, 43, 0.17)',
        vitGhost: 'rgba(68, 57, 45, 0.105)',
        vitDot: 'rgba(64, 54, 43, 0.35)',
      },
    }
  }

  let EMISSIVE_NONE = null

  function pal() {
    return PALETTE[stageStyle] || PALETTE.paper
  }

  const UNSPLIT_PROBLEM_IDS = new Set(['F04', 'F10', 'R11', 'R13'])

  function shortProblemTitle(p) {
    if (UNSPLIT_PROBLEM_IDS.has(p.id)) return p.title.zh
    return p.title.zh.split(/[、，]/)[0]
  }

  function parseMuscleDisplay(m) {
    const common = m.common.zh.trim()
    const rawFormal = m.name.zh.trim()
    const parenMatches = [...rawFormal.matchAll(/（([^）]+)）/g)].map((x) => x[1])
    let coreFormal = rawFormal.replace(/（[^）]*）/g, '').trim()
    let extraNote = parenMatches.join('、')

    const parts = coreFormal.split('、')
    let compactShort = parts.length >= 2 ? (coreFormal.length > 4 ? `${parts[0]}` : coreFormal) : coreFormal
    if (m.id === '4-2') compactShort = '深层腹肌'
    if (parts.length >= 3) {
      if (!extraNote) extraNote = `包含${rawFormal}`
      coreFormal = `${parts[0]}、${parts[1]}等`
    }
    const label = common && common !== coreFormal ? `${common} · ${coreFormal}` : coreFormal
    return { label, compactShort, coreFormal, rawFormal, extraNote }
  }

  function createBucketMaterials(kind, layer, hasMorph = false) {
    const isBone = kind === 'bone' || kind === 'occiput_bone'
    const isStatueFace = kind === 'statue_face' || kind === 'statue_nape'
    const p = pal()
    const baseCol = isBone
      ? p.boneDefault.clone()
      : (isStatueFace ? p.statueFace.clone() : (layer === 'deep' ? p.muscleDeep.clone() : p.muscleSup.clone()))

    const uniforms = {
      uTint: { value: baseCol.clone() },
      uEmissive: { value: EMISSIVE_NONE.clone() },
      uRimCol: { value: p.ghostRimCol.clone() },
      uSculpt: { value: isBone ? 0.42 : (isStatueFace ? 0.50 : 0.84) },
      uGrooveMin: { value: isStatueFace ? 0.58 : 0.24 },
      uGhostRim: { value: 0.0 },
      uCutaway: { value: 0.0 },
    }

    const patchShader = (shader) => {
      Object.assign(shader.uniforms, uniforms)
      shader.fragmentShader =
        `
        uniform vec3 uTint;
        uniform vec3 uEmissive;
        uniform vec3 uRimCol;
        uniform float uSculpt;
        uniform float uGrooveMin;
        uniform float uGhostRim;
        uniform float uCutaway;
        ` + shader.fragmentShader

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <color_fragment>',
        `
        #include <color_fragment>
        diffuseColor.rgb *= uTint;
        `,
      )

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        `
        #include <emissivemap_fragment>
        vec3 vDir = normalize(vViewPosition);
        float ndv = clamp(abs(dot(normal, vDir)), 0.0, 1.0);

        float groove = mix(1.0, mix(uGrooveMin, 1.12, smoothstep(0.05, 0.90, pow(ndv, 0.70))), uSculpt);
        diffuseColor.rgb *= groove;

        totalEmissiveRadiance += uEmissive * mix(0.55, 1.12, pow(ndv, 1.1));

        float rim = pow(1.0 - ndv, 3.2);
        totalEmissiveRadiance += uRimCol * rim * (0.045 + uGhostRim * 0.20);

        if (uCutaway > 0.005) {
          float cutEdge = smoothstep(0.38, 0.90, 1.0 - ndv);
          float contourAlpha = mix(0.020, 0.42, pow(cutEdge, 1.45));
          diffuseColor.a = mix(diffuseColor.a, contourAlpha, uCutaway);
        }
        `,
      )
    }

    const keySuffix = `${hasMorph ? 'morph' : 'static'}-${isStatueFace ? 'statue' : 'body'}-b2`
    const matOpaque = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: isBone ? 0.87 : (isStatueFace ? 0.90 : 0.92),
      metalness: 0.0,
      side: isStatueFace ? THREE.DoubleSide : THREE.FrontSide,
      transparent: false,
      opacity: 1.0,
      depthWrite: true,
    })
    matOpaque.onBeforeCompile = patchShader
    matOpaque.customProgramCacheKey = () => `vitruvian-exhibit-opaque-${keySuffix}`

    const matTrans = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: isBone ? 0.88 : (isStatueFace ? 0.90 : 0.92),
      metalness: 0.0,
      side: THREE.FrontSide,
      forceSinglePass: true,
      transparent: true,
      opacity: 0.1,
      depthWrite: false,
    })
    matTrans.onBeforeCompile = patchShader
    matTrans.customProgramCacheKey = () => `vitruvian-exhibit-trans-${keySuffix}`

    return { matOpaque, matTrans, uniforms }
  }

  function buildGroundShadowTexture() {
    const c = document.createElement('canvas')
    c.width = 256
    c.height = 256
    const ctx = c.getContext('2d')
    const g = ctx.createRadialGradient(128, 128, 8, 128, 128, 116)
    g.addColorStop(0, 'rgba(0, 0, 0, 0.48)')
    g.addColorStop(0.55, 'rgba(0, 0, 0, 0.15)')
    g.addColorStop(1, 'rgba(0, 0, 0, 0)')
    ctx.fillStyle = g
    ctx.fillRect(0, 0, 256, 256)
    return new THREE.CanvasTexture(c)
  }

  // 画布透明，底色由舞台的 CSS 渐变给出：静帧和三维共用同一层底，深浅色跟页面走。
  function applyStageLightingForStyle(mode) {
    if (!scene || !PALETTE) return
    scene.background = null
    if (mode === 'paper') {
      hemiLight.color.setHex(0xfffcf5)
      hemiLight.groundColor.setHex(0x62584b)
      hemiLight.intensity = 0.88
      keyLight.color.setHex(0xfffaf1)
      keyLight.intensity = 1.66
      fillLight.color.setHex(0xd4cbbd)
      fillLight.intensity = 0.28
      rimBack.color.setHex(0xf4ead8)
      rimBack.intensity = 0.44
    } else {
      hemiLight.color.setHex(0xebe6dc)
      hemiLight.groundColor.setHex(0x181816)
      hemiLight.intensity = 0.90
      keyLight.color.setHex(0xfffaf2)
      keyLight.intensity = 1.72
      fillLight.color.setHex(0xb0aa9f)
      fillLight.intensity = 0.34
      rimBack.color.setHex(0xe2dacb)
      rimBack.intensity = 0.80
    }
    if (shadowPlane) shadowPlane.material.opacity = pal().shadowOp
    for (const b of bucketEntries) {
      b.uniforms.uRimCol.value.copy(pal().ghostRimCol)
    }
  }

  function setupThree() {
    const canvas = $('gl-canvas')
    const shell = $('stage-shell')

    if (params.get('nogl') === '1') {
      throw new Error('Simulated WebGL unavailable')
    }

    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true,
    })
    const gl = renderer.getContext()
    const dbg = gl.getExtension('WEBGL_debug_renderer_info')
    const gpuName = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : ''
    isSoftwareGl = /SwiftShader|Subzero|llvmpipe|Software|Basic Render/i.test(gpuName)

    renderer.setPixelRatio(targetPixelRatio())
    renderer.setSize(shell.clientWidth, shell.clientHeight, false)
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.toneMappingExposure = 1.02
    renderer.setClearColor(0x000000, 0)

    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault()
      // 卸载或降级时主动释放上下文也会触发这里，那时不再重复降级
      if (destroyed || isFallbackMode) return
      enterFallbackMode()
    })

    scene = new THREE.Scene()
    camera = new THREE.PerspectiveCamera(24, shell.clientWidth / shell.clientHeight, 0.04, 22)

    hemiLight = new THREE.HemisphereLight(0xdfe6f0, 0x181c24, 0.96)
    scene.add(hemiLight)

    keyLight = new THREE.DirectionalLight(0xfffaf2, 1.84)
    keyLight.position.set(-0.70, 0.86, 1.22)
    camera.add(keyLight)

    fillLight = new THREE.DirectionalLight(0x9ab0c4, 0.36)
    fillLight.position.set(0.95, -0.16, 0.76)
    camera.add(fillLight)

    rimBack = new THREE.DirectionalLight(0x78c0d8, 0.92)
    rimBack.position.set(0.82, 0.44, -1.22)
    camera.add(rimBack)

    scene.add(camera)

    shadowPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(0.76, 0.50),
      new THREE.MeshBasicMaterial({
        map: buildGroundShadowTexture(),
        transparent: true,
        depthWrite: false,
        opacity: 0.58,
      }),
    )
    shadowPlane.rotation.x = -Math.PI / 2
    shadowPlane.position.set(0, ySole - 0.002, 0.01)
    scene.add(shadowPlane)

    applyStageLightingForStyle(stageStyle)

    controls = new OrbitControls(camera, canvas)
    controls.enableDamping = true
    controls.dampingFactor = 0.11
    controls.rotateSpeed = 0.78
    controls.zoomSpeed = 0.85
    controls.enablePan = false
    controls.minPolarAngle = THREE.MathUtils.degToRad(30)
    controls.maxPolarAngle = THREE.MathUtils.degToRad(142)

    const syncControlMode = () => {
      if (!controls || isFallbackMode || isDataErrorMode) return
      controls.enabled = window.innerWidth > 820
      // OrbitControls 会在画布上写死 touch-action:none；手机上让竖向滑动照常滚页面，横拖才转人体
      canvas.style.touchAction = window.innerWidth > 820 ? 'none' : 'pan-y'
    }
    syncControlMode()

    const interruptFlight = () => {
      camFlight = null
      mobileSpinVel = 0
    }

    let downState = null
    canvas.addEventListener('pointerdown', (e) => {
      interruptFlight()
      downState = {
        id: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        moved: false,
        horizLocked: null,
      }
    })

    canvas.addEventListener('pointermove', (e) => {
      if (downState && e.pointerId === downState.id) {
        const dxTotal = e.clientX - downState.startX
        const dyTotal = e.clientY - downState.startY
        if (Math.hypot(dxTotal, dyTotal) > 6) {
          downState.moved = true
        }
        if (window.innerWidth <= 820) {
          if (downState.horizLocked === null && (Math.abs(dxTotal) > 5 || Math.abs(dyTotal) > 5)) {
            downState.horizLocked = Math.abs(dxTotal) >= Math.abs(dyTotal)
          }
          if (downState.horizLocked) {
            const stepDx = e.clientX - downState.lastX
            downState.lastX = e.clientX
            rotateAzimuthBy(-stepDx * 0.0085)
            mobileSpinVel = -stepDx * 0.0085
            markUserMovedView()
            requestFrame()
          }
        } else if (downState.moved) {
          markUserMovedView()
        }
        return
      }
      if (window.innerWidth > 820 && !downState) {
        handleCanvasHover(e.clientX, e.clientY)
      }
    })

    canvas.addEventListener('pointerleave', () => setHoveredCard(null))

    canvas.addEventListener('pointerup', (e) => {
      const d = downState
      downState = null
      if (!d || d.id !== e.pointerId) return
      if (d.moved) {
        markUserMovedView()
        scheduleIdleRegionCheck()
        return
      }
      handleCanvasTap(e.clientX, e.clientY)
    })

    canvas.addEventListener('pointercancel', () => {
      downState = null
    })

    canvas.addEventListener('wheel', () => {
      interruptFlight()
      markUserMovedView()
      scheduleIdleRegionCheck()
      requestFrame()
    }, { passive: true })

    // 画布键盘旋转与缩放无障碍支持
    canvas.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        interruptFlight()
        rotateAzimuthBy(THREE.MathUtils.degToRad(12))
        markUserMovedView()
        requestFrame()
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        interruptFlight()
        rotateAzimuthBy(THREE.MathUtils.degToRad(-12))
        markUserMovedView()
        requestFrame()
      } else if (e.key === '+' || e.key === '=' || e.key === '-') {
        e.preventDefault()
        interruptFlight()
        const factor = e.key === '-' ? 1.12 : 0.89
        const off = camera.position.clone().sub(controls.target)
        const nextLen = THREE.MathUtils.clamp(off.length() * factor, controls.minDistance, controls.maxDistance)
        off.setLength(nextLen)
        camera.position.copy(controls.target).add(off)
        markUserMovedView()
        requestFrame()
      } else if (e.key === '0' || e.key === 'Home') {
        e.preventDefault()
        resetToFullBody(false)
      }
    })

    controls.addEventListener('change', () => {
      requestFrame()
    })

    if (threeResizeHandler) {
      unlisten(window, 'resize', threeResizeHandler)
    }
    threeResizeHandler = () => {
      if (!controls || !renderer || !camera || isFallbackMode || isDataErrorMode) return
      syncControlMode()
      onResize()
    }
    listen(window, 'resize', threeResizeHandler)
    // 舞台高度会随页面布局变（手机选中困扰后舞台撑满一屏），不只跟着窗口
    if (stageResizeObserver) stageResizeObserver.disconnect()
    if (window.ResizeObserver) {
      let lastW = shell.clientWidth
      let lastH = shell.clientHeight
      stageResizeObserver = new ResizeObserver(() => {
        if (shell.clientWidth === lastW && shell.clientHeight === lastH) return
        lastW = shell.clientWidth
        lastH = shell.clientHeight
        threeResizeHandler?.()
      })
      stageResizeObserver.observe(shell)
    }

    if (stageIntersectionObserver) {
      stageIntersectionObserver.disconnect()
    }
    stageIntersectionObserver = new IntersectionObserver((entries) => {
      inViewport = entries[0]?.isIntersecting ?? true
      handleStageVisibilityChange()
    }, { threshold: 0.05 })
    stageIntersectionObserver.observe(shell)
  }

  function handleStageVisibilityChange() {
    if (isStageActiveAndVisible()) {
      if (!prewarmDone && prewarmContinuation && !prewarmTimerId && !prewarmIdleId) {
        prewarmContinuation()
      }
      if (modelReady) requestFrame()
    } else {
      cancelPendingFrame()
      if (prewarmTimerId) {
        clearTimeout(prewarmTimerId)
        prewarmTimerId = null
      }
      if (prewarmIdleId && window.cancelIdleCallback) {
        window.cancelIdleCallback(prewarmIdleId)
        prewarmIdleId = null
      }
    }
  }

  function scheduleIdleTransparentPrewarm() {
    if (isSoftwareGl || prewarmDone || IS_STILL || isFallbackMode) return
    let idx = 0
    const scheduleNext = (fn) => {
      if (prewarmDone || isFallbackMode || isDataErrorMode) return
      if (!isStageActiveAndVisible()) return
      if (prewarmTimerId || prewarmIdleId) return
      if (window.requestIdleCallback) {
        prewarmIdleId = window.requestIdleCallback(() => {
          prewarmIdleId = null
          fn()
        }, { timeout: 80 })
      } else {
        prewarmTimerId = setTimeout(() => {
          prewarmTimerId = null
          fn()
        }, 16)
      }
    }

    const runSlice = () => {
      if (!renderer || !scene || !camera || prewarmDone || isFallbackMode) return
      if (!isStageActiveAndVisible()) return
      if (camFlight || poseFlight) {
        if (!prewarmTimerId) {
          prewarmTimerId = setTimeout(() => {
            prewarmTimerId = null
            runSlice()
          }, 80)
        }
        return
      }
      const step = idx === 0 ? 1 : 6
      const end = Math.min(bucketEntries.length, idx + step)
      const swapped = []
      for (let i = idx; i < end; i++) {
        const b = bucketEntries[i]
        if (b.mesh.material !== b.matTrans) {
          swapped.push({ b, prevMat: b.mesh.material, prevVis: b.mesh.visible, prevCull: b.mesh.frustumCulled })
          b.mesh.material = b.matTrans
          b.mesh.frustumCulled = false
          b.mesh.visible = true
        }
      }
      if (swapped.length > 0) {
        renderer.setScissorTest(true)
        renderer.setScissor(0, 0, 1, 1)
        renderer.render(scene, camera)
        for (const item of swapped) {
          item.b.mesh.material = item.prevMat
          item.b.mesh.frustumCulled = item.prevCull
          item.b.mesh.visible = item.prevVis
        }
        renderer.render(scene, camera)
        renderer.setScissorTest(false)
      }
      idx = end
      if (idx < bucketEntries.length) {
        scheduleNext(runSlice)
      } else {
        prewarmDone = true
        prewarmContinuation = null
      }
    }

    prewarmContinuation = () => {
      if (prewarmDone || isFallbackMode || isDataErrorMode) return
      if (prewarmTimerId || prewarmIdleId) return
      scheduleNext(runSlice)
    }

    if (isStageActiveAndVisible()) {
      prewarmTimerId = setTimeout(() => {
        prewarmTimerId = null
        scheduleNext(runSlice)
      }, 80)
    }
  }

  function applyCameraViewOffset(shiftXRatio, shiftYRatio) {
    if (!camera) return
    curShiftX = shiftXRatio
    curShiftY = shiftYRatio
    const shell = $('stage-shell')
    const w = Math.max(1, shell.clientWidth)
    const h = Math.max(1, shell.clientHeight)
    camera.aspect = w / h
    if (Math.abs(shiftXRatio) < 1e-5 && Math.abs(shiftYRatio) < 1e-5) {
      camera.clearViewOffset()
    } else {
      camera.setViewOffset(w, h, shiftXRatio * w, shiftYRatio * h, w, h)
    }
    camera.updateProjectionMatrix()
  }

  function rotateAzimuthBy(deltaRad) {
    if (!camera || !controls) return
    const offset = camera.position.clone().sub(controls.target)
    const cos = Math.cos(deltaRad)
    const sin = Math.sin(deltaRad)
    const nx = offset.x * cos + offset.z * sin
    const nz = -offset.x * sin + offset.z * cos
    offset.x = nx
    offset.z = nz
    camera.position.copy(controls.target).add(offset)
    camera.lookAt(controls.target)
  }

  function currentAzimuthDeg() {
    if (!camera || !controls) return 0
    const off = camera.position.clone().sub(controls.target)
    return THREE.MathUtils.radToDeg(Math.atan2(off.x, off.z))
  }

  function applyPoseMorph(t) {
    curPoseT = THREE.MathUtils.clamp(t, 0, 1)
    const wMid = 4 * curPoseT * (1 - curPoseT)
    const wVit = curPoseT * (2 * curPoseT - 1)
    for (const b of morphBuckets) {
      const inf = b.mesh.morphTargetInfluences
      if (inf && inf.length >= 2) {
        inf[0] = wMid
        inf[1] = wVit
      }
    }
  }

  function restoreLod0ForMorphIfNeeded() {
    for (const b of morphBuckets) {
      if (b.hiGeoActive && b.lod0Geo) {
        const hiGeo = b.mesh.geometry
        b.mesh.geometry = b.lod0Geo
        b.mesh.updateMorphTargets()
        b.hiGeoActive = false
        loadedRegions.delete(b.region)
        if (hiGeo !== b.lod0Geo) hiGeo.dispose()
      }
    }
  }

  function startPoseTransition(targetT, instant = false) {
    if (targetT > 0.001) {
      restoreLod0ForMorphIfNeeded()
    }
    if (instant || reducedMotion || IS_STILL || Math.abs(targetT - curPoseT) < 1e-4) {
      poseFlight = null
      applyPoseMorph(targetT)
      requestFrame()
      return
    }
    // 从当帧实时 curPoseT 无缝接上，零动画锁
    poseFlight = {
      t: 0,
      dur: 0.50,
      createdAt: performance.now(),
      firstTick: true,
      fromT: curPoseT,
      toT: targetT,
    }
    requestFrame()
  }

  function markUserMovedView() {
    if (!userMovedView) {
      userMovedView = true
      syncStageChromeAndUrl({ replaceUrl: false })
      startPoseTransition(0.0, false)
    }
  }

  function syncStageChromeAndUrl({ replaceUrl = true } = {}) {
    const has3dStage = Boolean(modelReady && !isFallbackMode && !isDataErrorMode)
    const inDetail = Boolean(activeProblemId || pickedCardId)

    const showHudBottom = has3dStage && !inDetail
    const hudBottom = $('hud-bottom')
    if (hudBottom) {
      hudBottom.dataset.hidden = String(!showHudBottom)
      setInertState(hudBottom, !showHudBottom)
    }

    const showResetPill = showHudBottom && (userMovedView || activeRegionFocusId !== null || activeLayer !== 'superficial')
    const resetBtn = $('reset-view-btn')
    if (resetBtn) {
      resetBtn.dataset.show = String(showResetPill)
      resetBtn.tabIndex = showResetPill ? 0 : -1
      setInertState(resetBtn, !showResetPill)
    }

    const isDefaultView = !inDetail && !userMovedView && activeRegionFocusId === null
    const showVit = isDefaultView && (has3dStage ? (hasVitruvianMorph && !camFlight) : !isDataErrorMode)
    const vitLayer = $('vitruvian-layer')
    if (vitLayer) {
      vitLayer.dataset.show = String(showVit)
    }
    syncStills()

    if (replaceUrl && urlStateReady) {
      syncUrlState()
    }
  }

  function updateResetViewVisibility() {
    syncStageChromeAndUrl({ replaceUrl: false })
  }

  function updateVitruvianVisibility() {
    syncStageChromeAndUrl({ replaceUrl: false })
  }

  function projectCoronalPoint(xWorld, yWorld) {
    const shell = $('stage-shell')
    const v = new THREE.Vector3(xWorld, yWorld, 0).project(camera)
    return {
      x: (v.x * 0.5 + 0.5) * shell.clientWidth,
      y: (-v.y * 0.5 + 0.5) * shell.clientHeight,
    }
  }

  function onResize() {
    lastCalloutKey = ''
    cachedCalloutW = 0
    cachedCalloutH = 0
    if (!renderer || !camera) return
    const shell = $('stage-shell')
    const w = shell.clientWidth
    const h = shell.clientHeight
    renderer.setPixelRatio(targetPixelRatio())
    renderer.setSize(w, h, false)
    applyCameraViewOffset(curShiftX, curShiftY)
    if (!userMovedView && !camFlight && modelReady) {
      if (pickedCardId) focusPickedCardCamera(pickedCardId, true)
      else if (activeProblemId) focusProblemCamera(problemMap[activeProblemId], true)
      else if (activeRegionFocusId) flyToRegion(activeRegionFocusId, true)
      else frameVitruvianDefault(true)
    }
    requestFrame()
  }

  // ---------- 光学移轴精确透视占比求解器 ----------
  let probeCam = null

  function getStageLayoutRects() {
    const shell = $('stage-shell')
    const sRect = shell.getBoundingClientRect()
    const w = Math.max(320, shell.clientWidth)
    const h = Math.max(480, shell.clientHeight)
    const isMobile = window.innerWidth <= 820

    if (!isMobile) {
      const hudEl = $('hud-left')
      const hRect = hudEl.getBoundingClientRect()
      const panelLeft = Math.max(16, hRect.left - sRect.left)
      const panelRight = Math.max(280, Math.min(w * 0.45, hRect.right - sRect.left))
      const credEl = root.querySelector('.stage-credit')
      const cRect = credEl ? credEl.getBoundingClientRect() : null
      const creditTop = (cRect && cRect.height > 0) ? Math.min(h - 24, cRect.top - sRect.top) : (h - 28)
      return {
        w,
        h,
        isMobile: false,
        panelLeft,
        panelRight,
        creditTop,
        openLeft: panelRight,
        openRight: w,
        openW: Math.max(240, w - panelRight),
        usableLeft: panelRight,
        usableRight: w,
        usableTop: 0,
        usableBottom: creditTop,
        usableW: Math.max(240, w - panelRight),
        usableH: Math.max(320, creditTop),
      }
    }

    const htmlEl = root
    const hasOpenCard = Boolean(activeProblemId || pickedCardId)
    const snapLayout = hasOpenCard && !IS_STILL && !reducedMotion
    if (snapLayout) htmlEl.classList.add('is-measuring-layout')

    const sRectNow = shell.getBoundingClientRect()
    const heroEl = root.querySelector('.hero-copy')
    const heroRect = heroEl ? heroEl.getBoundingClientRect() : null
    const heroBottom = (!hasOpenCard && heroRect && heroRect.height > 4)
      ? Math.max(60, heroRect.bottom - sRectNow.top)
      : 14

    const pbEl = $('problem-bar')
    const pbRect = pbEl ? pbEl.getBoundingClientRect() : null
    const topBarBottom = (hasOpenCard && pbRect && pbRect.height > 4)
      ? Math.max(14, Math.min(h * 0.44, pbRect.bottom - sRectNow.top))
      : 14

    const hudBotEl = $('hud-bottom')
    const hbRect = hudBotEl ? hudBotEl.getBoundingClientRect() : null
    const hudBottomTop = (!hasOpenCard && hbRect && hbRect.height > 4)
      ? Math.min(h - 80, hbRect.top - sRectNow.top)
      : (h - 140)

    const aiEl = $('active-inner')
    const aiRect = aiEl ? aiEl.getBoundingClientRect() : null
    const sheetTop = (hasOpenCard && aiRect && aiRect.height > 10)
      ? Math.max(h * 0.34, Math.min(h - 76, aiRect.top - sRectNow.top))
      : hudBottomTop

    if (snapLayout) htmlEl.classList.remove('is-measuring-layout')

    const uTop = hasOpenCard ? (topBarBottom + 10) : 14
    const uBot = Math.max(uTop + 140, sheetTop - 12)

    return {
      w,
      h,
      isMobile: true,
      heroBottom,
      topBarBottom,
      hudBottomTop,
      sheetTop,
      usableLeft: 12,
      usableRight: w - 12,
      usableTop: uTop,
      usableBottom: uBot,
      usableW: Math.max(200, w - 24),
      usableH: Math.max(140, uBot - uTop),
    }
  }

  function currentSpherical() {
    const off = camera.position.clone().sub(controls.target)
    const dist = Math.max(0.2, off.length())
    const el = Math.asin(THREE.MathUtils.clamp(off.y / dist, -0.95, 0.95))
    const az = Math.atan2(off.x, off.z)
    return { az, el, dist, target: controls.target.clone(), shiftX: curShiftX, shiftY: curShiftY }
  }

  // 默认态构图：圆的外接正方形 #vit-frame 由 CSS 摆好（静帧和线稿都画在里面），三维照着它的位置和大小取景，
  // 所以三维第一帧和静帧重合。圆心在肚脐，圆的下缘就是足底。
  // 相机离人固定这么远（米）。各种窗口只改视角宽窄来让圆对上构图框，透视本身不变，
  // 离线导出的静帧和各种窗口里三维开头那帧，透视相同。
  const DEFAULT_CAM_DIST = 6.4

  function frameMetrics() {
    const shell = $('stage-shell')
    const sRect = shell.getBoundingClientRect()
    const fRect = $('vit-frame').getBoundingClientRect()
    const navelR = vitMeta?.navelRatio || 0.605
    return {
      sRect,
      fRect,
      w: Math.max(1, shell.clientWidth),
      h: Math.max(1, shell.clientHeight),
      navelR,
      circleDiamWorld: 2 * navelR * bodyHeight,
    }
  }

  // 默认全身态的视角跟着舞台高与构图框边长的比例走：半视角正切 = 画布半高对应的米数 ÷ 相机距离。
  // 点亮和单看沿用 B 段验收过的 24°，飞行时视角跟距离一起过渡，不跳。
  const LIT_FOV = 24
  function stageFov() {
    const m = frameMetrics()
    const metersPerPx = m.circleDiamWorld / Math.max(1, m.fRect.width)
    const halfH = (m.h * 0.5) * metersPerPx
    const fov = THREE.MathUtils.radToDeg(2 * Math.atan(halfH / DEFAULT_CAM_DIST))
    return Number.isFinite(fov) ? THREE.MathUtils.clamp(fov, 6, 70) : LIT_FOV
  }

  function computeVitruvianDefaultPose() {
    const m = frameMetrics()
    const cx = m.fRect.left - m.sRect.left + m.fRect.width * 0.5
    const cy = m.fRect.top - m.sRect.top + m.fRect.height * 0.5
    return {
      az: 0,
      el: 0,
      dist: DEFAULT_CAM_DIST,
      fov: stageFov(),
      target: new THREE.Vector3(0, ySole + m.navelR * bodyHeight, 0),
      shiftX: 0.5 - (cx / m.w),
      shiftY: 0.5 - (cy / m.h),
    }
  }

  function projectPointsBounds(pts, az, el, dist, target, shiftX, shiftY, w, h) {
    probeCam.fov = LIT_FOV
    probeCam.aspect = w / h
    if (Math.abs(shiftX) < 1e-5 && Math.abs(shiftY) < 1e-5) probeCam.clearViewOffset()
    else probeCam.setViewOffset(w, h, shiftX * w, shiftY * h, w, h)
    probeCam.updateProjectionMatrix()

    const dir = new THREE.Vector3(
      Math.sin(az) * Math.cos(el),
      Math.sin(el),
      Math.cos(az) * Math.cos(el),
    )
    probeCam.position.copy(target).addScaledVector(dir, dist)
    probeCam.lookAt(target)
    probeCam.updateMatrixWorld(true)

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
    const tmp = new THREE.Vector3()
    for (let i = 0; i < pts.length; i++) {
      tmp.copy(pts[i]).project(probeCam)
      const px = (tmp.x * 0.5 + 0.5) * w
      const py = (-tmp.y * 0.5 + 0.5) * h
      if (px < minX) minX = px
      if (px > maxX) maxX = px
      if (py < minY) minY = py
      if (py > maxY) maxY = py
    }
    return { minX, maxX, minY, maxY, spanX: maxX - minX, spanY: maxY - minY, midX: (minX + maxX) * 0.5, midY: (minY + maxY) * 0.5 }
  }

  function solveFramingForPoints(pts, azDeg, elDeg, opts) {
    const L = getStageLayoutRects()
    const vFov = THREE.MathUtils.degToRad(LIT_FOV)
    const az = THREE.MathUtils.degToRad(azDeg)
    const el = THREE.MathUtils.degToRad(elDeg)

    const box3 = new THREE.Box3()
    for (let i = 0; i < pts.length; i++) box3.expandByPoint(pts[i])
    const target = box3.isEmpty() ? new THREE.Vector3(0, 1.0, 0) : box3.getCenter(new THREE.Vector3())
    const size3 = box3.isEmpty() ? new THREE.Vector3(0.4, 0.5, 0.3) : box3.getSize(new THREE.Vector3())

    let dist = Math.max(0.50, Math.max(size3.x, size3.y, size3.z) / (2 * Math.tan(vFov * 0.5) * 0.58))
    let shiftX = 0
    let shiftY = 0
    let centerY = opts.centerY
    let hideHeadForCleanCrop = false

    const crownPt = [new THREE.Vector3(0, yCrown, 0)]
    const jawPt = [new THREE.Vector3(0, ySole + 0.878 * bodyHeight, 0)]
    const solePt = [new THREE.Vector3(0, ySole, 0)]

    for (let iter = 0; iter < 5; iter++) {
      const b = projectPointsBounds(pts, az, el, dist, target, shiftX, shiftY, L.w, L.h)
      let wantSpan = 1
      let curSpan = 1

      if (opts.mode === 'single') {
        const shortSide = Math.min(opts.usableW, opts.usableH)
        curSpan = Math.max(1, Math.max(b.spanX, b.spanY))
        wantSpan = shortSide * opts.shortSideRatio
      } else {
        curSpan = Math.max(1, b.spanY)
        const isSlenderChain = !L.isMobile && !opts.touchesHead && size3.y > 0.64 && (b.spanX / Math.max(1, b.spanY)) < 0.46
        const targetHRatio = isSlenderChain ? 0.885 : opts.heightRatio
        wantSpan = opts.usableH * targetHRatio
        const projectedWidthAtWant = b.spanX * (wantSpan / curSpan)
        const maxW = opts.usableW * (L.isMobile ? 0.86 : 0.88)
        if (projectedWidthAtWant > maxW) {
          wantSpan *= maxW / projectedWidthAtWant
        }

        const scaleFactor = wantSpan / curSpan
        const cb = projectPointsBounds(crownPt, az, el, dist, target, shiftX, shiftY, L.w, L.h)
        const jb = projectPointsBounds(jawPt, az, el, dist, target, shiftX, shiftY, L.w, L.h)
        const sb = projectPointsBounds(solePt, az, el, dist, target, shiftX, shiftY, L.w, L.h)
        const crownOffsetAboveMid = (b.midY - cb.minY) * scaleFactor
        const jawOffsetAboveMid = (b.midY - jb.maxY) * scaleFactor
        const soleOffsetBelowMid = (sb.maxY - b.midY) * scaleFactor

        centerY = opts.centerY
        hideHeadForCleanCrop = false

        if (opts.touchesHead) {
          // 头颈相关困扰：保留石膏像面壳与颅顶，将 centerY 适度下移以完整露出石膏头像与颈部结构
          const minCenterForCrown = opts.topEdge + 18 + crownOffsetAboveMid
          const maxCenterForBottom = opts.bottomEdge - 22 - wantSpan * 0.5
          if (centerY < minCenterForCrown) {
            centerY = Math.min(maxCenterForBottom, minCenterForCrown)
          }
          const maxCrownOff = centerY - (opts.topEdge + 14)
          if (crownOffsetAboveMid > maxCrownOff && crownOffsetAboveMid > 1) {
            const minAllowedSpan = opts.usableH * (L.isMobile ? 0.56 : 0.685)
            wantSpan = Math.max(Math.min(wantSpan, minAllowedSpan), wantSpan * (maxCrownOff / crownOffsetAboveMid))
          }
        } else {
          // 非头颈困扰：长链推近时允许与困扰无关的头或小腿以下自然出画，若上缘切过头部则隐去半透明头面壳杜绝半截头脏裁切
          const estCrownY = centerY - crownOffsetAboveMid
          const estJawY = centerY - jawOffsetAboveMid
          if (estCrownY < Math.max(18, opts.topEdge + 16) && estJawY > 0) {
            const neededCenter = opts.topEdge + 20 + crownOffsetAboveMid
            const maxCenterForBottom = opts.bottomEdge - 28 - wantSpan * 0.5
            if (!isSlenderChain && neededCenter <= maxCenterForBottom) {
              centerY = neededCenter
            } else {
              hideHeadForCleanCrop = true
            }
          }
        }

        // 若本困扰包含足底或踝部（minY < 0.08m），微调上移 centerY 留出脚底净空，与困扰无关的上半身自然从上缘出画
        if (box3.min.y < 0.09) {
          const maxCenterForSole = (opts.bottomEdge - 18) - soleOffsetBelowMid
          const minCenterForTop = isSlenderChain
            ? (opts.topEdge + 12 + wantSpan * 0.44)
            : (opts.topEdge + 20 + wantSpan * 0.5)
          if (centerY > maxCenterForSole) {
            centerY = Math.max(minCenterForTop, maxCenterForSole)
          }
          const reCrownY = centerY - crownOffsetAboveMid
          const reJawY = centerY - jawOffsetAboveMid
          if (reCrownY < Math.max(18, opts.topEdge + 16) && reJawY > 0) {
            hideHeadForCleanCrop = true
          }
        }
      }

      dist = Math.max(0.40, dist * (curSpan / Math.max(1, wantSpan)))
      const bScaled = projectPointsBounds(pts, az, el, dist, target, shiftX, shiftY, L.w, L.h)
      shiftX -= (opts.centerX - bScaled.midX) / L.w
      shiftY -= (centerY - bScaled.midY) / L.h
    }

    return { az, el, dist, target, shiftX, shiftY, hideHeadForCleanCrop }
  }

  function applySphericalPose(az, el, dist, target, shiftX, shiftY, fov = LIT_FOV) {
    camera.fov = fov
    applyCameraViewOffset(shiftX, shiftY)
    const dir = new THREE.Vector3(
      Math.sin(az) * Math.cos(el),
      Math.sin(el),
      Math.cos(az) * Math.cos(el),
    )
    controls.target.copy(target)
    camera.position.copy(target).addScaledVector(dir, dist)
    camera.lookAt(target)
  }

  function flyToPose(pose, instant = false) {
    if (!camera || !controls) return
    controls.minDistance = Math.max(0.30, pose.dist * 0.28)
    controls.maxDistance = Math.max(5.5, pose.dist * 2.2)

    if (instant || reducedMotion || IS_STILL) {
      camFlight = null
      applySphericalPose(pose.az, pose.el, pose.dist, pose.target, pose.shiftX, pose.shiftY, pose.fov ?? LIT_FOV)
      controls.update()
      syncStageChromeAndUrl({ replaceUrl: false })
      requestFrame()
      return
    }

    const cur = currentSpherical()
    const wasInFlight = Boolean(camFlight)
    const dAz = Math.atan2(Math.sin(pose.az - cur.az), Math.cos(pose.az - cur.az))
    camFlight = {
      t: 0,
      dur: 0.50,
      createdAt: performance.now(),
      firstTick: true,
      easeFn: wasInFlight ? easeStandard : easeOut,
      fromAz: cur.az,
      toAz: cur.az + dAz,
      fromEl: cur.el,
      toEl: pose.el,
      fromDist: cur.dist,
      toDist: pose.dist,
      fromFov: camera.fov,
      toFov: pose.fov ?? LIT_FOV,
      fromTgt: cur.target,
      toTgt: pose.target.clone(),
      fromShiftX: cur.shiftX,
      toShiftX: pose.shiftX,
      fromShiftY: cur.shiftY,
      toShiftY: pose.shiftY,
    }
    requestFrame()
  }

  function frameVitruvianDefault(instant = false) {
    if (!modelReady) return
    headClippedByCrop = false
    const pose = computeVitruvianDefaultPose()
    flyToPose(pose, instant)
  }

  function collectProblemFramingPoints(prob) {
    const cardSet = new Set(prob.muscles)
    const touchesHead = prob.muscles.some((c) => c.startsWith('1-'))
    const hasLowerChain = prob.muscles.some((c) => /^[567]-/.test(c))
    const hasHipOrTrunk = prob.muscles.some((c) => /^[456]-/.test(c))
    const hasFootIntrinsic = prob.muscles.includes('7-5') || prob.muscles.includes('7-2') || prob.muscles.includes('7-3') || prob.muscles.includes('7-4')
    const pts = []
    for (const b of bucketEntries) {
      if (!cardSet.has(b.card) || !b.samplePts?.length) continue
      for (const p of b.samplePts) {
        // 长链含竖脊肌/多裂肌与下肢同亮（如骨盆前倾 P08、弯腰摸不到脚尖 F06）：取腰胸主肌腹（y <= 1.22m）聚焦取景，不让细长颈段肌腱拉远镜头
        if (!touchesHead && hasLowerChain && (b.card === '4-4' || b.card === '4-5') && p.y > 1.22) continue
        // 后链跨躯干与小腿肚（如 F06 弯腰摸不到脚尖）且不含踝足内在肌时，裁去跟腱最下端细尖，让腰臀大腿小腿主肌腹更饱满
        if (!touchesHead && hasHipOrTrunk && !hasFootIntrinsic && prob.muscles.includes('4-4') && b.card === '7-1' && p.y < 0.22) continue
        pts.push(p)
      }
    }
    return pts
  }

  // 问题点亮取景：局部困扰占右侧可用区高度 71.5%，细长全身链条进一步推近至 88.5%（与困扰无关的头和小腿以下自然出画）
  function focusProblemCamera(prob, instant = false) {
    if (!modelReady || !prob) return
    const touchesHead = prob.muscles.some((c) => c.startsWith('1-'))
    const pts = collectProblemFramingPoints(prob)
    if (!pts.length) return

    const L = getStageLayoutRects()
    const az = prob.cam?.az ?? -48
    const el = prob.cam?.el ?? 3

    const pose = solveFramingForPoints(pts, az, el, {
      mode: 'problem',
      touchesHead,
      usableW: L.usableW,
      usableH: L.usableH,
      topEdge: L.usableTop,
      bottomEdge: L.usableBottom,
      centerX: L.isMobile ? (L.w * 0.5) : (L.usableLeft + L.usableW * 0.5),
      centerY: L.usableTop + L.usableH * 0.50,
      heightRatio: L.isMobile ? 0.650 : 0.665,
    })
    const prevClipped = headClippedByCrop
    headClippedByCrop = Boolean(pose.hideHeadForCleanCrop)
    if (prevClipped !== headClippedByCrop) {
      updateBucketTargets(instant)
    }
    flyToPose(pose, instant)
  }

  function focusPickedCardCamera(cid, instant = false) {
    if (!modelReady || !cid) return
    const anc = cardAnchors[cid]
    const touchesHead = cid.startsWith('1-')
    const pts = []
    for (const b of bucketEntries) {
      if (b.card === cid && b.samplePts?.length) {
        for (const p of b.samplePts) pts.push(p)
      }
    }
    if (!pts.length) return

    let az = anc?.az ?? -26
    if (cid === '1-1') az = -44
    else if (activeProblemId && cid === '5-1') az = -26
    const el = cid === '4-7' ? 12 : (cid === '1-1' ? -3.5 : 2.5)
    const L = getStageLayoutRects()

    const pose = solveFramingForPoints(pts, az, el, {
      mode: 'single',
      touchesHead,
      usableW: L.usableW,
      usableH: L.usableH,
      topEdge: L.usableTop,
      bottomEdge: L.usableBottom,
      centerX: L.isMobile ? (L.w * 0.44) : (L.usableLeft + L.usableW * 0.49),
      centerY: L.isMobile ? (L.usableTop + L.usableH * 0.52) : (L.usableTop + L.usableH * 0.50),
      shortSideRatio: L.isMobile ? (sheetMode === 'peek' ? 0.56 : 0.46) : 0.55,
    })

    // 检查单看上躯干近景时是否需要隐去半截雕塑头壳
    const crownPt = [new THREE.Vector3(0, yCrown, 0)]
    const jawPt = [new THREE.Vector3(0, ySole + 0.878 * bodyHeight, 0)]
    const cb = projectPointsBounds(crownPt, pose.az, pose.el, pose.dist, pose.target, pose.shiftX, pose.shiftY, L.w, L.h)
    const jb = projectPointsBounds(jawPt, pose.az, pose.el, pose.dist, pose.target, pose.shiftX, pose.shiftY, L.w, L.h)
    const prevClipped = headClippedByCrop
    headClippedByCrop = !touchesHead && (cb.minY < Math.max(16, L.usableTop + 14) && jb.maxY > 0)
    if (prevClipped !== headClippedByCrop) {
      updateBucketTargets(instant)
    }
    flyToPose(pose, instant)
  }

  // 7 区飞入取景（点分区镜头平滑推近，此时按需流式加载该分区精细网格，省流量模式除外）
  function flyToRegion(regionId, instant = false) {
    const reg = regionMap[regionId]
    if (!reg) return
    activeRegionFocusId = regionId
    userMovedView = false
    syncStageChromeAndUrl()
    announceSr(modelReady ? `已推近至${reg.zh}分区` : `已列出${reg.zh}分区的肌群`)

    if (!modelReady) return
    startPoseTransition(0.0, instant)
    const pts = []
    for (const b of bucketEntries) {
      if (b.region === regionId && b.card && b.samplePts?.length) {
        for (const p of b.samplePts) pts.push(p)
      }
    }
    if (!pts.length) return
    const L = getStageLayoutRects()
    const pose = solveFramingForPoints(pts, reg.cam?.az ?? -34, reg.cam?.el ?? 3, {
      mode: 'problem',
      touchesHead: regionId === 1,
      usableW: L.usableW,
      usableH: L.usableH,
      topEdge: L.usableTop,
      bottomEdge: L.usableBottom,
      centerX: L.isMobile ? (L.w * 0.5) : (L.usableLeft + L.usableW * 0.5),
      centerY: L.usableTop + L.usableH * 0.50,
      heightRatio: L.isMobile ? 0.62 : 0.68,
    })
    headClippedByCrop = Boolean(pose.hideHeadForCleanCrop)
    updateBucketTargets(instant)
    flyToPose(pose, instant)
    scheduleIdleRegionCheck(regionId)
  }

  async function streamRegionDetail(regionId) {
    if (!regionId || !modelReady || isFallbackMode || isSoftwareGl || window.innerWidth <= 820) return
    if (isDataSaverEnabled()) return // 省流量模式不自动拉高精度分包
    if (curPoseT > 0.02 || poseFlight) return
    if (loadedRegions.has(regionId)) return
    if (loadingRegions.has(regionId)) return loadingRegions.get(regionId)

    const url = asset(pack.regionModelPattern.replace('{id}', String(regionId)))
    const job = (async () => {
      try {
        const arrayBuf = await fetchBufferWithTimeout(url, REQ_TIMEOUT_REGION_MS)
        if (!modelReady || isFallbackMode || curPoseT > 0.02 || poseFlight) return
        const gltf = await gltfLoader.parseAsync(arrayBuf, asset('model/'))
        if (!modelReady || isFallbackMode || curPoseT > 0.02 || poseFlight) return
        const byName = new Map()
        gltf.scene.traverse((o) => {
          if (o.isMesh) byName.set(o.userData?.name || o.name, o)
        })
        for (const b of bucketEntries) {
          if (b.region !== regionId) continue
          const hi = byName.get(b.name)
          if (hi && hi.geometry) {
            const prevGeo = b.mesh.geometry
            b.mesh.geometry = hi.geometry
            b.hiGeoActive = true
            if (prevGeo !== b.lod0Geo) prevGeo.dispose()
          }
        }
        delete regionLoadErrors[regionId]
        loadedRegions.add(regionId)
        requestFrame()
      } catch (err) {
        // 分包失败或超时时保留低模 lod0Geo，并记录错误原因供诊断
        regionLoadErrors[regionId] = String(err?.message || err || 'region_load_failed')
      } finally {
        loadingRegions.delete(regionId)
      }
    })()

    loadingRegions.set(regionId, job)
    return job
  }

  function scheduleIdleRegionCheck(preferredRegion = null) {
    if (isSoftwareGl || window.innerWidth <= 820 || IS_STILL || isDataSaverEnabled()) return
    if (deferredStreamTimer) clearTimeout(deferredStreamTimer)
    deferredStreamTimer = setTimeout(() => {
      deferredStreamTimer = null
      if (preferredRegion) {
        streamRegionDetail(preferredRegion)
        return
      }
      if (!modelReady || !camera || !controls) return
      const dist = camera.position.distanceTo(controls.target)
      if (dist > 1.75) return
      const y = controls.target.y
      let regId = 5
      if (y >= 1.43) regId = 1
      else if (y >= 1.24) regId = 2
      else if (y >= 1.00) regId = 4
      else if (y >= 0.78) regId = 5
      else if (y >= 0.45) regId = 6
      else regId = 7
      streamRegionDetail(regId)
    }, 520)
  }

  function clearStaggerTimers() {
    for (const id of staggerTimers) clearTimeout(id)
    staggerTimers = []
    staggerQueue = []
    staggerElapsed = 0
  }

  // 判断同组点亮时，近机位侧表层覆盖肌是否需要开启「半透明赤陶解剖天窗（opacity: 0.24）」以完整露出深层点亮肌群
  function shouldOpenNearSideCutawayWindow(b, probCards, focusCard, nearSide) {
    if (!b.card || b.card === focusCard) return false
    const onNearSide = b.side === nearSide || (b.side === 'b' && b.layer === 'superficial')
    if (!onNearSide) return false

    if (b.card === '2-4' && probCards.has('2-3')) return true // 胸大肌开窗露胸小肌（圆肩 P03）
    if (b.card === '2-5' && probCards.has('2-6')) return true // 三角肌开窗露肩袖
    if (b.card === '1-4' && b.layer === 'superficial' && probCards.has('1-2')) return true // 上斜方肌开窗露枕下/头夹肌（富贵包 P02 / P01 / R01）
    if (b.card === '1-3' && b.layer === 'superficial' && probCards.has('1-1')) return true // 胸锁乳突肌开窗露深层颈屈肌（乌龟颈 P01）
    if (b.card === '2-1' && b.layer === 'superficial' && (probCards.has('2-6') || probCards.has('4-4'))) return true // 中下斜方肌开窗露肩袖/竖脊肌
    if ((b.card === '4-2' || b.card === '4-3') && (probCards.has('5-1') || probCards.has('4-1') || probCards.has('4-5') || probCards.has('4-6') || probCards.has('4-7'))) {
      return true // 近侧腹壁开窗露髂腰肌/膈肌/多裂肌/腰方肌/盆底肌，远侧腹壁保持实心赤陶！
    }
    if (b.card === '4-4' && (probCards.has('4-5') || probCards.has('4-6'))) return true // 近侧竖脊肌开窗露深层多裂肌/腰方肌（腰酸腰痛 R07 / 脊柱有点歪 P11）
    if ((b.card === '5-2' || (b.card === '5-3' && b.layer === 'superficial')) && probCards.has('5-4')) return true // 近侧臀肌开窗露梨状肌
    if (b.card === '7-1' && b.layer === 'superficial' && probCards.has('7-3')) return true // 近侧腓肠肌开窗露胫骨后肌
    return false
  }

  function computeBucketTargetState(b, litSet, focusCard, probCards, azDeg) {
    const p = pal()
    const isProb = probCards.size > 0
    const hasFocus = Boolean(focusCard)
    const touchesHead = [...probCards].some((c) => c.startsWith('1-')) || Boolean(pickedCardId && pickedCardId.startsWith('1-'))
    const isStatueKind = b.kind === 'statue_face' || b.kind === 'statue_nape'
    const baseDefault = (b.kind === 'bone' || b.kind === 'occiput_bone')
      ? p.boneDefault
      : (isStatueKind ? p.statueFace : (b.layer === 'deep' ? p.muscleDeep : p.muscleSup))

    if (isStatueKind) {
      // 后枕表皮壳在头颈困扰、头颈单块肌群卡或头颈分区推近时退开，露出后枕与颈部；石膏正面面孔与颅顶保持平静哑光实体雕塑！
      if (b.kind === 'statue_nape' && (touchesHead || activeRegionFocusId === 1)) {
        return { opacity: 0.0, tint: p.ghost, emissive: EMISSIVE_NONE, sculpt: 0.2, ghostRim: 0.0, cutaway: 0.0 }
      }
      if (isProb || pickedCardId) {
        if (touchesHead) {
          return { opacity: 1.0, tint: p.statueFace, emissive: EMISSIVE_NONE, sculpt: p.sculptFace, ghostRim: 0.0, cutaway: 0.0 }
        }
        if (headClippedByCrop) {
          return { opacity: 0.0, tint: p.ghost, emissive: EMISSIVE_NONE, sculpt: 0.2, ghostRim: 0.0, cutaway: 0.0 }
        }
        return {
          opacity: stageStyle === 'paper' ? 0.105 : 0.082,
          tint: p.headGhost || p.ghost,
          emissive: EMISSIVE_NONE,
          sculpt: 0.30,
          ghostRim: stageStyle === 'paper' ? 0.20 : 0.40,
          cutaway: 0.0,
        }
      }
      if (activeRegionFocusId === 1) {
        return { opacity: 1.0, tint: p.statueFace, emissive: EMISSIVE_NONE, sculpt: p.sculptFace, ghostRim: 0.0, cutaway: 0.0 }
      }
      if (activeRegionFocusId && activeRegionFocusId !== 1 && headClippedByCrop) {
        return { opacity: 0.0, tint: p.ghost, emissive: EMISSIVE_NONE, sculpt: 0.2, ghostRim: 0.0, cutaway: 0.0 }
      }
      if (activeLayer === 'superficial') {
        return { opacity: 1.0, tint: p.statueFace, emissive: EMISSIVE_NONE, sculpt: p.sculptFace, ghostRim: 0.0, cutaway: 0.0 }
      }
      if (activeLayer === 'deep') {
        return { opacity: 0.055, tint: p.ghost, emissive: EMISSIVE_NONE, sculpt: 0.24, ghostRim: 0.42, cutaway: 0.0 }
      }
      return { opacity: 0.04, tint: p.ghost, emissive: EMISSIVE_NONE, sculpt: 0.22, ghostRim: 0.35, cutaway: 0.0 }
    }

    if (b.kind === 'occiput_bone') {
      if (touchesHead || activeRegionFocusId === 1) {
        return { opacity: 1.0, tint: p.boneRef, emissive: EMISSIVE_NONE, sculpt: p.sculptBone, ghostRim: 0.0, cutaway: 0.0 }
      }
      return { opacity: 0.0, tint: p.boneDefault, emissive: EMISSIVE_NONE, sculpt: p.sculptBone, ghostRim: 0.0, cutaway: 0.0 }
    }

    if (b.kind === 'bone') {
      if (isProb || pickedCardId) {
        if (b.region === 1) {
          if (b.isCervicalBone) {
            return { opacity: 1.0, tint: p.boneRef, emissive: EMISSIVE_NONE, sculpt: p.sculptBone, ghostRim: 0.0, cutaway: 0.0 }
          }
          // 头颈及全身困扰下均不再半透明渲染完整颅骨，彻底杜绝骷髅眼眶与骨缝暗影
          return { opacity: 0.0, tint: p.ghost, emissive: EMISSIVE_NONE, sculpt: 0.2, ghostRim: 0.0, cutaway: 0.0 }
        }
        const probTouchesArm = [...probCards].some((c) => c.startsWith('2-') || c.startsWith('3-')) || (pickedCardId && (pickedCardId.startsWith('2-') || pickedCardId.startsWith('3-')))
        if (b.region === 3 && !probTouchesArm) {
          return { opacity: 0.22, tint: p.boneRef, emissive: EMISSIVE_NONE, sculpt: 0.36, ghostRim: 0.12, cutaway: 0.0 }
        }
        if (b.isOcc) {
          // 胸廓肋骨对膈肌（4-1）轮廓开窗，骨盆髋骨对盆底肌（4-7）轮廓开窗，肩胛锁骨对单看胸小肌（2-3）或肩袖（2-6）轮廓开窗
          const activeOrFocus = (cid) => focusCard === cid || (!hasFocus && probCards.has(cid)) || pickedCardId === cid
          if ((b.region === 4 && activeOrFocus('4-1')) || (b.region === 5 && activeOrFocus('4-7')) || (b.region === 2 && (pickedCardId === '2-3' || pickedCardId === '2-6'))) {
            return { opacity: 0.36, tint: p.cutawayInk, emissive: EMISSIVE_NONE, sculpt: 0.26, ghostRim: 0.16, cutaway: 0.85 }
          }
        }
        return {
          opacity: 1.0,
          tint: p.boneRef,
          emissive: EMISSIVE_NONE,
          sculpt: p.sculptBone,
          ghostRim: 0.0,
          cutaway: 0.0,
        }
      }
      if (b.region === 1 && !b.isCervicalBone && (activeLayer === 'superficial' || activeRegionFocusId === 1)) {
        return { opacity: 0.0, tint: p.boneDefault, emissive: EMISSIVE_NONE, sculpt: p.sculptBone, ghostRim: 0.0, cutaway: 0.0 }
      }
      return {
        opacity: activeLayer === 'deep' ? 0.98 : 1.0,
        tint: p.boneDefault,
        emissive: EMISSIVE_NONE,
        sculpt: p.sculptBone,
        ghostRim: 0.0,
        cutaway: 0.0,
      }
    }

    if (isProb) {
      const inGroup = Boolean(b.card) && probCards.has(b.card)
      const isYetLit = inGroup && litSet.has(b.card)
      const isHero = Boolean(b.card) && b.card === focusCard

      if (isHero) {
        return { opacity: 1.0, tint: p.hiPick, emissive: p.emPick, sculpt: 0.64, ghostRim: 0.0, cutaway: 0.0 }
      }

      if (isYetLit) {
        const nearSide = azDeg <= 0 ? 'r' : 'l'
        const focusIsDeepUnderThis =
          (focusCard === '2-3' && b.card === '2-4') ||
          (focusCard === '2-6' && (b.card === '2-5' || b.card === '2-1')) ||
          (focusCard === '1-2' && b.card === '1-4') ||
          (focusCard === '1-1' && b.card === '1-3') ||
          (focusCard === '4-5' && (b.card === '4-4' || b.card === '4-2')) ||
          (focusCard === '4-6' && b.card === '4-4') ||
          ((focusCard === '5-1' || focusCard === '4-1' || focusCard === '4-6' || focusCard === '4-7') && (b.card === '4-2' || b.card === '4-3')) ||
          (focusCard === '5-4' && (b.card === '5-2' || b.card === '5-3')) ||
          (focusCard === '7-3' && b.card === '7-1')

        // 被开窗的浅层只留干净同色系石膏素描轮廓线与极淡同色影（uCutaway=1.0），不出现粉色皮；底下深层肌保持饱满实体陶土色！
        if (focusIsDeepUnderThis || shouldOpenNearSideCutawayWindow(b, probCards, focusCard, nearSide)) {
          return {
            opacity: 0.36,
            tint: p.cutawayInk,
            emissive: EMISSIVE_NONE,
            sculpt: 0.22,
            ghostRim: 0.24,
            cutaway: 1.0,
          }
        }

        // 同组点亮存在前后层次交叠时（如圆肩中靠前的胸小肌与贴肋侧后的前锯肌，或浅深同亮肌群），将靠里侧的一层沉一小档明度，前后空间一目了然
        const useDeeperToneStep = !hasFocus && (
          (b.card === '2-2' && probCards.has('2-3')) ||
          (b.card !== '2-3' && b.layer === 'deep' && bucketEntries.some((x) => x.card && x.card !== b.card && probCards.has(x.card) && x.layer === 'superficial'))
        )
        return {
          opacity: 1.0,
          tint: hasFocus ? p.hiDim : (useDeeperToneStep ? p.hiGroupDeep : p.hiGroup),
          emissive: hasFocus ? p.emDim : (useDeeperToneStep ? p.emGroupDeep : p.emGroup),
          sculpt: 0.84,
          ghostRim: 0.0,
          cutaway: 0.0,
        }
      }

      const isHeadRegion = b.region === 1
      const baseGhostOp = stageStyle === 'paper' ? 0.092 : 0.075
      if (isHeadRegion) {
        if (touchesHead || !b.card || headClippedByCrop) {
          return { opacity: 0.0, tint: p.ghost, emissive: EMISSIVE_NONE, sculpt: 0.2, ghostRim: 0.0, cutaway: 0.0 }
        }
        return {
          opacity: b.layer === 'superficial' ? (stageStyle === 'paper' ? 0.068 : 0.064) : 0.0,
          tint: p.headGhost || p.ghost,
          emissive: EMISSIVE_NONE,
          sculpt: 0.24,
          ghostRim: stageStyle === 'paper' ? 0.18 : 0.36,
          cutaway: 0.0,
        }
      }
      return {
        opacity: b.layer === 'superficial' ? baseGhostOp : 0.022,
        tint: p.ghost,
        emissive: EMISSIVE_NONE,
        sculpt: 0.26,
        ghostRim: stageStyle === 'paper' ? 0.30 : (b.layer === 'superficial' ? 0.65 : 0.18),
        cutaway: 0.0,
      }
    }

    if (pickedCardId) {
      if (b.card === pickedCardId) {
        return { opacity: 1.0, tint: p.hiPick, emissive: p.emPick, sculpt: 0.64, ghostRim: 0.0, cutaway: 0.0 }
      }
      if (b.region === 1 && (touchesHead || !b.card || headClippedByCrop)) {
        if (!b.card || headClippedByCrop) {
          return { opacity: 0.0, tint: p.ghost, emissive: EMISSIVE_NONE, sculpt: 0.2, ghostRim: 0.0, cutaway: 0.0 }
        }
      }
      const pickedIsDeep = bucketEntries.some((x) => x.card === pickedCardId && x.layer === 'deep')
      if (pickedIsDeep) {
        const blocksDeepTarget =
          b.layer === 'superficial' ||
          ((pickedCardId === '5-1' || pickedCardId === '4-1' || pickedCardId === '4-5' || pickedCardId === '4-6' || pickedCardId === '4-7') && (b.card === '4-2' || b.card === '4-3' || b.card === '4-4'))
        if (blocksDeepTarget) {
          return { opacity: 0.34, tint: p.cutawayInk, emissive: EMISSIVE_NONE, sculpt: 0.22, ghostRim: 0.22, cutaway: 1.0 }
        }
        return { opacity: 0.26, tint: p.ghost.clone().lerp(p.muscleDeep, 0.35), emissive: EMISSIVE_NONE, sculpt: 0.52, ghostRim: 0.22, cutaway: 0.0 }
      }
      return { opacity: 0.20, tint: p.ghost.clone().lerp(p.muscleSup, 0.28), emissive: EMISSIVE_NONE, sculpt: 0.48, ghostRim: 0.28, cutaway: 0.0 }
    }

    if (b.card && b.card === hoveredCardId) {
      return { opacity: 1.0, tint: p.hiPick, emissive: p.emPick, sculpt: 0.72, ghostRim: 0.0, cutaway: 0.0 }
    }
    if (activeLayer === 'superficial') {
      if (b.region === 1 && !b.card && (activeRegionFocusId === 1 || headClippedByCrop)) {
        return { opacity: 0.0, tint: p.ghost, emissive: EMISSIVE_NONE, sculpt: 0.2, ghostRim: 0.0, cutaway: 0.0 }
      }
      return { opacity: 1.0, tint: baseDefault, emissive: EMISSIVE_NONE, sculpt: p.sculptMuscle, ghostRim: 0.0, cutaway: 0.0 }
    }
    if (activeLayer === 'deep') {
      if (b.layer === 'superficial') {
        return { opacity: 0.34, tint: p.cutawayInk, emissive: EMISSIVE_NONE, sculpt: 0.22, ghostRim: 0.22, cutaway: 1.0 }
      }
      return { opacity: 1.0, tint: baseDefault, emissive: EMISSIVE_NONE, sculpt: p.sculptMuscle, ghostRim: 0.0, cutaway: 0.0 }
    }
    return {
      opacity: b.layer === 'superficial' ? 0.05 : 0.015,
      tint: p.ghost,
      emissive: EMISSIVE_NONE,
      sculpt: 0.22,
      ghostRim: stageStyle === 'paper' ? 0.3 : (b.layer === 'superficial' ? 0.75 : 0.15),
      cutaway: 0.0,
    }
  }

  let litCardsInProblem = new Set()

  function updateBucketTargets(instant = false) {
    if (!modelReady) return
    const probCards = activeProblemId
      ? new Set(problemMap[activeProblemId]?.muscles || [])
      : new Set()
    const focusCard = hoveredCardId || pickedCardId || null
    const azDeg = activeProblemId && !userMovedView
      ? (problemMap[activeProblemId]?.cam?.az ?? currentAzimuthDeg())
      : currentAzimuthDeg()

    for (const b of bucketEntries) {
      const tgt = computeBucketTargetState(b, litCardsInProblem, focusCard, probCards, azDeg)
      b.tgtOpacity = tgt.opacity
      b.tgtTint.copy(tgt.tint)
      b.tgtEmissive.copy(tgt.emissive)
      b.tgtSculpt = tgt.sculpt
      b.tgtGhostRim = tgt.ghostRim
      b.tgtCutaway = tgt.cutaway ?? 0.0

      if (instant || reducedMotion || IS_STILL) {
        b.curOpacity = b.tgtOpacity
        b.curTint.copy(b.tgtTint)
        b.curEmissive.copy(b.tgtEmissive)
        b.curSculpt = b.tgtSculpt
        b.curGhostRim = b.tgtGhostRim
        b.curCutaway = b.tgtCutaway
        b.fromOpacity = b.tgtOpacity
        b.fromTint.copy(b.tgtTint)
        b.fromEmissive.copy(b.tgtEmissive)
        b.fromSculpt = b.tgtSculpt
        b.fromGhostRim = b.tgtGhostRim
        b.fromCutaway = b.tgtCutaway
        b.animElapsed = 1
        commitBucketMaterial(b)
      } else {
        b.fromOpacity = b.curOpacity
        b.fromTint.copy(b.curTint)
        b.fromEmissive.copy(b.curEmissive)
        b.fromSculpt = b.curSculpt
        b.fromGhostRim = b.curGhostRim
        b.fromCutaway = b.curCutaway ?? 0.0
        b.animDur = b.tgtEmissive.r > b.fromEmissive.r ? 0.20 : 0.16
        b.animGrow = b.tgtEmissive.r > b.fromEmissive.r
        b.animElapsed = 0
      }
    }
    requestFrame()
  }

  function commitBucketMaterial(b) {
    const op = b.curOpacity
    const isTrans = op < 0.985
    const vis = op > 0.008

    const targetMat = isTrans ? b.matTrans : b.matOpaque
    if (b.mesh.material !== targetMat) {
      b.mesh.material = targetMat
    }
    b.matTrans.opacity = op
    b.uniforms.uTint.value.copy(b.curTint)
    b.uniforms.uEmissive.value.copy(b.curEmissive)
    b.uniforms.uSculpt.value = b.curSculpt
    b.uniforms.uGhostRim.value = b.curGhostRim
    b.uniforms.uCutaway.value = isTrans ? (b.curCutaway ?? 0.0) : 0.0

    b.mesh.visible = vis
    b.mesh.renderOrder = !isTrans ? 1 : ((b.kind === 'bone' || b.kind === 'occiput_bone') ? 2 : (b.layer === 'deep' ? 3 : 4))
  }

  function pickFacingAnchorPoint(cid, azOverride = null) {
    const anc = cardAnchors[cid]
    if (!anc) return null
    const ptL = anc.l ? new THREE.Vector3(anc.l[0], anc.l[1], anc.l[2]) : null
    const ptR = anc.r ? new THREE.Vector3(anc.r[0], anc.r[1], anc.r[2]) : null
    if (ptL && !ptR) return ptL
    if (ptR && !ptL) return ptR
    if (!ptL && !ptR) return null

    if (azOverride !== null) {
      return azOverride <= 0 ? ptR : ptL
    }
    if (!camera) return ptR
    return camera.position.distanceToSquared(ptR) <= camera.position.distanceToSquared(ptL) ? ptR : ptL
  }

  function rectOverlapArea(aLeft, aTop, aRight, aBottom, bLeft, bTop, bRight, bBottom) {
    const ox = Math.max(0, Math.min(aRight, bRight) - Math.max(aLeft, bLeft))
    const oy = Math.max(0, Math.min(aBottom, bBottom) - Math.max(aTop, bTop))
    return ox * oy
  }

  function updateCalloutOverlay() {
    if (!inViewport || document.hidden) return
    const layer = $('callout-layer')
    const targetCid = hoveredCardId || pickedCardId
    if (!modelReady || isFallbackMode || !camera || !targetCid || !muscleMap[targetCid]) {
      layer.dataset.show = 'false'
      return
    }

    const worldPt = pickFacingAnchorPoint(targetCid)
    if (!worldPt) {
      layer.dataset.show = 'false'
      return
    }

    const shell = $('stage-shell')
    const sw = shell.clientWidth
    const sh = shell.clientHeight
    const proj = worldPt.clone().project(camera)
    if (proj.z > 1 || proj.z < -1) {
      layer.dataset.show = 'false'
      return
    }

    const baseAx = (proj.x * 0.5 + 0.5) * sw
    const baseAy = (-proj.y * 0.5 + 0.5) * sh
    const isMobile = window.innerWidth <= 820

    const m = muscleMap[targetCid]
    const { label, compactShort, extraNote } = parseMuscleDisplay(m)
    // 手机端单块选中时底卡已完整列出标题与细分肌束，浮标使用简洁名称并放到肌肉外侧，绝不压住被选中肌肉
    const displayTitle = (isMobile && pickedCardId) ? `${m.common.zh} · ${compactShort}` : label
    const showSub = !isMobile && Boolean(extraNote)
    const subText = showSub ? extraNote : ''
    const nextCalloutKey = `${targetCid}|${isMobile ? 'm' : 'd'}|${displayTitle}|${subText}`
    const pill = $('callout-pill')
    if (nextCalloutKey !== lastCalloutKey) {
      $('callout-name').textContent = displayTitle
      $('callout-sub').textContent = subText
      lastCalloutKey = nextCalloutKey
      const measuredRect = pill.getBoundingClientRect()
      cachedCalloutW = measuredRect.width
      cachedCalloutH = measuredRect.height
    } else if (cachedCalloutW <= 40 || cachedCalloutH <= 18) {
      const measuredRect = pill.getBoundingClientRect()
      cachedCalloutW = measuredRect.width
      cachedCalloutH = measuredRect.height
    }

    // 计算目标肌群在屏幕上的真实二维包围盒与轮廓采样点，确保引线标签摆在肌肉旁边零遮挡
    let mMinX = baseAx - 12, mMaxX = baseAx + 12, mMinY = baseAy - 12, mMaxY = baseAy + 12
    const screenSamples = []
    const tmp = new THREE.Vector3()
    const nearSide = currentAzimuthDeg() <= 0 ? 'r' : 'l'
    for (const b of bucketEntries) {
      if (b.card !== targetCid || !b.samplePts?.length) continue
      const isNear = b.side === 'b' || b.side === nearSide
      for (const p of b.samplePts) {
        tmp.copy(p).project(camera)
        if (tmp.z > 1 || tmp.z < -1) continue
        const sx = (tmp.x * 0.5 + 0.5) * sw
        const sy = (-tmp.y * 0.5 + 0.5) * sh
        if (sx < mMinX) mMinX = sx
        if (sx > mMaxX) mMaxX = sx
        if (sy < mMinY) mMinY = sy
        if (sy > mMaxY) mMaxY = sy
        if (isNear) screenSamples.push([sx, sy])
      }
    }

    const estW = Math.min(isMobile ? 184 : 256, Math.max(isMobile ? 116 : 148, displayTitle.length * (isMobile ? 12.0 : 13.8) + 24))
    const pillW = cachedCalloutW > 40 ? Math.min(isMobile ? 196 : 264, cachedCalloutW) : estW
    const pillH = cachedCalloutH > 18 ? cachedCalloutH : (showSub ? 50 : (isMobile ? 29 : 34))

    const L = getStageLayoutRects()
    const safeLeft = isMobile ? 12 : (L.panelRight + 16)
    const safeRight = sw - 12
    const safeTop = isMobile ? Math.max(14, L.usableTop + 2) : 22
    const safeBottom = isMobile ? Math.max(safeTop + pillH + 12, L.usableBottom - 4) : Math.max(120, L.usableBottom - 10)

    const gap = isMobile ? 14 : 20
    const mMidX = (mMinX + mMaxX) * 0.5
    const mMidY = (mMinY + mMaxY) * 0.5
    const candidates = [
      { left: mMaxX + gap, top: baseAy - pillH * 0.5 },
      { left: mMinX - gap - pillW, top: baseAy - pillH * 0.5 },
      { left: mMaxX + gap * 0.7, top: mMinY - gap - pillH },
      { left: mMinX - gap * 0.7 - pillW, top: mMinY - gap - pillH },
      { left: mMidX - pillW * 0.5, top: mMinY - gap - pillH },
      { left: mMidX - pillW * 0.5, top: mMaxY + gap },
      { left: safeRight - pillW, top: safeTop },
      { left: safeLeft, top: safeTop },
    ]

    let best = null
    for (const c of candidates) {
      const cl = THREE.MathUtils.clamp(c.left, safeLeft, Math.max(safeLeft, safeRight - pillW))
      const ct = THREE.MathUtils.clamp(c.top, safeTop, Math.max(safeTop, safeBottom - pillH))
      const overlap = rectOverlapArea(cl - 3, ct - 3, cl + pillW + 3, ct + pillH + 3, mMinX, mMinY, mMaxX, mMaxY)
      const dist = Math.hypot((cl + pillW * 0.5) - baseAx, (ct + pillH * 0.5) - baseAy)
      const score = overlap * 1000 + dist
      if (!best || score < best.score) {
        best = { left: cl, top: ct, score }
      }
    }

    const pillLeft = best.left
    const pillTop = best.top
    const pillCx = pillLeft + pillW * 0.5
    const pillCy = pillTop + pillH * 0.5

    // 从肌肉靠近标签一侧的表面采样点引出折线，避免引线横穿整块肌肉
    let ax = baseAx
    let ay = baseAy
    if (screenSamples.length > 0) {
      let bestD = Infinity
      for (const [sx, sy] of screenSamples) {
        const d = Math.hypot(sx - pillCx, sy - pillCy)
        if (d < bestD) {
          bestD = d
          ax = sx
          ay = sy
        }
      }
    }

    let lineEndX = pillCx
    let lineEndY = pillCy
    if (pillLeft >= ax) {
      lineEndX = pillLeft
      lineEndY = THREE.MathUtils.clamp(ay, pillTop + 8, pillTop + pillH - 8)
    } else if (pillLeft + pillW <= ax) {
      lineEndX = pillLeft + pillW
      lineEndY = THREE.MathUtils.clamp(ay, pillTop + 8, pillTop + pillH - 8)
    } else if (pillTop + pillH <= ay) {
      lineEndX = THREE.MathUtils.clamp(ax, pillLeft + 14, pillLeft + pillW - 14)
      lineEndY = pillTop + pillH
    } else {
      lineEndX = THREE.MathUtils.clamp(ax, pillLeft + 14, pillLeft + pillW - 14)
      lineEndY = pillTop
    }
    const elbowX = (ax + lineEndX) * 0.5

    $('callout-dot').setAttribute('cx', ax.toFixed(1))
    $('callout-dot').setAttribute('cy', ay.toFixed(1))
    $('callout-dot-halo').setAttribute('cx', ax.toFixed(1))
    $('callout-dot-halo').setAttribute('cy', ay.toFixed(1))
    $('callout-line').setAttribute(
      'points',
      `${ax.toFixed(1)},${ay.toFixed(1)} ${elbowX.toFixed(1)},${lineEndY.toFixed(1)} ${lineEndX.toFixed(1)},${lineEndY.toFixed(1)}`,
    )

    pill.style.transform = `translate3d(${Math.round(pillLeft)}px, ${Math.round(pillTop)}px, 0)`
    layer.dataset.show = 'true'
  }

  // ---------- 按需渲染循环（单一去重续帧入口，确保每个 rAF 时间戳最多执行一次） ----------
  let rafId = 0
  let lastRafTs = 0
  let inRafStep = false
  let needsNextFrame = false

  function cancelPendingFrame() {
    if (rafId) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
    needsNextFrame = false
    lastRafTs = 0
  }

  // 清晰度：按屏幕像素比出图（桌面上限 2，手机上限 2.5）。只有持续掉帧才逐级降，最低到 1 倍；
  // 不再按第一帧耗时降档：第一帧含着色器编译，真机上常超过半秒，会被误判成慢显卡。
  let dprScale = 1
  let frameSamples = []
  let warmFrames = 0
  let freshChain = false
  function targetPixelRatio() {
    if (isSoftwareGl) return 0.75
    const dpr = window.devicePixelRatio || 1
    const cap = window.innerWidth <= 820 ? 3 : 2 // 手机 3 倍屏按满分辨率画：画布像素仍少于桌面 2 倍，卡顿时由调速器往下降
    const want = Math.min(dpr, cap)
    return Math.max(Math.min(1, dpr), +(want * dprScale).toFixed(3))
  }
  function sampleFrameForGovernor(dtMs) {
    if (isSoftwareGl || IS_STILL || !renderer) return
    if (warmFrames < 30) { warmFrames++; return }
    frameSamples.push(dtMs)
    if (frameSamples.length < 60) return
    const sorted = frameSamples.slice().sort((a, b) => a - b)
    const median = sorted[sorted.length >> 1]
    frameSamples = []
    if (median <= 30) return
    const cur = targetPixelRatio()
    const nextScale = Math.max(0.5, dprScale * 0.8)
    const prevScale = dprScale
    dprScale = nextScale
    const next = targetPixelRatio()
    // 已经到下限（像素比不再变）就停在这里，不再空转重排
    if (Math.abs(next - cur) < 0.01) { dprScale = prevScale; return }
    warmFrames = 10
    onResize()
  }

  function requestFrame() {
    if (manualClock || !isStageActiveAndVisible()) return
    if (inRafStep) {
      needsNextFrame = true
      return
    }
    if (rafId) return
    if (lastRafTs === 0) { lastRafTs = performance.now(); freshChain = true }
    rafId = requestAnimationFrame(onRaf)
  }

  function onRaf(now) {
    rafId = 0
    if (manualClock || !isStageActiveAndVisible()) {
      lastRafTs = 0
      return
    }
    // 每段动画的第一帧量的是「请求到绘制」，不是帧间隔，不计入调速
    const chained = lastRafTs !== 0 && !freshChain
    freshChain = false
    const dt = Math.min(1.0, Math.max(0.001, (now - lastRafTs) / 1000))
    if (chained && dt < 0.5) sampleFrameForGovernor(dt * 1000)
    lastRafTs = now
    inRafStep = true
    needsNextFrame = false
    let keepAlive = false
    try {
      keepAlive = stepSimulation(dt)
    } finally {
      inRafStep = false
    }
    if (keepAlive || needsNextFrame) {
      requestFrame()
    } else {
      lastRafTs = 0
    }
  }

  function stepSimulation(dtSec) {
    if (!renderer || !scene || !camera) return false
    let active = false

    if (Math.abs(mobileSpinVel) > 0.00015) {
      rotateAzimuthBy(mobileSpinVel)
      mobileSpinVel *= Math.pow(0.88, dtSec * 60)
      active = true
    } else {
      mobileSpinVel = 0
    }

    if (poseFlight) {
      let fDt = dtSec
      if (!manualClock && poseFlight.firstTick) {
        poseFlight.firstTick = false
        fDt = Math.min(dtSec, Math.max(0.001, (performance.now() - poseFlight.createdAt) / 1000))
      } else {
        poseFlight.firstTick = false
      }
      poseFlight.t += fDt
      const p = Math.min(1, poseFlight.t / poseFlight.dur)
      const e = easeOut(p)
      applyPoseMorph(poseFlight.fromT + (poseFlight.toT - poseFlight.fromT) * e)
      if (p >= 1) poseFlight = null
      else active = true
    }

    if (camFlight) {
      let fDt = dtSec
      if (!manualClock && camFlight.firstTick) {
        camFlight.firstTick = false
        fDt = Math.min(dtSec, Math.max(0.001, (performance.now() - camFlight.createdAt) / 1000))
      } else {
        camFlight.firstTick = false
      }
      camFlight.t += fDt
      const p = Math.min(1, camFlight.t / camFlight.dur)
      const e = (camFlight.easeFn || easeOut)(p)
      const az = camFlight.fromAz + (camFlight.toAz - camFlight.fromAz) * e
      const el = camFlight.fromEl + (camFlight.toEl - camFlight.fromEl) * e
      const dist = camFlight.fromDist + (camFlight.toDist - camFlight.fromDist) * e
      const tgt = camFlight.fromTgt.clone().lerp(camFlight.toTgt, e)
      const sx = camFlight.fromShiftX + (camFlight.toShiftX - camFlight.fromShiftX) * e
      const sy = camFlight.fromShiftY + (camFlight.toShiftY - camFlight.fromShiftY) * e
      const fov = camFlight.fromFov + (camFlight.toFov - camFlight.fromFov) * e
      applySphericalPose(az, el, dist, tgt, sx, sy, fov)
      if (p >= 1) {
        camFlight = null
        // 回到全身的镜头落定后，圆和方形线稿再淡入
        syncStageChromeAndUrl({ replaceUrl: false })
      } else active = true
    } else if (controls.enabled) {
      const beforePos = camera.position.clone()
      controls.update()
      if (beforePos.distanceToSquared(camera.position) > 1e-9) active = true
    }

    if (staggerQueue.length > 0) {
      staggerElapsed += dtSec
      let firedAny = false
      const ul = $('ap-muscles')
      for (const item of staggerQueue) {
        if (!item.fired && staggerElapsed >= item.atSec) {
          item.fired = true
          if (activeProblemId === item.pid) {
            litCardsInProblem.add(item.mid)
            const rowBtn = ul?.querySelector(`button[data-mid="${item.mid}"]`)
            if (rowBtn) {
              rowBtn.dataset.lit = 'true'
              rowBtn.dataset.flash = 'true'
              setTimeout(() => { if (rowBtn) rowBtn.dataset.flash = 'false' }, 220)
            }
            firedAny = true
          }
        }
      }
      if (firedAny) updateBucketTargets(false)
      if (staggerQueue.some((x) => !x.fired)) active = true
      else staggerQueue = []
    }

    for (const b of bucketEntries) {
      if (b.animElapsed >= 1) continue
      const dur = b.animDur || 0.16
      b.animElapsed = Math.min(1, b.animElapsed + dtSec / dur)
      const k = b.animGrow ? easeOut(b.animElapsed) : easeStandard(b.animElapsed)

      b.curOpacity = b.fromOpacity + (b.tgtOpacity - b.fromOpacity) * k
      b.curTint.copy(b.fromTint).lerp(b.tgtTint, k)
      b.curEmissive.copy(b.fromEmissive).lerp(b.tgtEmissive, k)
      b.curSculpt = b.fromSculpt + (b.tgtSculpt - b.fromSculpt) * k
      b.curGhostRim = b.fromGhostRim + (b.tgtGhostRim - b.fromGhostRim) * k
      b.curCutaway = (b.fromCutaway ?? 0.0) + ((b.tgtCutaway ?? 0.0) - (b.fromCutaway ?? 0.0)) * k
      commitBucketMaterial(b)
      if (b.animElapsed < 1) active = true
    }

    renderer.render(scene, camera)
    updateCalloutOverlay()
    return active
  }

  // ---------- 射线拾取（在深层肌模式下优先拾取深层结构） ----------
  let raycaster = null
  let ndc = null

  function pickBucketAt(clientX, clientY) {
    if (!modelReady) return null
    const canvas = $('gl-canvas')
    const rect = canvas.getBoundingClientRect()
    ndc.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    )
    raycaster.setFromCamera(ndc, camera)

    const targets = []
    for (const b of bucketEntries) {
      if (!b.card || !b.mesh.visible || b.curOpacity < 0.20) continue
      targets.push(b.mesh)
    }
    const hits = raycaster.intersectObjects(targets, false)
    if (!hits.length) return null
    return bucketByMesh.get(hits[0].object) || null
  }

  function handleCanvasHover(clientX, clientY) {
    const hit = pickBucketAt(clientX, clientY)
    $('gl-canvas').style.cursor = hit ? 'pointer' : 'grab'
    setHoveredCard(hit ? hit.card : null)
  }

  function handleCanvasTap(clientX, clientY) {
    const hit = pickBucketAt(clientX, clientY)
    if (hit && hit.card) {
      if (pickedCardId === hit.card) closePickedDetail(false)
      else selectSingleMuscle(hit.card, false)
    } else if (pickedCardId) {
      closePickedDetail(false)
    }
  }

  function setHoveredCard(cid) {
    if (cid && performance.now() < suppressHoverUntil) return
    if (hoveredCardId === cid) return
    hoveredCardId = cid
    for (const btn of $('ap-muscles').querySelectorAll('button')) {
      btn.dataset.hover = String(btn.dataset.mid === cid)
    }
    if (modelReady) {
      updateBucketTargets(false)
      updateCalloutOverlay()
    }
  }

  function syncUrlState() {
    if (IS_STILL || !urlStateReady) return
    const u = new URL(location.href)
    if (activeProblemId) u.searchParams.set('p', activeProblemId)
    else { u.searchParams.delete('p'); u.searchParams.delete('problem') }
    if (pickedCardId) u.searchParams.set('m', pickedCardId)
    else { u.searchParams.delete('m'); u.searchParams.delete('card') }
    if (u.href === location.href) return
    // 保留路由自己存在 history.state 里的滚动位置，只改地址栏的查询参数
    history.replaceState(history.state, '', u)
  }

  // ---------- 46 困扰 + 7 分区 + 34 肌群卡完整导航与键盘无障碍 ----------
  function syncHotRowScrollFade() {
    const hotWrap = $('hot-row')
    if (!hotWrap) return
    const atEnd = hotWrap.scrollWidth <= hotWrap.clientWidth + 4 || (hotWrap.scrollLeft + hotWrap.clientWidth >= hotWrap.scrollWidth - 5)
    hotWrap.dataset.atEnd = String(atEnd)
  }

  // 常被问到的 8 条是服务端渲染好的真链接（不开脚本也能直接进条目）；脚本到位后接管成「点一下点亮」，
  // 按住 Ctrl / ⌘ 或中键照常在新标签打开条目
  function renderHotAndAllChips() {
    const hotWrap = $('hot-row')
    for (const a of hotWrap.querySelectorAll('a.p-chip[data-pid]')) {
      if (!problemMap[a.dataset.pid]) continue
      a.setAttribute('role', 'button')
      a.setAttribute('aria-pressed', String(a.dataset.pid === activeProblemId))
    }
    if (!hotWrap.dataset.bound) {
      hotWrap.dataset.bound = '1'
      // VitePress 路由在捕获阶段接管站内链接点击；接管之后这排改由这里处理（普通点击 = 点亮，修饰键 / 中键照常开新页）
      hotWrap.classList.add('vp-raw')
      const activate = (a) => {
        const pid = a.dataset.pid
        if (activeProblemId === pid) resetToFullBody(false)
        else selectProblem(pid, false)
      }
      hotWrap.addEventListener('click', (e) => {
        const a = e.target.closest('a.p-chip[data-pid]')
        if (!a || !problemMap[a.dataset.pid]) return
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
        e.preventDefault()
        activate(a)
      })
      hotWrap.addEventListener('keydown', (e) => {
        const a = e.target.closest('a.p-chip[data-pid]')
        if (!a || e.key !== ' ') return
        e.preventDefault()
        activate(a)
      })
      $('more-toggle')?.addEventListener('click', () => setDrawerOpen(!drawerOpen))
    }
    requestAnimationFrame(syncHotRowScrollFade)

    renderCategoryTabs()
    renderRegionChips()
    renderDrawerChips()
  }

  function makeProblemChip(p, useFullTitle = false) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'p-chip'
    btn.dataset.pid = p.id
    btn.setAttribute('aria-pressed', String(p.id === activeProblemId))
    btn.textContent = useFullTitle ? p.title.zh : shortProblemTitle(p)
    btn.addEventListener('click', () => {
      if (activeProblemId === p.id) resetToFullBody(false)
      else selectProblem(p.id, false)
    })
    return btn
  }

  function makeMuscleChip(m) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'm-chip'
    btn.dataset.mid = m.id
    btn.setAttribute('aria-pressed', String(m.id === pickedCardId && !activeProblemId))
    const { compactShort } = parseMuscleDisplay(m)
    const tag = document.createElement('span')
    tag.className = 'm-chip-tag'
    tag.textContent = m.id
    const txt = document.createElement('span')
    txt.textContent = `${m.common.zh} · ${compactShort}`
    btn.append(tag, txt)
    btn.addEventListener('click', () => {
      activeProblemId = null
      litCardsInProblem = new Set()
      syncSelectedProblemChipStates()
      selectSingleMuscle(m.id, false)
    })
    return btn
  }

  function renderCategoryTabs() {
    if (!pack) return
    const counts = {}
    for (const p of pack.problems) counts[p.category] = (counts[p.category] || 0) + 1
    const tabs = [
      { key: '体态', label: `体态（${counts['体态'] || 0}）` },
      { key: '功能', label: `功能（${counts['功能'] || 0}）` },
      { key: '康复', label: `康复（${counts['康复'] || 0}）` },
      { key: '按部位', label: `按部位（${pack.muscles.length}）` },
    ]
    const tabWrap = $('cat-tabs')
    const btns = tabs.map((t, idx) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.setAttribute('role', 'tab')
      b.dataset.cat = t.key
      const selected = !searchQuery.trim() && activeCat === t.key
      b.setAttribute('aria-selected', String(selected))
      b.tabIndex = selected ? 0 : -1
      b.textContent = t.label
      b.addEventListener('click', () => {
        activeCat = t.key
        searchQuery = ''
        $('problem-search').value = ''
        $('clear-search').hidden = true
        renderCategoryTabs()
        renderRegionChips()
        renderDrawerChips()
      })
      b.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
        e.preventDefault()
        const nextIdx = (idx + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length
        activeCat = tabs[nextIdx].key
        searchQuery = ''
        $('problem-search').value = ''
        $('clear-search').hidden = true
        renderCategoryTabs()
        renderRegionChips()
        renderDrawerChips()
        tabWrap.querySelectorAll('button')[nextIdx]?.focus()
      })
      return b
    })
    tabWrap.replaceChildren(...btns)
  }

  function renderRegionChips() {
    const wrap = $('region-chips')
    if (!wrap || !pack) return
    const show = !searchQuery.trim() && activeCat === '按部位'
    wrap.hidden = !show
    if (!show) return

    const items = [{ id: 0, zh: '全部 7 区' }, ...pack.regions]
    wrap.replaceChildren(
      ...items.map((r) => {
        const b = document.createElement('button')
        b.type = 'button'
        b.className = 'r-chip'
        b.dataset.rid = String(r.id)
        b.setAttribute('aria-pressed', String(activeBrowseRegion === r.id))
        b.textContent = r.zh
        b.addEventListener('click', () => {
          activeBrowseRegion = r.id
          renderRegionChips()
          renderDrawerChips()
          if (r.id > 0) {
            clearStaggerTimers()
            activeProblemId = null
            pickedCardId = null
            hoveredCardId = null
            litCardsInProblem = new Set()
            root.classList.remove('has-active-problem', 'has-picked-card')
            $('active-box').dataset.open = 'false'
            setInertState($('active-box'), true)
            $('picked-detail-shell').dataset.open = 'false'
            setInertState($('picked-detail-shell'), true)
            $('callout-layer').dataset.show = 'false'
            syncSelectedProblemChipStates()
            flyToRegion(r.id, false)
          } else if (activeProblemId || pickedCardId || activeRegionFocusId !== null) {
            resetToFullBody(false)
          }
        })
        return b
      }),
    )
  }

  function getFilteredDrawerItems() {
    if (!pack) return { mode: 'empty', problems: [], muscles: [] }
    const q = searchQuery.trim().toLowerCase()
    if (q) {
      const matchedProbs = pack.problems.filter((p) =>
        p.title.zh.toLowerCase().includes(q) ||
        p.formal.zh.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q) ||
        (p.aliases || []).some((a) => a.toLowerCase().includes(q)),
      )
      const matchedMuscles = pack.muscles.filter((m) =>
        m.common.zh.toLowerCase().includes(q) ||
        m.name.zh.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        (m.aliases || []).some((a) => a.toLowerCase().includes(q)),
      )
      return { mode: 'search', problems: matchedProbs, muscles: matchedMuscles }
    }
    if (activeCat === '按部位') {
      const list = activeBrowseRegion > 0
        ? pack.muscles.filter((m) => m.region === activeBrowseRegion)
        : pack.muscles
      return { mode: 'muscles', problems: [], muscles: list }
    }
    return {
      mode: 'problems',
      problems: pack.problems.filter((p) => p.category === activeCat),
      muscles: [],
    }
  }

  function renderDrawerChips() {
    if (!pack) return
    const wrap = $('all-chips')
    const { problems: pList, muscles: mList } = getFilteredDrawerItems()
    const nodes = [
      ...pList.map((p) => makeProblemChip(p, true)),
      ...mList.map((m) => makeMuscleChip(m)),
    ]
    if (!nodes.length) {
      const empty = document.createElement('span')
      empty.className = 'search-empty'
      empty.textContent = '未找到匹配项，可换个通俗说法或部位试试'
      wrap.replaceChildren(empty)
      return
    }
    wrap.replaceChildren(...nodes)
  }

  function syncSelectedProblemChipStates() {
    for (const el of root.querySelectorAll('.p-chip')) {
      el.setAttribute('aria-pressed', String(el.dataset.pid === activeProblemId))
    }
    for (const el of root.querySelectorAll('.m-chip')) {
      el.setAttribute('aria-pressed', String(el.dataset.mid === pickedCardId && !activeProblemId))
    }
  }

  function setDrawerOpen(open) {
    drawerOpen = open
    root.classList.toggle('is-drawer-open', open)
    const shell = $('drawer-shell')
    shell.dataset.open = String(open)
    setInertState(shell, !open)
    const toggle = $('more-toggle')
    if (toggle) toggle.setAttribute('aria-expanded', String(open))
    const swBtn = $('ap-switch')
    if (swBtn) swBtn.setAttribute('aria-expanded', String(open))
    if (modelReady && window.innerWidth <= 820 && !userMovedView && (activeProblemId || pickedCardId)) {
      if (pickedCardId) focusPickedCardCamera(pickedCardId, false)
      else if (activeProblemId) focusProblemCamera(problemMap[activeProblemId], false)
    }
  }

  function setMobileSheetMode(mode, adjustCam = true) {
    sheetMode = mode
    $('active-box').dataset.sheet = mode
    const grabber = $('sheet-grabber')
    if (grabber) grabber.setAttribute('aria-expanded', String(mode === 'expanded'))
    if (adjustCam && modelReady && window.innerWidth <= 820 && !userMovedView) {
      if (pickedCardId) focusPickedCardCamera(pickedCardId, false)
      else if (activeProblemId) focusProblemCamera(problemMap[activeProblemId], false)
    }
  }

  function selectProblem(pid, instant = false) {
    const prob = problemMap[pid]
    if (!prob) return
    const focusWasInDrawer = Boolean($('drawer-shell')?.contains(document.activeElement))
    clearStaggerTimers()
    userMovedView = false
    activeRegionFocusId = null
    activeProblemId = pid
    pickedCardId = null
    hoveredCardId = null
    if (drawerOpen) setDrawerOpen(false)

    root.classList.add('has-active-problem')
    root.classList.remove('has-picked-card')
    $('picked-detail-shell').dataset.open = 'false'
    setInertState($('picked-detail-shell'), true)
    $('pd-close').textContent = '收起单看'
    root.querySelector('.ap-head').hidden = false
    $('ap-caption').hidden = false
    $('ap-actions').hidden = false
    setMobileSheetMode('peek', false)
    syncSelectedProblemChipStates()

    const titles = prob.title.zh.split(/[、，]/).slice(0, 2).join('、')
    $('ap-kicker').textContent = `${prob.category}问题 · 证据等级 ${prob.evidence}`
    $('ap-title').textContent = titles
    $('ap-caption').textContent = `这 ${prob.muscles.length} 处和它有关，点一处单独看：`
    $('ap-link').href = resolveSafeInSiteEntryHref(prob.link, 'problem')
    $('ap-link').innerHTML = `看这一条的自查和练法 <span aria-hidden="true">→</span>`

    const ul = $('ap-muscles')
    // 三维还没上屏（静帧、省流量、降级）时没有逐个点亮的动画可看，直接全亮
    const startAllLit = instant || reducedMotion || IS_STILL || isFallbackMode || !modelReady
    litCardsInProblem = startAllLit ? new Set(prob.muscles) : new Set()

    ul.replaceChildren(
      ...prob.muscles.map((mid) => {
        const m = muscleMap[mid]
        const { label, compactShort } = parseMuscleDisplay(m)
        const li = document.createElement('li')
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.dataset.mid = mid
        btn.dataset.lit = String(startAllLit)
        btn.dataset.hover = 'false'
        btn.setAttribute('aria-pressed', 'false')
        btn.innerHTML = `<span class="ap-m-label"></span><span class="ap-m-short"></span>`
        btn.querySelector('.ap-m-label').textContent = label
        btn.querySelector('.ap-m-short').textContent = compactShort
        btn.addEventListener('mouseenter', () => setHoveredCard(mid))
        btn.addEventListener('mouseleave', () => setHoveredCard(null))
        btn.addEventListener('focus', () => setHoveredCard(mid))
        btn.addEventListener('blur', () => setHoveredCard(null))
        btn.addEventListener('click', () => {
          if (pickedCardId === mid) closePickedDetail(false)
          else selectSingleMuscle(mid, false)
        })
        li.appendChild(btn)
        return li
      }),
    )

    $('active-box').dataset.open = 'true'
    setInertState($('active-box'), false)
    snapPanelTransitionsIfInstant(instant)
    syncStageChromeAndUrl()
    if (focusWasInDrawer && !instant) {
      $('ap-reset')?.focus({ preventScroll: true })
    }
    announceSr(`已选困扰：${titles}，点亮 ${prob.muscles.length} 处关联结构`)

    if (!modelReady) return

    if (modelReady) {
      startPoseTransition(0.0, instant)
      focusProblemCamera(prob, instant)
      updateBucketTargets(instant)
    }

    if (!startAllLit) {
      if (manualClock) {
        staggerElapsed = 0
        staggerQueue = prob.muscles.map((mid, idx) => ({
          pid,
          mid,
          atSec: 0.12 + idx * 0.11,
          fired: false,
        }))
      } else {
        prob.muscles.forEach((mid, idx) => {
          const tId = setTimeout(() => {
            if (activeProblemId !== pid) return
            litCardsInProblem.add(mid)
            const rowBtn = ul.querySelector(`button[data-mid="${mid}"]`)
            if (rowBtn) {
              rowBtn.dataset.lit = 'true'
              rowBtn.dataset.flash = 'true'
              setTimeout(() => { if (rowBtn) rowBtn.dataset.flash = 'false' }, 220)
            }
            if (modelReady) updateBucketTargets(false)
          }, 120 + idx * 110)
          staggerTimers.push(tId)
        })
      }
    }
  }

  function snapPanelTransitionsIfInstant(instant) {
    if (!instant) return
    const ab = $('active-box')
    const ps = $('picked-detail-shell')
    if (ab) ab.style.transition = 'none'
    if (ps) ps.style.transition = 'none'
    if (ab) void ab.offsetHeight
    requestAnimationFrame(() => {
      if (ab) ab.style.transition = ''
      if (ps) ps.style.transition = ''
    })
  }

  function selectSingleMuscle(mid, instant = false) {
    const m = muscleMap[mid]
    if (!m) return
    const focusWasInDrawer = Boolean($('drawer-shell')?.contains(document.activeElement))
    if (drawerOpen) setDrawerOpen(false)

    if (activeProblemId && problemMap[activeProblemId]) {
      clearStaggerTimers()
      litCardsInProblem = new Set(problemMap[activeProblemId].muscles)
      for (const b of $('ap-muscles').querySelectorAll('button')) b.dataset.lit = 'true'
    }

    userMovedView = false
    activeRegionFocusId = null
    pickedCardId = mid
    hoveredCardId = null
    suppressHoverUntil = performance.now() + 260
    root.classList.add('has-picked-card')
    if (!activeProblemId) {
      root.classList.remove('has-active-problem')
    }
    syncSelectedProblemChipStates()

    const reg = regionMap[m.region]
    const { label, extraNote } = parseMuscleDisplay(m)

    if (activeProblemId) {
      root.querySelector('.ap-head').hidden = false
      $('ap-caption').hidden = false
      $('pd-close').textContent = '收起单看'
      $('ap-caption').textContent = '正在单看所选部位，再点或按 Esc 可回到全部点亮：'
      for (const b of $('ap-muscles').querySelectorAll('button')) {
        b.setAttribute('aria-pressed', String(b.dataset.mid === mid))
        b.dataset.hover = 'false'
      }
    } else {
      root.querySelector('.ap-head').hidden = true
      $('ap-kicker').textContent = ''
      $('ap-title').textContent = ''
      $('ap-caption').textContent = ''
      $('ap-caption').hidden = true
      $('pd-close').textContent = '回到全身'
      $('ap-muscles').replaceChildren()
      $('ap-actions').hidden = true
      $('active-box').dataset.open = 'true'
      setInertState($('active-box'), false)
    }

    if (window.innerWidth <= 820) {
      setMobileSheetMode('expanded', false)
    }

    $('pd-kicker').textContent = `${reg ? reg.zh : '部位'} · 肌群卡 ${m.id}`
    $('pd-name').textContent = label
    $('pd-note').textContent = extraNote || ''
    $('pd-link').href = resolveSafeInSiteEntryHref(m.link, 'muscle')

    const otherProbs = m.problems.filter((pid) => pid !== activeProblemId)
    const probsWrap = $('pd-probs')
    if (otherProbs.length === 0) {
      $('pd-prob-label').textContent = m.problems.length ? '关联问题：' : '说明：'
      const span = document.createElement('span')
      span.className = 'mc-empty'
      span.textContent = m.problems.length ? '当前正处于它关联的这个问题中。' : '目前暂未单列关联问题，可直接看这块肌肉的详细介绍。'
      probsWrap.replaceChildren(span)
    } else {
      $('pd-prob-label').textContent = activeProblemId ? '也和这些问题有关：' : '出现在这些问题里：'
      probsWrap.replaceChildren(
        ...otherProbs.map((pid) => {
          const p = problemMap[pid]
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.className = 'mc-prob-chip'
          btn.textContent = p ? shortProblemTitle(p) : pid
          btn.addEventListener('click', () => selectProblem(pid, false))
          return btn
        }),
      )
    }

    $('picked-detail-shell').dataset.open = 'true'
    setInertState($('picked-detail-shell'), false)
    snapPanelTransitionsIfInstant(instant)
    syncStageChromeAndUrl()
    if (focusWasInDrawer && !instant) {
      $('pd-close')?.focus({ preventScroll: true })
    }
    announceSr(`正在单看肌群：${label}`)

    if (!modelReady) return

    if (modelReady) {
      startPoseTransition(0.0, instant)
      focusPickedCardCamera(mid, instant)
      updateBucketTargets(instant)
      scheduleIdleRegionCheck(m.region)
    }
  }

  function closePickedDetail(instant = false) {
    if (!pickedCardId) return
    pickedCardId = null
    hoveredCardId = null
    root.classList.remove('has-picked-card')
    $('picked-detail-shell').dataset.open = 'false'
    setInertState($('picked-detail-shell'), true)
    syncSelectedProblemChipStates()

    if (!activeProblemId) {
      resetToFullBody(instant)
      return
    }

    const prob = problemMap[activeProblemId]
    $('ap-caption').textContent = `这 ${prob.muscles.length} 处和它有关，点一处单独看：`
    for (const b of $('ap-muscles').querySelectorAll('button')) {
      b.setAttribute('aria-pressed', 'false')
      b.dataset.hover = 'false'
    }
    if (window.innerWidth <= 820) {
      setMobileSheetMode('peek', false)
    }
    syncStageChromeAndUrl()
    announceSr(`已回到困扰：${shortProblemTitle(prob)}全部点亮视图`)

    if (modelReady) {
      startPoseTransition(0.0, instant)
      focusProblemCamera(prob, instant)
      updateBucketTargets(instant)
    }
  }

  function resetToFullBody(instant = false) {
    const wasNonDefault = Boolean(
      activeProblemId ||
      pickedCardId ||
      hoveredCardId ||
      activeRegionFocusId !== null ||
      userMovedView ||
      activeLayer !== 'superficial',
    )
    clearStaggerTimers()
    activeProblemId = null
    pickedCardId = null
    hoveredCardId = null
    activeRegionFocusId = null
    headClippedByCrop = false
    litCardsInProblem = new Set()
    userMovedView = false

    if (activeLayer !== 'superficial') {
      setLayer('superficial', instant, false)
    }

    root.classList.remove('has-active-problem', 'has-picked-card')
    $('active-box').dataset.open = 'false'
    setInertState($('active-box'), true)
    root.querySelector('.ap-head').hidden = false
    $('ap-caption').hidden = false
    $('ap-actions').hidden = false
    $('pd-close').textContent = '收起单看'
    $('picked-detail-shell').dataset.open = 'false'
    setInertState($('picked-detail-shell'), true)
    $('callout-layer').dataset.show = 'false'
    syncSelectedProblemChipStates()
    syncStageChromeAndUrl()

    if (wasNonDefault) {
      announceSr('已回到全身默认视图')
    }

    if (modelReady) {
      startPoseTransition(1.0, instant)
      updateBucketTargets(instant)
      frameVitruvianDefault(instant)
    }
  }

  function setLayer(layerMode, instant = false, announce = true) {
    if (!['superficial', 'deep', 'bone'].includes(layerMode)) return
    activeLayer = layerMode
    const buttons = [...$('layer-seg').querySelectorAll('button')]
    let activeIdx = 0
    let labelZh = '浅层肌'
    buttons.forEach((b, idx) => {
      const on = b.dataset.layer === layerMode
      b.setAttribute('aria-pressed', String(on))
      if (on) {
        activeIdx = idx
        labelZh = b.textContent
      }
    })
    const stepPx = window.innerWidth <= 820 ? 66 : 74
    $('seg-thumb').style.transform = `translateX(${activeIdx * stepPx}px)`
    syncStageChromeAndUrl({ replaceUrl: false })
    if (announce) announceSr(`已切换至${labelZh}层次`)
    if (modelReady) updateBucketTargets(instant)
  }

  // 底色跟页面深浅色走：VitePress 的开关改了 html.dark，组件把结果传进来
  function setTheme(mode, instant = false) {
    const nextStyle = mode === 'dark' ? 'dark' : 'paper'
    const changed = nextStyle !== stageStyle
    stageStyle = nextStyle
    root.dataset.stage = stageStyle
    applyStageLightingForStyle(stageStyle)
    syncStills()
    if (modelReady && changed) {
      updateBucketTargets(instant)
      requestFrame()
    }
  }

  function cancelAll3dAsyncWork() {
    cancelPendingFrame()
    if (posterHideTimer) {
      clearTimeout(posterHideTimer)
      posterHideTimer = null
    }
    if (prewarmTimerId) {
      clearTimeout(prewarmTimerId)
      prewarmTimerId = null
    }
    if (prewarmIdleId && window.cancelIdleCallback) {
      window.cancelIdleCallback(prewarmIdleId)
      prewarmIdleId = null
    }
    prewarmContinuation = null
    if (threeResizeHandler) {
      unlisten(window, 'resize', threeResizeHandler)
      threeResizeHandler = null
    }
    if (stageResizeObserver) {
      stageResizeObserver.disconnect()
      stageResizeObserver = null
    }
    if (stageIntersectionObserver) {
      stageIntersectionObserver.disconnect()
      stageIntersectionObserver = null
    }
    if (deferredStreamTimer) {
      clearTimeout(deferredStreamTimer)
      deferredStreamTimer = null
    }
    clearStaggerTimers()
    if (activeProblemId && problemMap[activeProblemId]) {
      litCardsInProblem = new Set(problemMap[activeProblemId].muscles)
      for (const b of $('ap-muscles').querySelectorAll('button')) {
        b.dataset.lit = 'true'
        b.dataset.flash = 'false'
      }
    }
    modelReady = false
    prewarmDone = false
    camFlight = null
    poseFlight = null
    mobileSpinVel = 0
    hoveredCardId = null
    activeRegionFocusId = null
    userMovedView = false
    headClippedByCrop = false
    lastCalloutKey = ''
    cachedCalloutW = 0
    cachedCalloutH = 0
    $('callout-layer').dataset.show = 'false'
    $('callout-name').textContent = ''
    $('callout-sub').textContent = ''
    $('load-track').dataset.active = 'false'
    $('load-hint').dataset.show = 'false'
    $('vitruvian-layer').dataset.show = 'false'
  }

  function snapActiveAnimationsToEnd() {
    mobileSpinVel = 0

    if (poseFlight) {
      const targetPoseT = poseFlight.toT
      poseFlight = null
      applyPoseMorph(targetPoseT)
    }

    if (camFlight && camera && controls) {
      const f = camFlight
      camFlight = null
      applySphericalPose(f.toAz, f.toEl, f.toDist, f.toTgt, f.toShiftX, f.toShiftY, f.toFov)
      controls.update()
      syncStageChromeAndUrl({ replaceUrl: false })
    }

    if (staggerTimers.length > 0 || staggerQueue.length > 0) {
      clearStaggerTimers()
      if (activeProblemId && problemMap[activeProblemId]) {
        litCardsInProblem = new Set(problemMap[activeProblemId].muscles)
        for (const b of $('ap-muscles').querySelectorAll('button')) {
          b.dataset.lit = 'true'
          b.dataset.flash = 'false'
        }
      }
    }

    if (posterHideTimer && modelReady && !isFallbackMode && !isDataErrorMode) {
      clearTimeout(posterHideTimer)
      posterHideTimer = null
      threeOnScreen = true
      syncStills()
    }

    if (modelReady && renderer && scene && camera) {
      updateBucketTargets(true)
      renderer.render(scene, camera)
      updateCalloutOverlay()
    }
  }

  // 降级和卸载共用：先解绑控件（它在 document 上挂了键盘监听），再释放渲染器和上下文、解码器，可重复调用
  // 解码器下载期间换页：dispose 之后，下载回来的初始化回调不再建 Blob URL 和 Worker
  let SafeDracoLoader = null
  function safeDracoLoaderClass() {
    if (SafeDracoLoader) return SafeDracoLoader
    SafeDracoLoader = class extends DRACOLoader {
      dispose() {
        this._disposed = true
        return super.dispose()
      }
      // 父类 preload 丢掉了 _initDecoder 的 Promise：取消时的拒绝在这里接住；真正的下载错误由解码链自己再取一次并上报
      preload() {
        this._initDecoder().catch(() => {})
        return this
      }
      _initDecoder() {
        if (this._disposed) return Promise.reject(new Error('draco loader disposed'))
        return super._initDecoder().then(() => {
          if (!this._disposed) return
          if (this.workerSourceURL) { URL.revokeObjectURL(this.workerSourceURL); this.workerSourceURL = '' }
          throw new Error('draco loader disposed')
        })
      }
    }
    return SafeDracoLoader
  }

  function release3dResources() {
    if (controls) {
      // 控件把 Ctrl 的按下 / 松开挂在 document 上；画布若已离开文档，它自己的 dispose 找不到原 document，这里按 document 直接摘掉
      try {
        document.removeEventListener('keydown', controls._interceptControlDown, { capture: true })
        document.removeEventListener('keyup', controls._interceptControlUp, { capture: true })
      } catch {}
    }
    try { controls?.dispose() } catch {}
    controls = null
    if (renderer) {
      const r = renderer
      renderer = null
      try { r.dispose() } catch {}
      try { if (!r.getContext().isContextLost()) r.forceContextLoss() } catch {}
    }
    try { dracoLoader?.dispose() } catch {}
    dracoLoader = null
    scene = null
    camera = null
  }

  function enterFallbackMode() {
    isFallbackMode = true
    isDataErrorMode = false
    cancelAll3dAsyncWork()
    release3dResources()

    const canvas = $('gl-canvas')
    canvas.classList.remove('is-ready')
    canvas.style.display = 'none'
    threeOnScreen = false
    hideThreeOptIn()
    root.dataset.mode = 'fallback'
    syncStageChromeAndUrl({ replaceUrl: false })
    window.__bodyMapOwner = root
    window.__bodyMap = buildStillApi()
    prefetchHotStills()
    root.dataset.ready = '1'
  }

  function enterDataErrorMode(err) {
    isDataErrorMode = true
    isFallbackMode = false
    cancelAll3dAsyncWork()
    bindUI()

    const errMsg = String(err?.message || err || 'pack_load_failed')
    const canvas = $('gl-canvas')
    canvas.classList.remove('is-ready')
    canvas.style.display = 'none'
    threeOnScreen = false
    hideThreeOptIn()
    $('fallback-box').hidden = false
    root.dataset.mode = 'error'
    root.dataset.ready = '0'
    syncStageChromeAndUrl({ replaceUrl: false })

    window.__bodyMapOwner = root
    window.__bodyMap = {
      ready: false,
      mode: 'error',
      error: errMsg,
      isPrewarmed: () => false,
      retry: () => retryBoot(),
      getState: () => ({
        mode: 'error',
        ready: false,
        error: errMsg,
        stageStyle,
      }),
      getRenderInfo: () => ({ calls: 0, triangles: 0 }),
    }
  }

  function retryBoot() {
    isDataErrorMode = false
    isFallbackMode = false
    threeRequested = false
    $('fallback-box').hidden = true
    $('gl-canvas').style.display = ''
    root.dataset.mode = 'loading'
    root.dataset.ready = '0'
    return boot().catch((err) => {
      console.error(err)
      if (!pack) enterDataErrorMode(err)
      else enterFallbackMode()
    })
  }

  function bindUI() {
    if (uiBound) return
    uiBound = true

    listen(document, 'visibilitychange', handleStageVisibilityChange)

    listen(motionQuery, 'change', (ev) => {
      const nextReduced = ev.matches || params.get('reducedMotion') === '1'
      const becameReduced = nextReduced && !reducedMotion
      reducedMotion = nextReduced
      root.classList.toggle('is-reduced-motion', reducedMotion)
      if (reducedMotion || becameReduced) {
        snapActiveAnimationsToEnd()
      }
    })

    $('retry-data-btn')?.addEventListener('click', () => {
      retryBoot()
    })

    $('ap-switch').addEventListener('click', () => {
      const nextOpen = !drawerOpen
      setDrawerOpen(nextOpen)
      if (nextOpen) {
        setTimeout(() => $('problem-search').focus(), 60)
      }
    })

    $('hot-row').addEventListener('scroll', syncHotRowScrollFade, { passive: true })
    listen(window, 'resize', syncHotRowScrollFade, { passive: true })

    // 手机端底卡与顶栏高度动态变化时（如上拉下拉底卡或展开收起抽屉），自动重调镜头保持被选结构完整处于可见区内
    if (window.ResizeObserver) {
      let lastSheetTop = 0
      let lastTopBarBottom = 0
      uiResizeObserver = new ResizeObserver(() => {
        if (!modelReady || window.innerWidth > 820 || userMovedView) return
        if (!activeProblemId && !pickedCardId) return
        const L = getStageLayoutRects()
        if (Math.abs(L.sheetTop - lastSheetTop) > 6 || Math.abs((L.topBarBottom || 0) - lastTopBarBottom) > 6) {
          lastSheetTop = L.sheetTop
          lastTopBarBottom = L.topBarBottom || 0
          if (pickedCardId) focusPickedCardCamera(pickedCardId, IS_STILL || reducedMotion)
          else if (activeProblemId) focusProblemCamera(problemMap[activeProblemId], IS_STILL || reducedMotion)
        }
      })
      uiResizeObserver.observe($('active-inner'))
      uiResizeObserver.observe($('problem-bar'))
    }

    let isImeComposing = false
    const searchInput = $('problem-search')
    searchInput.addEventListener('compositionstart', () => { isImeComposing = true })
    searchInput.addEventListener('compositionend', () => { isImeComposing = false })

    searchInput.addEventListener('input', (e) => {
      searchQuery = e.target.value
      $('clear-search').hidden = !searchQuery.length
      renderCategoryTabs()
      renderRegionChips()
      renderDrawerChips()
    })

    searchInput.addEventListener('keydown', (e) => {
      if (e.isComposing || isImeComposing || e.keyCode === 229) return
      if (e.key === 'Enter') {
        const { problems: pList, muscles: mList } = getFilteredDrawerItems()
        if (pList.length > 0) {
          e.preventDefault()
          selectProblem(pList[0].id, false)
        } else if (mList.length > 0) {
          e.preventDefault()
          activeProblemId = null
          litCardsInProblem = new Set()
          selectSingleMuscle(mList[0].id, false)
        }
      } else if (e.key === 'Escape' && searchQuery.length > 0) {
        e.preventDefault()
        e.stopPropagation()
        searchQuery = ''
        searchInput.value = ''
        $('clear-search').hidden = true
        renderCategoryTabs()
        renderRegionChips()
        renderDrawerChips()
      }
    })

    $('clear-search').addEventListener('click', () => {
      searchQuery = ''
      searchInput.value = ''
      $('clear-search').hidden = true
      renderCategoryTabs()
      renderRegionChips()
      renderDrawerChips()
      searchInput.focus()
    })

    $('ap-reset').addEventListener('click', () => resetToFullBody(false))
    $('pd-close').addEventListener('click', () => closePickedDetail(false))

    // 手机把手：仅在把手设置 touch-action:none 并捕获指针，支持慢滑/快滑展开与收起，保留内容区正常滚动，拖动结束后抑制合成 click
    const grabber = $('sheet-grabber')
    let grabberDrag = null
    let suppressGrabberClickUntil = 0

    grabber.addEventListener('pointerdown', (e) => {
      if (window.innerWidth > 820) return
      grabberDrag = {
        id: e.pointerId,
        startY: e.clientY,
        moved: false,
        toggled: false,
      }
      try { grabber.setPointerCapture(e.pointerId) } catch {}
    })

    grabber.addEventListener('pointermove', (e) => {
      if (!grabberDrag || e.pointerId !== grabberDrag.id || window.innerWidth > 820) return
      const dy = e.clientY - grabberDrag.startY
      if (Math.abs(dy) > 5) grabberDrag.moved = true
      if (!grabberDrag.toggled) {
        if (dy <= -18 && sheetMode === 'peek') {
          grabberDrag.toggled = true
          suppressGrabberClickUntil = performance.now() + 450
          setMobileSheetMode('expanded', true)
        } else if (dy >= 18 && sheetMode === 'expanded') {
          grabberDrag.toggled = true
          suppressGrabberClickUntil = performance.now() + 450
          setMobileSheetMode('peek', true)
        }
      }
    })

    const finishGrabberDrag = (e) => {
      if (!grabberDrag || (e && e.pointerId !== undefined && e.pointerId !== grabberDrag.id)) return
      if (grabberDrag.moved || grabberDrag.toggled) {
        suppressGrabberClickUntil = performance.now() + 450
      }
      try {
        if (grabber.hasPointerCapture?.(grabberDrag.id)) {
          grabber.releasePointerCapture(grabberDrag.id)
        }
      } catch {}
      grabberDrag = null
    }
    grabber.addEventListener('pointerup', finishGrabberDrag)
    grabber.addEventListener('pointercancel', finishGrabberDrag)

    grabber.addEventListener('click', (e) => {
      if (performance.now() < suppressGrabberClickUntil) {
        e.preventDefault()
        return
      }
      setMobileSheetMode(sheetMode === 'peek' ? 'expanded' : 'peek', true)
    })

    listen(window, 'keydown', (e) => {
      if (e.key === 'Escape') {
        // 站内搜索框、别处的输入框开着时，Esc 只归它们
        if (e.defaultPrevented || document.querySelector('.VPLocalSearchBox')) return
        const t = e.target
        if (t && t !== document.body && !root.contains(t) && t.closest?.('input, textarea, [role="dialog"]')) return
        if (pickedCardId) {
          e.preventDefault()
          closePickedDetail(false)
        } else if (drawerOpen) {
          e.preventDefault()
          setDrawerOpen(false)
          $('more-toggle')?.focus()
        } else if (activeProblemId || activeRegionFocusId !== null || userMovedView || activeLayer !== 'superficial') {
          e.preventDefault()
          resetToFullBody(false)
        }
      }
    })

    for (const b of $('layer-seg').querySelectorAll('button')) {
      b.addEventListener('click', () => setLayer(b.dataset.layer, false))
    }

    $('reset-view-btn').addEventListener('click', () => resetToFullBody(false))
  }

  async function fetchJsonWithTimeout(url, timeoutMs) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(new Error(`数据请求超时 (${timeoutMs}ms)`)), timeoutMs)
    try {
      const resp = await fetch(url, { signal: ctrl.signal })
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      return await resp.json()
    } finally {
      clearTimeout(timer)
    }
  }

  async function fetchBufferWithTimeout(url, timeoutMs) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(new Error(`资源请求超时 (${timeoutMs}ms)`)), timeoutMs)
    try {
      const resp = await fetch(url, { signal: ctrl.signal })
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      return await resp.arrayBuffer()
    } finally {
      clearTimeout(timer)
    }
  }

  async function fetchModelBufferWithProgress(url, expectedBytes, timeoutMs = REQ_TIMEOUT_GLB_MS) {
    const track = $('load-track')
    const bar = $('load-bar')
    if (!IS_STILL) {
      track.dataset.active = 'true'
      bar.style.transform = 'scaleX(0.06)'
    }
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(new Error(`主模型下载超时 (${timeoutMs}ms)`)), timeoutMs)
    try {
      const resp = await fetch(url, { signal: ctrl.signal })
      if (!resp.ok) throw new Error(`模型下载失败 (${resp.status})`)
      const total = Number(resp.headers.get('content-length')) || expectedBytes || 1097788
      if (!resp.body) {
        const buf = await resp.arrayBuffer()
        bar.style.transform = 'scaleX(1)'
        return buf
      }
      const reader = resp.body.getReader()
      const chunks = []
      let received = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(value)
        received += value.byteLength
        if (!IS_STILL) {
          const ratio = Math.min(0.95, Math.max(0.08, received / total))
          bar.style.transform = `scaleX(${ratio.toFixed(3)})`
        }
      }
      const out = new Uint8Array(received)
      let offset = 0
      for (const c of chunks) {
        out.set(c, offset)
        offset += c.byteLength
      }
      if (!IS_STILL) bar.style.transform = 'scaleX(1)'
      return out.buffer
    } finally {
      clearTimeout(timer)
    }
  }

  function attachVitruvianMorphTargets(gltfScene, morphBuf) {
    if (!morphBuf || morphBuf.byteLength < 16) return 0
    const dv = new DataView(morphBuf)
    const headerLen = dv.getUint32(0, true)
    const headerJson = JSON.parse(new TextDecoder().decode(new Uint8Array(morphBuf, 4, headerLen)))
    const payloadStart = 4 + headerLen
    const stepPos = headerJson.stepPos || 0.0008
    const stepNrm = headerJson.stepNrm || (1 / 44)
    const bMap = headerJson.buckets || {}
    let attached = 0

    gltfScene.traverse((o) => {
      if (!o.isMesh) return
      const bname = o.userData?.name || o.name
      const info = bMap[bname]
      if (!info) return
      const geo = o.geometry
      const pos0 = geo.attributes.position.array
      const nrm0 = geo.attributes.normal.array
      const cnt = info.count
      if (geo.attributes.position.count !== cnt) return

      const baseByte = payloadStart + info.offset
      const dp45 = new Int16Array(morphBuf, baseByte, cnt * 3)
      const dp90 = new Int16Array(morphBuf, baseByte + cnt * 6, cnt * 3)

      const pos45 = new Float32Array(cnt * 3)
      const pos90 = new Float32Array(cnt * 3)

      for (let ch = 0; ch < 3; ch++) {
        let acc45 = 0
        let acc90 = 0
        const chOff = ch * cnt
        for (let i = 0; i < cnt; i++) {
          acc45 += dp45[chOff + i]
          acc90 += dp90[chOff + i]
          const k = i * 3 + ch
          pos45[k] = pos0[k] + acc45 * stepPos
          pos90[k] = pos0[k] + acc90 * stepPos
        }
      }

      geo.morphAttributes.position = [
        new THREE.BufferAttribute(pos45, 3),
        new THREE.BufferAttribute(pos90, 3),
      ]

      if (info.hasNorm) {
        const dn90 = new Uint8Array(morphBuf, baseByte + cnt * 12, cnt * 3)
        const nrm45 = new Float32Array(cnt * 3)
        const nrm90 = new Float32Array(cnt * 3)

        for (let ch = 0; ch < 3; ch++) {
          let accN = 0
          const chOff = ch * cnt
          for (let i = 0; i < cnt; i++) {
            accN = (accN + dn90[chOff + i]) & 0xff
            const signed = (accN << 24) >> 24
            const k = i * 3 + ch
            nrm90[k] = nrm0[k] + signed * stepNrm
          }
        }
        for (let i = 0; i < cnt; i++) {
          const k = i * 3
          let nx = nrm90[k], ny = nrm90[k + 1], nz = nrm90[k + 2]
          const len90 = Math.hypot(nx, ny, nz) || 1
          nx /= len90; ny /= len90; nz /= len90
          nrm90[k] = nx; nrm90[k + 1] = ny; nrm90[k + 2] = nz

          let mx = nrm0[k] + nx, my = nrm0[k + 1] + ny, mz = nrm0[k + 2] + nz
          const len45 = Math.hypot(mx, my, mz) || 1
          nrm45[k] = mx / len45; nrm45[k + 1] = my / len45; nrm45[k + 2] = mz / len45
        }
        geo.morphAttributes.normal = [
          new THREE.BufferAttribute(nrm45, 3),
          new THREE.BufferAttribute(nrm90, 3),
        ]
      }

      geo.morphTargetsRelative = false
      o.updateMorphTargets()
      attached++
    })
    return attached
  }

  // GPU 离屏深度遮挡像素实测器：逐张核验当前点亮或单看肌群卡在可用视区内的真实无遮挡可见像素数，数学级拦截「深层肌被挡死」与「漏亮」
  let auditRt = null
  let auditMatBlock = null
  let auditMatTarget = null

  function auditCardVisibility() {
    if (!renderer || !scene || !camera || !modelReady) return {}
    const L = getStageLayoutRects()
    const rw = 320
    const rh = Math.max(160, Math.round((L.h / L.w) * rw))
    if (!auditRt || auditRt.width !== rw || auditRt.height !== rh) {
      if (auditRt) auditRt.dispose()
      auditRt = new THREE.WebGLRenderTarget(rw, rh, {
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        depthBuffer: true,
      })
    }

    const cardsToCheck = pickedCardId
      ? [pickedCardId]
      : (activeProblemId && problemMap[activeProblemId] ? problemMap[activeProblemId].muscles : [])
    if (!cardsToCheck.length) return {}

    const uMinX = Math.max(0, Math.floor((L.usableLeft / L.w) * rw))
    const uMaxX = Math.min(rw, Math.ceil((L.usableRight / L.w) * rw))
    // WebGL readPixels y=0 在底部，故屏幕顶部 usableTop 对应高 y，usableBottom 对应低 y
    const glMinY = Math.max(0, Math.floor(((L.h - L.usableBottom) / L.h) * rh))
    const glMaxY = Math.min(rh, Math.ceil(((L.h - L.usableTop) / L.h) * rh))

    const prevBg = scene.background
    const prevTarget = renderer.getRenderTarget()
    const prevClearCol = renderer.getClearColor(new THREE.Color())
    const prevClearAlpha = renderer.getClearAlpha()
    const saved = bucketEntries.map((b) => ({ b, vis: b.mesh.visible, mat: b.mesh.material }))
    const shadowVis = shadowPlane ? shadowPlane.visible : false
    if (shadowPlane) shadowPlane.visible = false
    scene.background = null

    const buf = new Uint8Array(rw * rh * 4)
    const out = {}

    try {
      renderer.setRenderTarget(auditRt)
      renderer.setClearColor(0x000000, 1)

      for (const cid of cardsToCheck) {
        for (const item of saved) {
          const b = item.b
          if (!item.vis) {
            b.mesh.visible = false
          } else if (b.card === cid && b.curOpacity >= 0.14) {
            b.mesh.visible = true
            b.mesh.material = auditMatTarget
          } else if (b.curOpacity >= 0.95) {
            // 仅不透明（curOpacity >= 0.95）的非目标网格参与深度遮挡；半透明天窗不挡死深层目标
            b.mesh.visible = true
            b.mesh.material = auditMatBlock
          } else {
            b.mesh.visible = false
          }
        }
        renderer.clear(true, true, true)
        renderer.render(scene, camera)
        renderer.readRenderTargetPixels(auditRt, 0, 0, rw, rh, buf)

        let pxCount = 0
        for (let y = glMinY; y < glMaxY; y++) {
          const rowOff = y * rw * 4
          for (let x = uMinX; x < uMaxX; x++) {
            if (buf[rowOff + x * 4] > 180) pxCount++
          }
        }
        out[cid] = pxCount
      }
    } finally {
      for (const item of saved) {
        item.b.mesh.visible = item.vis
        item.b.mesh.material = item.mat
      }
      if (shadowPlane) shadowPlane.visible = shadowVis
      scene.background = prevBg
      renderer.setClearColor(prevClearCol, prevClearAlpha)
      renderer.setRenderTarget(prevTarget)
      renderer.render(scene, camera)
    }
    return out
  }

  // 三维没上屏时（加载前、没有 WebGL、省流量）用静帧顶上：默认态是维特鲁威全身，
  // 选了困扰或肌群就换成离线导出的同一套点亮画面（tools/render-body-map-stills.mjs 生成）
  let stillSrc = ''
  let stillLoadedSrc = ''   // 已经下载好、正显示着的点亮图
  let stillLoadedKey = ''   // 它对应的条目（不含深浅色），换条目和换深浅色要分开处理
  function syncStills() {
    const img = $('still-img')
    if (!img) return
    const stillMode = !threeOnScreen
    let key = ''
    if (stillMode && !isDataErrorMode) {
      if (pickedCardId) key = `m-${pickedCardId}`
      else if (activeProblemId) key = `p-${activeProblemId}`
    }
    if (!stillMode || !key) {
      root.dataset.still = !stillMode ? 'none' : 'poster'
      // 回到全身后不留旧的点亮图，下次点别的条目时不会先闪出上一条
      stillLoadedSrc = ''
      stillLoadedKey = ''
      stillSrc = ''
      img.classList.remove('is-in')
      return
    }
    const src = asset(`stills/${key}-${stageStyle === 'dark' ? 'dark' : 'light'}.webp`)
    if (src === stillSrc) {
      root.dataset.still = stillLoadedSrc ? 'lit' : 'poster'
      return
    }
    stillSrc = src
    // 新的点亮图到之前：同一条只换深浅色就先留着旧图；换了条目先回全身图，免得新标题配着上一处的点亮图
    if (stillLoadedKey !== key) {
      stillLoadedSrc = ''
      stillLoadedKey = ''
      img.classList.remove('is-in')
      root.dataset.still = 'poster'
    }
    const show = () => {
      if (stillSrc !== src) return
      stillLoadedSrc = src
      stillLoadedKey = key
      root.dataset.still = 'lit'
      img.classList.add('is-in')
    }
    img.onload = show
    img.onerror = () => {
      if (stillSrc !== src) return
      // 下载失败：清掉这次的记录，重选同一项会重新请求；退回全身图
      stillSrc = ''
      stillLoadedSrc = ''
      stillLoadedKey = ''
      img.classList.remove('is-in')
      root.dataset.still = 'poster'
    }
    img.src = src
    if (img.complete && img.naturalWidth) show()
  }

  // 没有 WebGL 时，常被问到的 8 条的点亮静帧趁空先取好，点下去不用等
  function prefetchHotStills() {
    if (isDataSaverEnabled() || !pack) return
    const run = () => {
      if (destroyed) return
      const theme = stageStyle === 'dark' ? 'dark' : 'light'
      for (const a of $('hot-row').querySelectorAll('a.p-chip[data-pid]')) {
        const im = new Image()
        im.decoding = 'async'
        im.src = asset(`stills/p-${a.dataset.pid}-${theme}.webp`)
      }
    }
    if (window.requestIdleCallback) window.requestIdleCallback(run, { timeout: 3000 })
    else setTimeout(run, 1200)
  }

  // 静帧阶段（含没有 WebGL 的降级）给验收脚本用的句柄：三维相关的操作在这时是空操作
  function buildStillApi() {
    return {
      ready: true,
      mode: root.dataset.mode,
      isSoftwareGl: isFallbackMode,
      isPrewarmed: () => false,
      isDataSaver: () => isDataSaverEnabled(),
      validateEntryHref: (href, kind) => resolveSafeInSiteEntryHref(href, kind),
      getState: () => ({
        mode: root.dataset.mode,
        ready: true,
        stageStyle,
        reducedMotion,
        still: root.dataset.still,
        stillSrc: root.dataset.still === 'lit' ? stillLoadedSrc : '',
        poseT: +curPoseT.toFixed(3),
        activeProblemId,
        pickedCardId,
        hoveredCardId,
        activeRegionFocusId,
        activeLayer,
        sheetMode,
        drawerOpen,
        litCount: litCardsInProblem.size,
        loadedRegions: [],
        regionLoadErrors: { ...regionLoadErrors },
        vitruvianVisible: $('vitruvian-layer').dataset.show === 'true',
        calloutVisible: $('callout-layer').dataset.show === 'true',
        calloutText: $('callout-name').textContent,
        threeOptInVisible: !$('three-optin').hidden,
        camPos: null,
      }),
      selectProblem: (id, inst = false) => selectProblem(id, inst),
      selectSingleMuscle: (id, inst = false) => selectSingleMuscle(id, inst),
      closePickedDetail: (inst = false) => closePickedDetail(inst),
      resetToFullBody: (inst = false) => resetToFullBody(inst),
      setMobileSheetMode: (m) => setMobileSheetMode(m, false),
      setDrawerOpen: (on) => setDrawerOpen(on),
      setTheme: (m) => setTheme(m, true),
      startThree: () => boot3d(),
      getRenderInfo: () => ({ calls: 0, triangles: 0 }),
    }
  }

  async function boot() {
    const runId = ++bootRunId
    setTheme(stageStyle === 'dark' ? 'dark' : 'light', true)

    if (!pack) {
      try {
        pack = await fetchJsonWithTimeout(asset('data/pack.json'), REQ_TIMEOUT_PACK_MS)
      } catch (err) {
        if (runId !== bootRunId) return
        console.error('索引数据 pack.json 加载失败', err)
        enterDataErrorMode(err)
        return
      }
    }
    if (runId !== bootRunId) return

    muscleMap = Object.fromEntries(pack.muscles.map((m) => [m.id, m]))
    problemMap = Object.fromEntries(pack.problems.map((p) => [p.id, p]))
    regionMap = Object.fromEntries(pack.regions.map((r) => [r.id, r]))
    cardAnchors = pack.cardAnchors || {}
    vitMeta = pack.vitruvian || { ySole: 0.0067, yCrown: 1.6980, heightH: 1.6913, pubisRatio: 0.50, navelRatio: 0.605 }
    ySole = vitMeta.ySole
    yCrown = vitMeta.yCrown
    bodyHeight = vitMeta.heightH

    bindUI()
    renderHotAndAllChips()

    if (!initialQueryApplied) {
      initialQueryApplied = true
      if (INITIAL_QUERY.layer && ['superficial', 'deep', 'bone'].includes(INITIAL_QUERY.layer)) {
        setLayer(INITIAL_QUERY.layer, true, false)
      }
      const validInitProb = INITIAL_QUERY.prob && problemMap[INITIAL_QUERY.prob] ? INITIAL_QUERY.prob : null
      const validInitCard = INITIAL_QUERY.card && muscleMap[INITIAL_QUERY.card] ? INITIAL_QUERY.card : null
      if (validInitProb) {
        selectProblem(validInitProb, true)
      }
      if (validInitCard) {
        if (activeProblemId && !problemMap[activeProblemId].muscles.includes(validInitCard)) {
          activeProblemId = null
          litCardsInProblem = new Set()
        }
        selectSingleMuscle(validInitCard, true)
      }
      urlStateReady = true
      syncStageChromeAndUrl()
    }

    root.dataset.mode = 'still'
    root.dataset.ready = '1'
    window.__bodyMapOwner = root
    window.__bodyMap = buildStillApi()
    syncStills()

    // 三维怎么来，由系统按环境决定：没有 WebGL 停在静帧；省流量、减少动态效果也停在静帧，给读者一个自己开的按钮
    if (params.get('nogl') === '1' || !('WebGLRenderingContext' in window)) {
      enterFallbackMode()
      return
    }
    if (shouldWaitForOptIn()) {
      showThreeOptIn()
      return
    }
    if (IS_STILL || params.get('eager3d') === '1') return boot3d()
    scheduleIdle3d()
  }

  function shouldWaitForOptIn() {
    if (params.get('autoload3d') === '1') return false
    return isDataSaverEnabled() || reducedMotion
  }

  let idle3dId = null
  let idle3dTimer = null
  function scheduleIdle3d() {
    const go = () => {
      idle3dId = null
      idle3dTimer = null
      if (!destroyed) boot3d()
    }
    // 等页面自己的东西都到位、主线程空下来再拉三维包，首屏文字和静帧不被它挤
    const whenLoaded = () => {
      if (window.requestIdleCallback) idle3dId = window.requestIdleCallback(go, { timeout: 1800 })
      else idle3dTimer = setTimeout(go, 600)
    }
    if (document.readyState === 'complete') whenLoaded()
    else listen(window, 'load', whenLoaded, { once: true })
  }

  function showThreeOptIn() {
    const btn = $('three-optin')
    if (!btn) return
    btn.hidden = false
    btn.onclick = () => {
      hideThreeOptIn()
      boot3d()
    }
  }

  function hideThreeOptIn() {
    const btn = $('three-optin')
    if (btn) btn.hidden = true
  }

  function initThreeConsts() {
    if (PALETTE) return
    PALETTE = makePalette()
    EMISSIVE_NONE = new THREE.Color(0x000000)
    probeCam = new THREE.PerspectiveCamera(24, 1, 0.04, 22)
    raycaster = new THREE.Raycaster()
    ndc = new THREE.Vector2()
    auditMatBlock = new THREE.MeshBasicMaterial({ color: 0x000000 })
    auditMatTarget = new THREE.MeshBasicMaterial({ color: 0xffffff })
  }

  async function boot3d() {
    if (threeRequested || destroyed || isFallbackMode || isDataErrorMode) return
    threeRequested = true
    const runId = bootRunId
    const bootT0 = performance.now()
    try {
      await loadThreeModules()
    } catch (err) {
      console.warn('三维代码没有加载成功，停在静帧', err)
      threeRequested = false
      if (runId === bootRunId && !destroyed) showThreeOptIn()
      return
    }
    if (runId !== bootRunId || isFallbackMode || destroyed) return
    try {
      initThreeConsts()
      setupThree()
    } catch (err) {
      console.warn('WebGL 初始化不可用，切换静态降级态', err)
      enterFallbackMode()
      return
    }

    dracoLoader = new (safeDracoLoaderClass())().setDecoderPath(asset('draco/'))
    gltfLoader = new GLTFLoader().setDRACOLoader(dracoLoader)

    let gltf
    let morphBuf = null
    let downloadMs = 0
    let decodeMs = 0
    let attachedMorphCount = 0
    try {
      const dlT0 = performance.now()
      const morphPromise = pack.vitruvianMorph
        ? fetchBufferWithTimeout(asset(pack.vitruvianMorph), REQ_TIMEOUT_MORPH_MS).catch((err) => {
            morphLoadError = String(err?.message || err || 'morph_load_failed')
            return null
          })
        : Promise.resolve(null)
      const [arrayBuf, mBuf] = await Promise.all([
        fetchModelBufferWithProgress(asset(pack.model), pack.modelRawBytes, REQ_TIMEOUT_GLB_MS),
        morphPromise,
      ])
      if (runId !== bootRunId || isFallbackMode || destroyed) return
      morphBuf = mBuf
      downloadMs = Math.round(performance.now() - dlT0)

      const decT0 = performance.now()
      gltf = await gltfLoader.parseAsync(arrayBuf, asset('model/'))
      if (runId !== bootRunId || isFallbackMode || destroyed) return
      if (morphBuf) attachedMorphCount = attachVitruvianMorphTargets(gltf.scene, morphBuf)
      hasVitruvianMorph = attachedMorphCount > 0
      decodeMs = Math.round(performance.now() - decT0)
    } catch (err) {
      if (runId !== bootRunId || isFallbackMode || destroyed) return
      console.warn('模型加载或解码失败，退回静态降级态', err)
      enterFallbackMode()
      return
    } finally {
      $('load-track').dataset.active = 'false'
      $('load-hint').dataset.show = 'false'
    }

    bucketEntries.length = 0
    bucketByMesh.clear()
    morphBuckets.length = 0
    loadedRegions.clear()
    loadingRegions.clear()

    gltf.scene.traverse((o) => {
      if (!o.isMesh) return
      const bname = o.userData?.name || o.name
      o.name = bname
      const meta = pack.buckets[bname]
      if (!meta) {
        o.visible = false
        return
      }
      const [card, layer, region, kind, isOcc, side = 'b'] = meta
      const hasMorph = Boolean(o.geometry.morphAttributes?.position?.length)
      const { matOpaque, matTrans, uniforms } = createBucketMaterials(kind, layer, hasMorph)
      o.material = matOpaque
      const initCol = (kind === 'bone' || kind === 'occiput_bone')
        ? pal().boneDefault
        : ((kind === 'statue_face' || kind === 'statue_nape') ? pal().statueFace : (layer === 'deep' ? pal().muscleDeep : pal().muscleSup))

      const posAttr = o.geometry.attributes.position
      const restBox = new THREE.Box3().setFromBufferAttribute(posAttr)
      const samplePts = []
      if (posAttr && posAttr.count > 0) {
        let iMinX = 0, iMaxX = 0, iMinY = 0, iMaxY = 0, iMinZ = 0, iMaxZ = 0
        for (let i = 1; i < posAttr.count; i++) {
          const vx = posAttr.getX(i), vy = posAttr.getY(i), vz = posAttr.getZ(i)
          if (vx < posAttr.getX(iMinX)) iMinX = i
          if (vx > posAttr.getX(iMaxX)) iMaxX = i
          if (vy < posAttr.getY(iMinY)) iMinY = i
          if (vy > posAttr.getY(iMaxY)) iMaxY = i
          if (vz < posAttr.getZ(iMinZ)) iMinZ = i
          if (vz > posAttr.getZ(iMaxZ)) iMaxZ = i
        }
        const idxs = new Set([iMinX, iMaxX, iMinY, iMaxY, iMinZ, iMaxZ])
        const stride = Math.max(1, Math.floor(posAttr.count / 90))
        for (let i = 0; i < posAttr.count; i += stride) idxs.add(i)
        for (const idx of idxs) {
          samplePts.push(new THREE.Vector3(posAttr.getX(idx), posAttr.getY(idx), posAttr.getZ(idx)))
        }
      }
      if (hasMorph) {
        const vitBox = new THREE.Box3().setFromBufferAttribute(o.geometry.morphAttributes.position[1])
        o.geometry.boundingBox = restBox.clone().union(vitBox)
        o.geometry.boundingSphere = new THREE.Sphere()
        o.geometry.boundingBox.getBoundingSphere(o.geometry.boundingSphere)
      } else {
        o.geometry.boundingBox = restBox.clone()
        o.geometry.computeBoundingSphere()
      }

      const entry = {
        name: bname,
        mesh: o,
        lod0Geo: o.geometry,
        hiGeoActive: false,
        hasMorph,
        restBox,
        samplePts,
        card,
        layer,
        region,
        kind,
        isOcc: Boolean(isOcc),
        isCervicalBone: bname === 'B__cervical__bone__r1',
        side,
        matOpaque,
        matTrans,
        uniforms,
        curOpacity: 1,
        tgtOpacity: 1,
        fromOpacity: 1,
        curTint: initCol.clone(),
        tgtTint: initCol.clone(),
        fromTint: initCol.clone(),
        curEmissive: EMISSIVE_NONE.clone(),
        tgtEmissive: EMISSIVE_NONE.clone(),
        fromEmissive: EMISSIVE_NONE.clone(),
        curSculpt: (kind === 'bone' || kind === 'occiput_bone') ? 0.42 : ((kind === 'statue_face' || kind === 'statue_nape') ? 0.58 : 0.84),
        tgtSculpt: (kind === 'bone' || kind === 'occiput_bone') ? 0.42 : ((kind === 'statue_face' || kind === 'statue_nape') ? 0.58 : 0.84),
        fromSculpt: (kind === 'bone' || kind === 'occiput_bone') ? 0.42 : ((kind === 'statue_face' || kind === 'statue_nape') ? 0.58 : 0.84),
        curGhostRim: 0,
        tgtGhostRim: 0,
        fromGhostRim: 0,
        curCutaway: 0,
        tgtCutaway: 0,
        fromCutaway: 0,
        animDur: 0.16,
        animGrow: false,
        animElapsed: 1,
      }
      bucketEntries.push(entry)
      bucketByMesh.set(o, entry)
      if (hasMorph) morphBuckets.push(entry)
    })

    scene.add(gltf.scene)
    modelReady = true
    syncStageChromeAndUrl({ replaceUrl: false })

    // 模型就绪后严格按当前最新 UI 选择（pickedCardId -> activeProblemId -> activeRegionFocusId -> 默认全身）取景，绝不用旧 initCard 覆盖加载期间的新选择
    if (pickedCardId && muscleMap[pickedCardId]) {
      applyPoseMorph(0.0)
      if (activeProblemId && problemMap[activeProblemId]) {
        clearStaggerTimers()
        litCardsInProblem = new Set(problemMap[activeProblemId].muscles)
        for (const b of $('ap-muscles').querySelectorAll('button')) b.dataset.lit = 'true'
      }
      focusPickedCardCamera(pickedCardId, true)
      updateBucketTargets(true)
      if (INITIAL_QUERY.waitHi) {
        await streamRegionDetail(muscleMap[pickedCardId].region)
        if (runId !== bootRunId || isFallbackMode || destroyed) return
      } else {
        scheduleIdleRegionCheck(muscleMap[pickedCardId].region)
      }
    } else if (activeProblemId && problemMap[activeProblemId]) {
      applyPoseMorph(0.0)
      clearStaggerTimers()
      litCardsInProblem = new Set(problemMap[activeProblemId].muscles)
      for (const b of $('ap-muscles').querySelectorAll('button')) b.dataset.lit = 'true'
      focusProblemCamera(problemMap[activeProblemId], true)
      updateBucketTargets(true)
    } else if (activeRegionFocusId !== null && regionMap[activeRegionFocusId]) {
      applyPoseMorph(0.0)
      flyToRegion(activeRegionFocusId, true)
    } else {
      applyPoseMorph(hasVitruvianMorph ? 1.0 : 0.0)
      updateBucketTargets(true)
      frameVitruvianDefault(true)
    }

    // 先把着色器编好（支持并行编译的浏览器不卡主线程），第一帧就不会因为编译掉一大段
    try { await renderer.compileAsync(scene, camera) } catch {}
    if (runId !== bootRunId || isFallbackMode || destroyed) return
    const tFirstDraw0 = performance.now()
    stepSimulation(0.016)
    firstDrawCostMs = Math.round(performance.now() - tFirstDraw0)
    syncStageChromeAndUrl({ replaceUrl: false })

    const firstRenderTotalMs = Math.round(performance.now() - bootT0)
    const drawCalls = renderer.info.render.calls
    const triangles = renderer.info.render.triangles

    if (runId !== bootRunId || isFallbackMode || destroyed) return

    // 三维第一帧和静帧在同一个构图框里重合：画布淡入盖住静帧，淡入走完再撤掉静帧
    $('gl-canvas').classList.add('is-ready')
    // 三维能操作了，画布才进 Tab 顺序和读屏（静帧阶段键盘操作是空的）
    $('gl-canvas').tabIndex = 0
    $('gl-canvas').removeAttribute('aria-hidden')
    if (IS_STILL || reducedMotion) {
      threeOnScreen = true
      syncStills()
    } else {
      if (posterHideTimer) clearTimeout(posterHideTimer)
      posterHideTimer = setTimeout(() => {
        posterHideTimer = null
        if (isFallbackMode || isDataErrorMode || !modelReady) return
        threeOnScreen = true
        syncStills()
      }, 380)
    }

    scheduleIdleTransparentPrewarm()

    const measureFraming = () => {
      const shell = $('stage-shell')
      const sRect = shell.getBoundingClientRect()
      const L = getStageLayoutRects()
      const H = bodyHeight
      const navelR = vitMeta?.navelRatio || 0.605

      const pSole = projectCoronalPoint(0, ySole)
      const pCrown = projectCoronalPoint(0, yCrown)
      const pJaw = projectCoronalPoint(0, ySole + 0.878 * H)
      const armY = ySole + ((vitMeta?.shoulderRatio || 0.818) - 0.02) * H
      const pLeft = projectCoronalPoint(-H * 0.5, armY)
      const pRight = projectCoronalPoint(H * 0.5, armY)

      const humanH = pSole.y - pCrown.y
      const humanW = pRight.x - pLeft.x
      const circleR = navelR * humanH
      const circleCx = (pLeft.x + pRight.x) * 0.5
      const circleCy = pSole.y - navelR * humanH
      const circleTop = circleCy - circleR
      const circleBottom = circleCy + circleR
      const circleLeft = circleCx - circleR
      const circleRight = circleCx + circleR
      const rulerY = pSole.y + Math.max(8, humanH * 0.017)

      // 额外测量真机屏幕上的头顶与下颌投影点（供点亮态脏裁切检测）
      const crown3 = new THREE.Vector3(0, yCrown, 0).project(camera)
      const jaw3 = new THREE.Vector3(0, ySole + 0.878 * H, 0).project(camera)
      const crownScreenY = (-crown3.y * 0.5 + 0.5) * L.h
      const jawScreenY = (-jaw3.y * 0.5 + 0.5) * L.h

      let litBounds = null
      if (activeProblemId && problemMap[activeProblemId]) {
        const prob = problemMap[activeProblemId]
        const fPts = collectProblemFramingPoints(prob)
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
        const tmp = new THREE.Vector3()
        for (const p of fPts) {
          tmp.copy(p).project(camera)
          const px = (tmp.x * 0.5 + 0.5) * L.w
          const py = (-tmp.y * 0.5 + 0.5) * L.h
          if (px < minX) minX = px
          if (px > maxX) maxX = px
          if (py < minY) minY = py
          if (py > maxY) maxY = py
        }
        if (minX < Infinity) {
          litBounds = {
            minX: +minX.toFixed(1),
            maxX: +maxX.toFixed(1),
            minY: +minY.toFixed(1),
            maxY: +maxY.toFixed(1),
            widthPx: +(maxX - minX).toFixed(1),
            heightPx: +(maxY - minY).toFixed(1),
            centerX: +((minX + maxX) * 0.5).toFixed(1),
            centerY: +((minY + maxY) * 0.5).toFixed(1),
            widthRatioOfUsablePct: +(((maxX - minX) / L.usableW) * 100).toFixed(1),
            heightRatioOfUsablePct: +(((maxY - minY) / L.usableH) * 100).toFixed(1),
            clearOfTopPx: +(minY - L.usableTop).toFixed(1),
            clearOfSheetPx: +(L.usableBottom - maxY).toFixed(1),
            clearOfPanelPx: +(minX - (L.isMobile ? 0 : L.panelRight)).toFixed(1),
            clearOfRightPx: +(L.w - maxX).toFixed(1),
          }
        }
      }

      let pickedBounds = null
      if (pickedCardId) {
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
        const tmp = new THREE.Vector3()
        for (const b of bucketEntries) {
          if (b.card !== pickedCardId || !b.samplePts) continue
          for (const p of b.samplePts) {
            tmp.copy(p).project(camera)
            const px = (tmp.x * 0.5 + 0.5) * L.w
            const py = (-tmp.y * 0.5 + 0.5) * L.h
            if (px < minX) minX = px
            if (px > maxX) maxX = px
            if (py < minY) minY = py
            if (py > maxY) maxY = py
          }
        }
        const pillRect = $('callout-pill').getBoundingClientRect()
        const cLeft = pillRect.left - sRect.left
        const cRight = pillRect.right - sRect.left
        const cTop = pillRect.top - sRect.top
        const cBottom = pillRect.bottom - sRect.top
        const calloutOverlapArea = rectOverlapArea(cLeft, cTop, cRight, cBottom, minX, minY, maxX, maxY)
        const shortSide = Math.min(L.usableW, L.usableH)
        const majorSpan = Math.max(maxX - minX, maxY - minY)
        pickedBounds = {
          minX: +minX.toFixed(1),
          maxX: +maxX.toFixed(1),
          minY: +minY.toFixed(1),
          maxY: +maxY.toFixed(1),
          widthPx: +(maxX - minX).toFixed(1),
          heightPx: +(maxY - minY).toFixed(1),
          shortSidePx: +shortSide.toFixed(1),
          heightRatioOfShortSidePct: +(((maxY - minY) / shortSide) * 100).toFixed(1),
          majorRatioOfShortSidePct: +((majorSpan / shortSide) * 100).toFixed(1),
          clearOfTopPx: +(minY - L.usableTop).toFixed(1),
          clearOfPanelPx: +(minX - (L.isMobile ? 0 : L.panelRight)).toFixed(1),
          clearOfSheetPx: +(L.usableBottom - maxY).toFixed(1),
          realClearOfSheetPx: L.isMobile ? +(L.sheetTop - maxY).toFixed(1) : +(L.usableBottom - maxY).toFixed(1),
          calloutLeftRelStage: +cLeft.toFixed(1),
          calloutRightRelStage: +cRight.toFixed(1),
          calloutTopRelStage: +cTop.toFixed(1),
          calloutBottomRelStage: +cBottom.toFixed(1),
          calloutClearOfPanelPx: +(cLeft - (L.isMobile ? 0 : L.panelRight)).toFixed(1),
          calloutInsideRightPx: +(L.w - cRight).toFixed(1),
          calloutClearOfSheetPx: L.isMobile ? +(L.sheetTop - cBottom).toFixed(1) : +(L.usableBottom - cBottom).toFixed(1),
          calloutOverlapMusclePx2: +calloutOverlapArea.toFixed(1),
        }
      }

      const statueFaceBucket = bucketEntries.find((b) => b.kind === 'statue_face')
      let mobileGaps = null
      if (L.isMobile && !activeProblemId && !pickedCardId) {
        const hbRect = $('hud-bottom').getBoundingClientRect()
        const pbRect = $('problem-bar').getBoundingClientRect()
        const hbBot = hbRect.bottom - sRect.top
        const pbTop = pbRect.top - sRect.top
        mobileGaps = {
          gapTitleToCircleTopPx: +(circleTop - L.heroBottom).toFixed(1),
          gapRulerToLayerBarPx: +(L.hudBottomTop - rulerY).toFixed(1),
          gapLayerBarToPillsPx: +(pbTop - hbBot).toFixed(1),
        }
      }

      return {
        stageW: L.w,
        stageH: L.h,
        isMobile: L.isMobile,
        panelLeftPx: L.isMobile ? null : +L.panelLeft.toFixed(1),
        panelRightPx: L.isMobile ? null : +L.panelRight.toFixed(1),
        usableLeftPx: +L.usableLeft.toFixed(1),
        usableRightPx: +L.usableRight.toFixed(1),
        usableTopPx: +L.usableTop.toFixed(1),
        usableBottomPx: +L.usableBottom.toFixed(1),
        usableW: +L.usableW.toFixed(1),
        usableH: +L.usableH.toFixed(1),
        usableCenterX: +(L.usableLeft + L.usableW * 0.5).toFixed(1),
        usableCenterY: +(L.usableTop + L.usableH * 0.5).toFixed(1),
        humanHeightPx: +humanH.toFixed(1),
        humanHeightOfStagePct: +((humanH / L.h) * 100).toFixed(1),
        humanWidthPx: +humanW.toFixed(1),
        humanWidthOfStagePct: +((humanW / L.w) * 100).toFixed(1),
        headHeightOfBodyPct: +(((pJaw.y - pCrown.y) / Math.max(1, humanH)) * 100).toFixed(2),
        mobileGaps,
        circleDiamPx: +(circleR * 2).toFixed(1),
        circleMarginTopPx: +circleTop.toFixed(1),
        circleMarginBottomPx: +(L.h - circleBottom).toFixed(1),
        circleGapFromPanelPx: L.isMobile ? null : +(circleLeft - L.panelRight).toFixed(1),
        circleMarginRightPx: +(L.w - circleRight).toFixed(1),
        circleMarginTopPct: +((circleTop / L.h) * 100).toFixed(2),
        circleMarginBottomPct: +(((L.h - circleBottom) / L.h) * 100).toFixed(2),
        circleGapFromPanelPct: L.isMobile ? null : +(((circleLeft - L.panelRight) / L.h) * 100).toFixed(2),
        circleMarginRightPct: +(((L.w - circleRight) / L.h) * 100).toFixed(2),
        crownScreenY: +crownScreenY.toFixed(1),
        jawScreenY: +jawScreenY.toFixed(1),
        headClippedByCrop,
        statueFaceVisible: Boolean(statueFaceBucket?.mesh?.visible),
        statueFaceOpacity: statueFaceBucket ? +statueFaceBucket.curOpacity.toFixed(3) : 0,
        loadedRegions: [...loadedRegions],
        litBounds,
        pickedBounds,
      }
    }

    root.dataset.mode = '3d'
    window.__bodyMapOwner = root
    window.__bodyMap = {
      ready: true,
      mode: '3d',
      isSoftwareGl,
      isPrewarmed: () => prewarmDone,
      isDataSaver: () => isDataSaverEnabled(),
      validateEntryHref: (href, kind) => resolveSafeInSiteEntryHref(href, kind),
      measureFraming,
      auditCardVisibility,
      getState: () => ({
        mode: root.dataset.mode,
        ready: true,
        stageStyle,
        reducedMotion,
        still: root.dataset.still,
        threeOnScreen,
        threeOptInVisible: !$('three-optin').hidden,
        fov: camera ? +camera.fov.toFixed(3) : null,
        pixelRatio: renderer ? +renderer.getPixelRatio().toFixed(3) : null,
        firstDrawCostMs,
        poseT: +curPoseT.toFixed(3),
        activeProblemId,
        pickedCardId,
        hoveredCardId,
        activeRegionFocusId,
        activeLayer,
        sheetMode,
        drawerOpen,
        litCount: litCardsInProblem.size,
        loadedRegions: [...loadedRegions],
        loadingRegions: [...loadingRegions.keys()],
        regionLoadErrors: { ...regionLoadErrors },
        morphLoadError,
        vitruvianVisible: $('vitruvian-layer').dataset.show === 'true',
        calloutVisible: $('callout-layer').dataset.show === 'true',
        calloutText: $('callout-name').textContent,
        camPos: camera ? camera.position.toArray().map((v) => +v.toFixed(3)) : null,
      }),
      metrics: {
        downloadMs,
        decodeMs,
        firstRenderTotalMs,
        drawCalls,
        triangles,
        bucketCount: bucketEntries.length,
      },
      selectProblem: (id, inst = false) => selectProblem(id, inst),
      selectSingleMuscle: (id, inst = false) => selectSingleMuscle(id, inst),
      flyToRegion: (id, inst = false) => flyToRegion(id, inst),
      closePickedDetail: (inst = false) => closePickedDetail(inst),
      resetToFullBody: (inst = false) => resetToFullBody(inst),
      setHoveredCard: (id) => setHoveredCard(id),
      setLayer: (m, inst = false) => setLayer(m, inst),
      setMobileSheetMode: (m) => setMobileSheetMode(m, true),
      setDrawerOpen: (on) => setDrawerOpen(on),
      setTheme: (m) => setTheme(m, false),
      streamRegionDetail: (id) => streamRegionDetail(id),
      rotateAzimuthBy: (rad) => {
        if (!renderer || !scene || !camera) return
        rotateAzimuthBy(rad)
        renderer.render(scene, camera)
        updateCalloutOverlay()
      },
      moveDemoCursor: (x, y, down = false, show = true) => {
        const el = $('demo-cursor')
        el.hidden = !show
        if (show) {
          el.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0) scale(${down ? 0.76 : 1})`
          el.dataset.down = String(down)
        }
      },
      stepClock: (dtMs) => stepSimulation(dtMs / 1000),
      getRenderInfo: () => ({
        calls: renderer ? renderer.info.render.calls : 0,
        triangles: renderer ? renderer.info.render.triangles : 0,
      }),
      captureCanvasWebp: (q = 0.80) => $('gl-canvas').toDataURL('image/webp', q),
      // 条目页定位图专用（只在 ?still=1 出图时用）：保持当前点亮状态，手臂放下，全身正面或背面居中
      locatorView: (side = 'front') => {
        if (!IS_STILL || !renderer || !camera || !modelReady) return false
        applyPoseMorph(0)
        if (headClippedByCrop) { headClippedByCrop = false; updateBucketTargets(true) }
        const shell = $('stage-shell')
        const aspect = shell.clientWidth / shell.clientHeight
        const H = yCrown - (vitMeta?.ySole ?? 0)
        const halfFov = THREE.MathUtils.degToRad(LIT_FOV) / 2
        const ySole0 = vitMeta?.ySole ?? 0
        let dist = (H * 1.06 / 2) / Math.tan(halfFov)
        let target = new THREE.Vector3(0, ySole0 + H / 2, 0)
        let az = side === 'back' ? Math.PI : 0
        let el = 0
        if (side === 'side') az = Math.PI / 2
        if (side === 'sole') {
          // 从脚底下往上看两只脚：裁出来的竖条约 0.4 倍画布高，两脚并排约 0.4 米宽
          az = 0
          el = -1.50
          target = new THREE.Vector3(0, ySole0 + 0.04, 0.03)
          dist = 0.36 / (0.40 * 2 * Math.tan(halfFov))
        }
        if (shadowPlane) shadowPlane.visible = side !== 'sole'
        // 脚底视角：远裁切面只留到脚背上方一点，小腿和身体不透出来
        if (locatorFarBackup === null) locatorFarBackup = camera.far
        camera.far = side === 'sole' ? dist + 0.14 : locatorFarBackup
        camFlight = null
        applySphericalPose(az, el, dist, target, 0, 0, LIT_FOV)
        camera.updateProjectionMatrix()
        controls.update()
        stepSimulation(0.016)
        renderer.render(scene, camera)
        return { aspect, H: +H.toFixed(4) }
      },
    }
    root.dataset.ready = '1'
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    bootRunId++
    if (idle3dId && window.cancelIdleCallback) window.cancelIdleCallback(idle3dId)
    if (idle3dTimer) clearTimeout(idle3dTimer)
    if (srAnnounceTimer) clearTimeout(srAnnounceTimer)
    cancelAll3dAsyncWork()
    uiResizeObserver?.disconnect()
    for (const [target, type, fn, opts] of listeners.splice(0)) target.removeEventListener(type, fn, opts)
    release3dResources()
    // 只清自己挂上去的调试句柄，不误删新挂载实例的
    if (window.__bodyMapOwner === root) {
      delete window.__bodyMap
      delete window.__bodyMapOwner
    }
  }

  boot().catch((err) => {
    console.error(err)
    if (destroyed) return
    if (!pack) enterDataErrorMode(err)
    else enterFallbackMode()
  })

  return {
    setTheme: (mode) => setTheme(mode, false),
    startThree: () => boot3d(),
    destroy,
  }
}
