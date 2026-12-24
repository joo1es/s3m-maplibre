/**
 * 分析用的离屏深度采集（P1 的 GPU 部分）。
 *
 * 这里只干一件事：把场景渲染成「一张能回读的深度图」，判断逻辑全在
 * `analysis/skyline.ts` 与 `analysis/viewshed.ts` 里（纯数学、有单测）。
 * 这样 GPU 侧出错只可能是「图不对」（demo 里一眼看得出），
 * 而不会把归约逻辑一起搅进去。
 *
 * 两个采集器：
 * - `captureSkylineDepth`：用当前相机视角渲染一次，给天际线用（three 的 RGBADepthPacking）；
 * - `captureRadialCube`：从观察点朝 6 个方向各渲染一次，存「到观察点的距离」，
 *   给 360° 可视域用。
 *
 * 三条硬约束（都是踩过的坑）：
 * 1. **必须 `resetState()`**：MapLibre 在上一次 draw 之后改过 GL 状态，
 *    three 的缓存还停在上一次自己的 render 上，不重置会出现深度测试失效。
 * 2. **清屏成白色**：`packDepthToRGBA(1)` 返回全白，清屏也用白，
 *    于是「背景」和「远平面」解包后都是 1.0，背景判定只需一个阈值。
 * 3. **回读是行倒序的**：WebGL 的 `readPixels` 原点在左下，这里翻成正序再交出去。
 */
import * as THREE from 'three';
import { normalizePassSize } from '../postPass.js';
import type { Vec3 } from '../../analysis/measure.js';
import { runWithAuxSceneMaterials, type AuxPassOptions } from './auxScenePass.js';

export interface DepthCaptureContext {
  renderer: () => THREE.WebGLRenderer | null;
  scene: () => THREE.Scene | null;
  camera: () => THREE.Camera | null;
}

/** 临时把代理几何挂进场景，返回「摘掉」的函数 */
function attachProxy(scene: THREE.Scene, include?: readonly THREE.Object3D[]): () => void {
  if (!include?.length) return () => {};
  const added = include.filter((o) => o && !o.parent);
  for (const o of added) {
    scene.add(o);
    o.updateMatrixWorld(true);
  }
  return () => {
    for (const o of added) scene.remove(o);
  };
}

/** 按渲染器实例缓存复用的分析离屏 RT 与静态基础材质，避免连续查询反复分配/重编译着色器 */
interface DepthPassResources {
  skylineRt: THREE.WebGLRenderTarget | null;
  skylineMat: THREE.MeshDepthMaterial;
  radialRt: THREE.WebGLRenderTarget | null;
  radialMat: THREE.ShaderMaterial;
}

const _passResources = new WeakMap<THREE.WebGLRenderer, DepthPassResources>();

/** 释放绑定在指定渲染器上的离屏分析 RenderTarget 与材质（unmount / restoreContext 调用防泄漏） */
export function disposeDepthPassResources(r: THREE.WebGLRenderer | null | undefined): void {
  if (!r) return;
  const res = _passResources.get(r);
  if (!res) return;
  res.skylineRt?.dispose();
  res.skylineMat.dispose();
  res.radialRt?.dispose();
  res.radialMat.dispose();
  _passResources.delete(r);
}

function getPassResources(r: THREE.WebGLRenderer): DepthPassResources {
  let res = _passResources.get(r);
  if (!res) {
    res = {
      skylineRt: null,
      skylineMat: new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking }),
      radialRt: null,
      radialMat: new THREE.ShaderMaterial({
        uniforms: {
          uOrigin: { value: new THREE.Vector3() },
          uMaxDist: { value: 1 },
        },
        clipping: true,
        vertexShader: /* glsl */ `
          #include <clipping_planes_pars_vertex>
          varying vec3 vWorld;
          void main() {
            vec4 world = modelMatrix * vec4( position, 1.0 );
            vWorld = world.xyz;
            vec4 mvPosition = viewMatrix * world;
            #include <clipping_planes_vertex>
            gl_Position = projectionMatrix * mvPosition;
          }
        `,
        fragmentShader: /* glsl */ `
          #include <common>
          #include <packing>
          #include <clipping_planes_pars_fragment>
          uniform vec3 uOrigin;
          uniform float uMaxDist;
          varying vec3 vWorld;
          void main() {
            #include <clipping_planes_fragment>
            float d = clamp( length( vWorld - uOrigin ) / uMaxDist, 0.0, 1.0 );
            gl_FragColor = packDepthToRGBA( d );
          }
        `,
      }),
    };
    _passResources.set(r, res);
  }
  return res;
}

function ensurePooledTarget(
  slot: THREE.WebGLRenderTarget | null,
  w: number,
  h: number
): THREE.WebGLRenderTarget {
  if (slot && slot.width === w && slot.height === h) return slot;
  slot?.dispose();
  return makeTarget(w, h);
}

/** 统一接管/恢复离屏深度渲染上下文（resetState + 清屏白 + 状态同步材质/粗筛 + 代理几何） */
function withDepthPass<T>(
  r: THREE.WebGLRenderer,
  scene: THREE.Scene,
  rt: THREE.WebGLRenderTarget,
  mat: THREE.Material,
  auxOptions: AuxPassOptions,
  include: readonly THREE.Object3D[] | undefined,
  fn: () => T
): T {
  const target = r.getRenderTarget();
  const toneMapping = r.toneMapping;
  const colorSpace = r.outputColorSpace;
  const autoClear = r.autoClear;
  const clearColor = r.getClearColor(new THREE.Color());
  const clearAlpha = r.getClearAlpha();
  // viewport 也是借来的：RT 的尺寸与宿主绘图缓冲不同，不还原的话
  // 下一趟宿主绘制会被缩到这块小 RT 的尺寸里（画面只占一角）。
  const viewport = r.getViewport(new THREE.Vector4());
  const detach = attachProxy(scene, include);
  try {
    r.resetState();
    r.setRenderTarget(rt);
    r.toneMapping = THREE.NoToneMapping;
    r.outputColorSpace = THREE.LinearSRGBColorSpace;
    r.autoClear = true;
    r.setClearColor(0xffffff, 1); // 白 = 背景/远平面（与 packDepthToRGBA(1) 一致）
    return runWithAuxSceneMaterials(scene, mat, auxOptions, fn);
  } finally {
    detach();
    // 出口再 resetState 一次：fn() 里可能已经绕过 three 直接调过 GL，
    // three 的状态缓存与真实 GL 不一致时，下一趟宿主绘制会深度测试失效
    r.resetState();
    r.setRenderTarget(target);
    r.setViewport(viewport.x, viewport.y, viewport.z, viewport.w);
    r.toneMapping = toneMapping;
    r.outputColorSpace = colorSpace;
    r.autoClear = autoClear;
    r.setClearColor(clearColor, clearAlpha);
  }
}

/** 回读并原地把像素翻成正序（行 0 = 画面顶部），仅分配单行暂存缓冲避免双倍峰值内存 */
function readFlipped(r: THREE.WebGLRenderer, rt: THREE.WebGLRenderTarget, width: number, height: number): Uint8Array {
  const buf = new Uint8Array(width * height * 4);
  r.readRenderTargetPixels(rt, 0, 0, width, height, buf);
  const rowBytes = width * 4;
  const tmp = new Uint8Array(rowBytes);
  const half = height >> 1;
  for (let y = 0; y < half; y++) {
    const topOff = y * rowBytes;
    const botOff = (height - 1 - y) * rowBytes;
    tmp.set(buf.subarray(topOff, topOff + rowBytes));
    buf.copyWithin(topOff, botOff, botOff + rowBytes);
    buf.set(tmp, botOff);
  }
  return buf;
}

function makeTarget(w: number, h: number): THREE.WebGLRenderTarget {
  return new THREE.WebGLRenderTarget(w, h, {
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthBuffer: true,
  });
}

/* ------------------------------------------------------------------ 天际线 */

export interface SkylineCapture {
  rgba: Uint8Array;
  width: number;
  height: number;
  inverseViewProj: Float32Array;
  cameraPos: Vec3;
}

/**
 * 用当前相机渲染一张深度图（RGBADepthPacking）。
 *
 * @param width 采集分辨率。精度由它决定：1280 宽 ≈ 0.28°/列；320 宽 ≈ 1.1°/列。
 */
export function captureSkylineDepth(
  ctx: DepthCaptureContext,
  width: number,
  height: number,
  include?: readonly THREE.Object3D[]
): SkylineCapture | null {
  const r = ctx.renderer();
  const scene = ctx.scene();
  const camera = ctx.camera();
  if (!r || !scene || !camera) return null;

  // 非有限 / 非正尺寸直接放弃：NaN 会一路传到 makeTarget / readPixels，缓冲长度算成 NaN
  const size = normalizePassSize(width, height);
  if (!size) return null;
  const w = size.width;
  const h = size.height;
  const pool = getPassResources(r);
  const rt = (pool.skylineRt = ensurePooledTarget(pool.skylineRt, w, h));
  const rgba = withDepthPass(r, scene, rt, pool.skylineMat, { mode: 'depth' }, include, () => {
    r.clear();
    camera.updateMatrixWorld();
    r.render(scene, camera);
    return readFlipped(r, rt, w, h);
  });

  // `camera.projectionMatrix` 在本内核里就是完整的 world→clip（MVP · ENU，已含视图与锚点），
  // 不能再乘 `matrixWorldInverse`：它被钉成单位矩阵（见 `S3MViewer.renderFrame`），乘上去
  // 在 camEnu≈0 的宿主上看不出差别，Mapbox 给出真实相机位置后天际线/可视域会整体错位。
  const vp = new THREE.Matrix4().copy(camera.projectionMatrix);
  const inv = new Float32Array(vp.clone().invert().elements);
  // 相机在 ENU 里的真实位置（米）——与 vp 的世界坐标同源，必须配套
  const pos = camera.position;
  return { rgba, width: w, height: h, inverseViewProj: inv, cameraPos: [pos.x, pos.y, pos.z] };
}

/* ------------------------------------------------------------------ 360° 可视域 */

/**
 * 6 个面的朝向。**与 `analysis/viewshed.ts` 的采样器约定必须逐字一致**，
 * 否则可视域会镜像到错误的一侧（而且看起来还挺像真的）。
 *
 * 约定：`right = forward × up`；采样器里 `u = dot(dir, right) / dot(dir, forward)`，
 * `v = dot(dir, up) / dot(dir, forward)`，像素 = `((u + 1) / 2 * size, (v + 1) / 2 * size)`。
 */
export const CUBE_FACES: readonly { forward: Vec3; up: Vec3 }[] = [
  { forward: [1, 0, 0], up: [0, -1, 0] },
  { forward: [-1, 0, 0], up: [0, -1, 0] },
  { forward: [0, 1, 0], up: [0, 0, 1] },
  { forward: [0, -1, 0], up: [0, 0, -1] },
  { forward: [0, 0, 1], up: [0, -1, 0] },
  { forward: [0, 0, -1], up: [0, -1, 0] },
];

/** 按上面的约定造 6 台 90° 相机；抽出来是为了能脱离 WebGL 单测朝向 */
export function buildCubeCameras(origin: Vec3, near: number, far: number): THREE.PerspectiveCamera[] {
  return CUBE_FACES.map(({ forward, up }) => {
    const cam = new THREE.PerspectiveCamera(90, 1, near, far);
    cam.up.set(up[0], up[1], up[2]);
    cam.position.set(origin[0], origin[1], origin[2]);
    cam.lookAt(origin[0] + forward[0], origin[1] + forward[1], origin[2] + forward[2]);
    cam.updateMatrixWorld(true);
    return cam;
  });
}

/**
 * 立方体深度图的边长归一化。
 *
 * 采集（`captureRadialCube`）与采样（`makeCubeDistanceSampler`）必须用**同一个整数**，
 * 否则采样器的行步长 `size` 与实际回读缓冲对不上 —— 读到的是错位的像素，
 * 可视域看着「有结果」但整片是错的。小数（`100.5`）与过小（`< 8`）都会踩到，
 * 所以归一化做成一个函数、两处共用，而不是各自 `floor`。
 */
export function normalizeCubeSize(size: number): number {
  if (!Number.isFinite(size) || size <= 0) return 128;
  return Math.max(8, Math.floor(size));
}

/**
 * 从观察点朝 6 个方向渲染「到观察点的距离」，归一化到 [0,1] 后按
 * three 的 `packDepthToRGBA` 打包。
 *
 * ⚠️ 用 `overrideMaterial` 换材质，**实例化网格（InstancedMesh）不会被正确变换** ——
 * 简化着色器不处理 `instanceMatrix`。点云 / 树木这类实例化内容不参与遮挡。
 */
export function captureRadialCube(
  ctx: DepthCaptureContext,
  origin: Vec3,
  size: number,
  maxDist: number,
  include?: readonly THREE.Object3D[]
): Uint8Array[] | null {
  const r = ctx.renderer();
  const scene = ctx.scene();
  if (!r || !scene) return null;

  const s = normalizeCubeSize(size);
  // maxDist 既是着色器里的归一化分母，也是立方体相机的 far。`maxDist <= near(0.1)`
  // 会造出 far <= near 的奇异相机（投影矩阵全 0 / Inf），整张深度图报废。
  const far = Number.isFinite(maxDist) && maxDist > 1 ? maxDist : 1;
  const near = Math.min(0.1, far * 0.01);
  const pool = getPassResources(r);
  const mat = pool.radialMat;
  (mat.uniforms.uOrigin.value as THREE.Vector3).set(origin[0], origin[1], origin[2]);
  mat.uniforms.uMaxDist.value = far;

  const cameras = buildCubeCameras(origin, near, far);
  const maxTex = (r.capabilities as { maxTextureSize?: number } | undefined)?.maxTextureSize ?? 4096;
  // 优先把 6 个面打包进单张 3×2 离屏图集，只做 1 次同步 readRenderTargetPixels（消除 5 次 GPU 管线停顿）；
  // 超出最大纹理边长或精简桩渲染器缺少 scissor 接口时无缝回退单面循环。
  const canAtlas =
    typeof r.setScissor === 'function' &&
    typeof r.setScissorTest === 'function' &&
    s * 3 <= maxTex &&
    s * 2 <= maxTex;

  if (canAtlas) {
    const atlasW = s * 3;
    const atlasH = s * 2;
    const rt = (pool.radialRt = ensurePooledTarget(pool.radialRt, atlasW, atlasH));
    return withDepthPass(
      r,
      scene,
      rt,
      mat,
      { mode: 'radial', radial: { origin, maxDist: far } },
      include,
      () => {
        const prevScissor =
          typeof r.getScissor === 'function' ? r.getScissor(new THREE.Vector4()) : null;
        const prevScissorTest =
          typeof r.getScissorTest === 'function' ? r.getScissorTest() : false;
        try {
          r.setViewport(0, 0, atlasW, atlasH);
          r.setScissorTest(false);
          r.clear();
          r.autoClear = false;
          for (let i = 0; i < 6; i++) {
            const col = i % 3;
            const row = i < 3 ? 0 : 1;
            const vx = col * s;
            const vy = row * s;
            r.setViewport(vx, vy, s, s);
            r.setScissor(vx, vy, s, s);
            r.setScissorTest(true);
            r.render(scene, cameras[i]!);
          }
          const rawAtlas = new Uint8Array(atlasW * atlasH * 4);
          r.readRenderTargetPixels(rt, 0, 0, atlasW, atlasH, rawAtlas);
          const faces: Uint8Array[] = new Array(6);
          const faceRowBytes = s * 4;
          const atlasRowBytes = atlasW * 4;
          for (let i = 0; i < 6; i++) {
            const col = i % 3;
            const row = i < 3 ? 0 : 1;
            const colOff = col * faceRowBytes;
            const face = new Uint8Array(s * faceRowBytes);
            for (let y = 0; y < s; y++) {
              const srcOff = (row * s + (s - 1 - y)) * atlasRowBytes + colOff;
              face.set(rawAtlas.subarray(srcOff, srcOff + faceRowBytes), y * faceRowBytes);
            }
            faces[i] = face;
          }
          return faces;
        } finally {
          r.setScissorTest(prevScissorTest);
          if (prevScissor) r.setScissor(prevScissor.x, prevScissor.y, prevScissor.z, prevScissor.w);
        }
      }
    );
  }

  const rt = (pool.radialRt = ensurePooledTarget(pool.radialRt, s, s));
  return withDepthPass(
    r,
    scene,
    rt,
    mat,
    { mode: 'radial', radial: { origin, maxDist: far } },
    include,
    () =>
      cameras.map((cam) => {
        r.clear();
        r.render(scene, cam);
        return readFlipped(r, rt, s, s);
      })
  );
}
