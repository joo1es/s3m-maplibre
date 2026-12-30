/**
 * 首页 Hero 白膜直渲染（不经 iframe、不加载 MapLibre / 完整 demo）。
 *
 * 只做一件事：用 s3m-three 的 S3MTileset 把本地 CBD 模型以白膜模式画进一个
 * 透明 WebGL2 canvas，并带最基础的轨道交互（拖拽旋转 / 右键平移 / 滚轮缩放）。
 * 由首页动态 import 加载，只有首页会拉这份静态脚本，文档其余页零开销。
 */
import * as THREE from './vendor/three.module.js';
import {
  S3MTileset,
  createSharedUniforms,
  STYLE,
  syncRendererTextureCapabilities,
} from '../packages/s3m-three/dist/index.js';

export function mountWhiteModel(options) {
  const { canvas, container, configUrl } = options;

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0x000000, 0);
  syncRendererTextureCapabilities(renderer);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(42, 1, 1, 60000);

  // S3M 局部 ENU（z 朝上）→ three（y 朝上）
  const root = new THREE.Group();
  root.rotation.x = -Math.PI / 2;
  scene.add(root);

  const hemi = new THREE.HemisphereLight(0xffffff, 0x9aa9bf, 1.9);
  const key = new THREE.DirectionalLight(0xffffff, 2.35);
  key.position.set(0.45, 1, 0.35);
  const fill = new THREE.DirectionalLight(0xc7d9ff, 0.55);
  fill.position.set(-0.6, 0.35, -0.5);
  scene.add(hemi, key, fill);

  const uniforms = createSharedUniforms();
  uniforms.uMode.value = STYLE.WHITE;

  const isDark = () => document.documentElement.classList.contains('dark');
  const syncTheme = () => {
    const dark = isDark();
    uniforms.uColorA.value.set(dark ? '#e2ebfa' : '#dbe6f7');
    hemi.color.set(dark ? 0xdbe7f5 : 0xffffff);
    hemi.groundColor.set(dark ? 0x273547 : 0x94a6c2);
    hemi.intensity = dark ? 2.1 : 1.85;
    key.intensity = dark ? 2.45 : 2.35;
  };
  syncTheme();

  const themeObserver = new MutationObserver(syncTheme);
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

  /* ---------------------------------------------------------------- 轨道相机 */

  const target = new THREE.Vector3(-40, 110, -132);
  let dist = 460;
  let theta = -0.95;
  let phi = 1.12;

  const applyOrbit = () => {
    phi = Math.min(1.52, Math.max(0.12, phi));
    dist = Math.min(40000, Math.max(8, dist));
    camera.position
      .set(
        Math.sin(phi) * Math.cos(theta),
        Math.cos(phi),
        Math.sin(phi) * Math.sin(theta),
      )
      .multiplyScalar(dist)
      .add(target);
    camera.lookAt(target);
  };
  applyOrbit();

  const resetView = () => {
    target.set(-40, 110, -132);
    dist = 460;
    theta = -0.95;
    phi = 1.12;
    applyOrbit();
  };

  /* ---------------------------------------------------------------- 指针交互 */

  const pointers = new Map();
  let pinchDistance = 0;

  const onContextMenu = (e) => e.preventDefault();
  const onPointerDown = (e) => {
    canvas.setPointerCapture?.(e.pointerId);
    pointers.set(e.pointerId, {
      x: e.clientX,
      y: e.clientY,
      pan: e.button === 2 || e.shiftKey,
    });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchDistance = Math.hypot(a.x - b.x, a.y - b.y);
    }
  };
  const onPointerMove = (e) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const dx = e.clientX - prev.x;
    const dy = e.clientY - prev.y;
    prev.x = e.clientX;
    prev.y = e.clientY;

    if (pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const nextDistance = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinchDistance > 0 && nextDistance > 0) {
        dist *= pinchDistance / nextDistance;
        pinchDistance = nextDistance;
        applyOrbit();
      }
      return;
    }

    if (prev.pan) {
      const right = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 0);
      const up = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 1);
      const k = dist * 0.0016;
      target.addScaledVector(right, -dx * k).addScaledVector(up, dy * k);
    } else {
      theta -= dx * 0.005;
      phi -= dy * 0.005;
    }
    applyOrbit();
  };
  const onPointerUp = (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinchDistance = 0;
    try {
      canvas.releasePointerCapture?.(e.pointerId);
    } catch {
      /* 捕获已释放 */
    }
  };
  const onWheel = (e) => {
    e.preventDefault();
    dist *= Math.exp(e.deltaY * 0.0012);
    applyOrbit();
  };

  canvas.addEventListener('contextmenu', onContextMenu);
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  canvas.addEventListener('wheel', onWheel, { passive: false });

  /* ---------------------------------------------------------------- 尺寸与渲染 */

  const resize = () => {
    const w = Math.max(1, container.clientWidth || 1);
    const h = Math.max(1, container.clientHeight || 1);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
  };
  resize();
  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(container);

  let disposed = false;
  let readyNotified = false;
  let tileset = null;
  let raf = 0;

  const tiles = new S3MTileset({
    configUrl,
    maxTiles: 32,
    maxConcurrent: 4,
    // 单栋 7 块 v3.0 树：小画布里默认阈值会停在 LOD3 粗模（近看像缺墙）
    lodRangeScale: 0.25,
    uniforms,
    onTile: (node) => {
      if (disposed) return;
      root.add(node.group);
      if (!readyNotified) {
        readyNotified = true;
        options.onReady?.();
      }
    },
    onTileRemoved: (node) => {
      if (node.group?.parent) node.group.parent.remove(node.group);
    },
    onError: (e) => console.warn('[hero-white-model]', e),
  });
  tileset = tiles;

  void tiles.init().catch((e) => console.warn('[hero-white-model] init failed', e));

  const tick = () => {
    if (disposed) return;
    raf = requestAnimationFrame(tick);
    // world (x, y, z) ← ENU (x, -z, y)
    tiles.update(
      [camera.position.x, -camera.position.z, camera.position.y],
      THREE.MathUtils.degToRad(camera.fov),
      renderer.domElement.height,
    );
    renderer.render(scene, camera);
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
      tiles.dispose();
      tileset = null;
      renderer.dispose();
    },
  };
}
