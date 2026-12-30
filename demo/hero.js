/**
 * 首页 Hero 白膜直渲染（不经 iframe、不加载 MapLibre / 完整 demo）。
 *
 * 直接复用 S3MViewer —— 与旧版嵌入页（S3MLayer → S3MViewer）同一条渲染管线：
 * 同一个白膜样式 + 固定光照 + 等宽棱线装饰 + 增量 LOD + 高度范围 uniform。
 * 这样首页白膜的观感不是「另写一套凑合」，而是与演示页白膜逐项同源。
 * 只有首页会动态加载这份脚本，文档其余页零开销。
 */
const SDK_URL = new URL(
  '../packages/s3m-three/dist/browser/s3m-three.iife.js',
  import.meta.url,
).href;

let sdkPromise = null;
/** 自己确保 s3m-three 浏览器包已加载：不依赖宿主页面先跑哪版 chunk（防止缓存错配时 S3M 未定义） */
function loadSdk() {
  if (globalThis.S3M && globalThis.THREE) return Promise.resolve();
  if (!sdkPromise) {
    sdkPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = SDK_URL;
      script.async = true;
      script.dataset.heroSdk = '1';
      script.addEventListener('load', () => {
        if (globalThis.S3M && globalThis.THREE) resolve();
        else reject(new Error('s3m-three 浏览器包加载后未暴露 S3M/THREE'));
      }, { once: true });
      script.addEventListener('error', () => reject(new Error(`加载失败：${SDK_URL}`)), { once: true });
      document.head.appendChild(script);
    }).catch((err) => {
      sdkPromise = null;
      throw err;
    });
  }
  return sdkPromise;
}

async function initWhiteModel(options) {
  await loadSdk();
  const THREE = globalThis.THREE;
  const { S3MViewer, STYLE } = globalThis.S3M;
  const { canvas, container, configUrl } = options;

  if (!canvas || !container) throw new Error('hero: 缺少 canvas/container');

  const gl = canvas.getContext('webgl2', {
    antialias: true,
    alpha: true,
    premultipliedAlpha: true,
    powerPreference: 'high-performance',
  });
  if (!gl) throw new Error('hero: WebGL2 不可用');

  const camera = new THREE.PerspectiveCamera(42, 1, 1, 60000);
  camera.up.set(0, 0, 1); // 场景坐标系是 ENU（z 朝上），不再额外旋根节点

  // 白膜：单色 + 柔和固定日光（不做顶/侧分色、不画棱线）
  const viewer = new S3MViewer({
    configUrl,
    useWorker: false,
    maxTiles: 32,
    maxConcurrent: 4,
    compressAttributes: true,
    cullRefine: true,
    lodTransition: 'incremental',
    lodPixelRatioCap: 2,
    // 单栋 7 块 v3.0 树：小画布里默认阈值会停在 LOD3 粗模（近看像缺墙）
    lodRangeScale: 0.25,
    prewarmShading: false,
    style: {
      mode: STYLE.WHITE,
      colorA: '#f8f9fb',
      colorB: '#c9d7ee',
      edges: false,
      fadeIn: 200,
      dimOthers: false,
    },
    light: {
      mode: 'fixed',
      mainIntensity: 1.35,
      ambientIntensity: 1.55,
      mainColor: '#ffffff',
      ambientColor: '#ffffff',
      hemisphereIntensity: 0.55,
      hemisphereColor: '#ffffff',
      hemisphereGroundColor: '#e2e5ea',
      altitude: 48,
      azimuth: 138,
    },
    onReady: () => options.onReady?.(),
    onError: (e) => console.warn('[hero-white-model]', e),
  });
  viewer.mount(canvas, gl);

  const renderer = viewer.renderer;
  renderer.setClearColor(0x000000, 0);

  /* ---------------------------------------------------------------- 主题 */

  const isDark = () => document.documentElement.classList.contains('dark');
  const syncTheme = () => {
    const dark = isDark();
    viewer.setStyle({
      colorA: dark ? '#eef2f8' : '#f8f9fb',
      colorB: dark ? '#6f8ec2' : '#c9d7ee',
    });
    viewer.setLight(
      dark
        ? { mode: 'fixed', mainIntensity: 1.45, ambientIntensity: 1.5, mainColor: '#f7f9fd', ambientColor: '#c8d0dc', hemisphereIntensity: 0.55, hemisphereColor: '#f2f5fa', hemisphereGroundColor: '#6c7788', altitude: 48, azimuth: 138 }
        : { mode: 'fixed', mainIntensity: 1.35, ambientIntensity: 1.55, mainColor: '#ffffff', ambientColor: '#ffffff', hemisphereIntensity: 0.55, hemisphereColor: '#ffffff', hemisphereGroundColor: '#e2e5ea', altitude: 48, azimuth: 138 },
    );
  };
  syncTheme();

  const themeObserver = new MutationObserver(syncTheme);
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

  /* ---------------------------------------------------------------- 轨道相机（ENU z 朝上） */

  const target = new THREE.Vector3(-40, 131.6, 110);
  const baseAzim = (54 * Math.PI) / 180;
  const baseElev = (31 * Math.PI) / 180;
  let dist = 560;
  let azim = baseAzim;
  let elev = baseElev;
  let userMoved = false;
  let dragging = 0;
  let autoRotate = true;
  const AUTO_SPEED = 0.16; // 弧度/秒，约 39s 一圈

  const applyOrbit = () => {
    elev = Math.min(1.45, Math.max(0.12, elev));
    dist = Math.min(40000, Math.max(20, dist));
    const ce = Math.cos(elev);
    camera.position
      .set(Math.cos(azim) * ce, Math.sin(azim) * ce, Math.sin(elev))
      .multiplyScalar(dist)
      .add(target);
    camera.lookAt(target);
    camera.updateMatrixWorld(true);
  };
  applyOrbit();

  /** 用可见瓦片实际包围盒算相机中心与距离：任何视口比例下四角都留边，不裁缺角 */
  const measureFit = () => {
    const box = new THREE.Box3();
    for (const entry of viewer.datasets.values()) {
      if (!entry.visible || !entry.root) continue;
      entry.root.updateWorldMatrix(true, true);
      box.expandByObject(entry.root);
    }
    if (box.isEmpty()) return null;
    const center = box.getCenter(new THREE.Vector3());
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const vHalf = THREE.MathUtils.degToRad(camera.fov) / 2;
    const hHalf = Math.atan(Math.tan(vHalf) * Math.max(camera.aspect, 0.1));
    const half = Math.min(vHalf, hHalf);
    return { center, dist: (sphere.radius / Math.sin(half)) * 1.07 };
  };

  const fitToContent = () => {
    const fit = measureFit();
    if (!fit) return false;
    target.copy(fit.center);
    dist = fit.dist;
    applyOrbit();
    return true;
  };

  /** 镜头缓动：重置视角时从当前姿态平滑回到默认视角（约 650ms） */
  let tween = null;
  const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

  const resetView = () => {
    userMoved = false;
    const fit = measureFit();
    const endTarget = fit ? fit.center : new THREE.Vector3(-40, 131.6, 110);
    const endDist = fit ? fit.dist : 560;
    // 走最短角度路径，避免累计自转后重置时倒转多圈
    let delta = (baseAzim - azim) % (Math.PI * 2);
    if (delta > Math.PI) delta -= Math.PI * 2;
    if (delta < -Math.PI) delta += Math.PI * 2;
    tween = {
      start: performance.now(),
      duration: 650,
      fromAzim: azim,
      toAzim: azim + delta,
      fromElev: elev,
      toElev: baseElev,
      fromDist: dist,
      toDist: endDist,
      fromTarget: target.clone(),
      toTarget: endTarget,
    };
  };

  /* ---------------------------------------------------------------- 指针交互 */

  const pointers = new Map();
  let pinch = 0;
  let pinchDist = 0;

  const onContextMenu = (e) => e.preventDefault();
  const onPointerDown = (e) => {
    canvas.setPointerCapture?.(e.pointerId);
    dragging++;
    autoRotate = true; // 松手后继续绕中心轴自转
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, pan: e.button === 2 || e.shiftKey });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
      pinch = 0;
    }
  };
  const onPointerMove = (e) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const dx = e.clientX - prev.x;
    const dy = e.clientY - prev.y;
    prev.x = e.clientX;
    prev.y = e.clientY;
    userMoved = true;
    tween = null;

    if (pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinchDist > 0 && d > 0) {
        dist *= pinchDist / d;
        pinchDist = d;
        applyOrbit();
      }
      pinch++;
      return;
    }

    if (prev.pan) {
      camera.updateMatrixWorld(true);
      const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
      const up = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
      const k = dist * 0.0016;
      target.addScaledVector(right, -dx * k).addScaledVector(up, dy * k);
    } else {
      azim -= dx * 0.005;
      elev += dy * 0.005;
    }
    applyOrbit();
  };
  const onPointerUp = (e) => {
    pointers.delete(e.pointerId);
    dragging = Math.max(0, dragging - 1);
    if (pointers.size < 2) pinch = 0;
    try {
      canvas.releasePointerCapture?.(e.pointerId);
    } catch {
      /* 已释放 */
    }
  };
  const onWheel = (e) => {
    e.preventDefault();
    userMoved = true;
    tween = null;
    dist *= Math.exp(e.deltaY * 0.0012);
    applyOrbit();
  };

  canvas.addEventListener('contextmenu', onContextMenu);
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  canvas.addEventListener('wheel', onWheel, { passive: false });

  /* ---------------------------------------------------------------- 尺寸 */

  const resize = () => {
    const w = Math.max(1, container.clientWidth || 1);
    const h = Math.max(1, container.clientHeight || 1);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    if (!userMoved) {
      if (!fitToContent()) applyOrbit();
    } else {
      applyOrbit();
    }
  };
  resize();
  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(container);

  /* ---------------------------------------------------------------- 主循环 */

  let disposed = false;
  let readyNotified = false;
  let raf = 0;
  let lastTiles = -1;
  let lastFrame = performance.now();
  const mvp = new THREE.Matrix4();
  const enuWorld = new THREE.Matrix4();
  const invEnu = new THREE.Matrix4();
  const pv = new THREE.Matrix4();

  const tick = (now = performance.now()) => {
    if (disposed) return;
    raf = requestAnimationFrame(tick);
    const dt = Math.min(0.05, Math.max(0, (now - lastFrame) / 1000));
    lastFrame = now;

    const glNow = viewer.renderer?.getContext?.();
    if (!glNow || glNow.isContextLost?.()) return;

    const stats = viewer.stats;
    if (!readyNotified && stats.tiles > 0) {
      readyNotified = true;
      options.onReady?.();
    }

    // 瓦片细化会略微改变包围盒：未交互时持续贴合，保证缺角不再出现
    if (!userMoved && stats.tiles !== lastTiles) {
      lastTiles = stats.tiles;
      fitToContent();
    }
    if (tween) {
      const t = Math.min(1, (now - tween.start) / tween.duration);
      const k = easeInOutCubic(t);
      azim = tween.fromAzim + (tween.toAzim - tween.fromAzim) * k;
      elev = tween.fromElev + (tween.toElev - tween.fromElev) * k;
      dist = tween.fromDist + (tween.toDist - tween.fromDist) * k;
      target.lerpVectors(tween.fromTarget, tween.toTarget, k);
      applyOrbit();
      if (t >= 1) tween = null;
    } else if (autoRotate && dragging === 0) {
      // 绕模型中心竖直轴匀速自转；拖拽时暂停，松手继续
      azim += AUTO_SPEED * dt;
      applyOrbit();
    }

    const anchor = viewer.sceneAnchor;
    const scene = viewer.scene;
    if (!anchor || !scene) {
      renderer.clear(true, true, true);
      return;
    }

    renderer.setViewport(0, 0, canvas.width, canvas.height);
    renderer.clear(true, true, true);

    // 模板：clip = hostMVP(mercator→clip) · ENU→mercator · v_enu
    // 这里反推 hostMVP = P · V_enu · (ENU→mercator)⁻¹
    const sE = anchor.meterInMercatorEast ?? anchor.meterInMercator;
    const sN = anchor.meterInMercatorNorth ?? anchor.meterInMercator;
    const sU = anchor.meterInMercatorUp ?? sE;
    enuWorld.set(
      sE, 0, 0, anchor.x,
      0, -sN, 0, anchor.y,
      0, 0, sU, anchor.z,
      0, 0, 0, 1,
    );
    invEnu.copy(enuWorld).invert();
    pv.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    mvp.multiplyMatrices(pv, invEnu);

    viewer.renderFrame({
      mvp: mvp.elements,
      cameraEnu: [camera.position.x, camera.position.y, camera.position.z],
      fovRad: THREE.MathUtils.degToRad(camera.fov),
      canvasHeight: canvas.height,
    });
  };
  raf = requestAnimationFrame(tick);

  return {
    resetView,
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelAnimationFrame(raf);
      resizeObserver.disconnect();
      themeObserver.disconnect();
      canvas.removeEventListener('contextmenu', onContextMenu);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      canvas.removeEventListener('wheel', onWheel);
      viewer.dispose();
    },
  };
}

/**
 * 返回稳定的句柄（同步），SDK 加载与初始化在后台进行。
 * 这样无论宿主页面是新版还是旧版缓存 chunk，都能拿到可用的 resetView/dispose。
 */
export function mountWhiteModel(options) {
  let disposed = false;
  let inner = null;
  const handle = {
    resetView() {
      inner?.resetView();
    },
    dispose() {
      disposed = true;
      inner?.dispose();
      inner = null;
    },
  };
  void initWhiteModel(options)
    .then((instance) => {
      if (disposed) instance.dispose();
      else inner = instance;
    })
    .catch((err) => {
      console.warn('[hero] white model load failed', err);
    });
  return handle;
}
