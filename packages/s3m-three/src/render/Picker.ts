/**
 * 单体级 GPU picking
 *
 * 思路：把「物体编号 + batchId」编码成 RGBA 渲染到离屏目标，点击时读那一个像素。
 * 相比射线求交，代价与三角面数无关——30 万面和 3 千面一样快，且天然只命中
 * 最前面的可见面（深度测试在 GPU 上完成了）。
 *
 * 编码约定（每个通道一个字节）：
 *   R,G = 物体编号 + 1
 *   B,A = batchId + 1        （+1 是为了让「什么都没点到」全 0）
 *
 * 渲染目标只有 size×size 个像素，靠平移 viewport 把「点击点那一格」挪到目标里：
 * viewport 原点设成 (0 - px, 0 - (h-1-py))、尺寸仍是整块画布，于是光栅化结果和全屏
 * 那一趟逐像素一致，只是只有一个像素落在目标上。原来那句「每次点击全屏渲染一趟」
 * 的代价（移动端尤其明显）就没了。
 *
 * 片元之外还有 draw call：瓦片的 three 视锥剔除已被关掉（原因见 #36），整场景每个 mesh
 * 都会提交一遍。#29 再加一层粗筛——包围球投影确定盖不到点击像素的网格不进这一趟，
 * 判据与保守边界见 PickCulling.ts。命中结果不变，有 shader 位移的网格自动退回原路径。
 */
import * as THREE from 'three';
import { createSplatPickMaterial } from './SplatMaterial.js';
import { hasPickDisplacement, sphereMayCoverNdcPoint } from './PickCulling.js';
import {
  DUMMY_BATCH_TEX,
  GLSL_BATCH_VERTEX_SUPPORT,
  GLSL_BAKED_MERCATOR_PARS,
  glslBakedMercatorPos,
  glslBatchPathTransform,
  createBatchPathUniforms,
  createSelectionUniforms,
  glslSelectionUniforms,
  glslSelectionFactor,
} from './StyleMaterial.js';
import { GPUPathManager } from './GPUPathManager.js';

/** @internal 拾取顶点着色器。导出只为单测能断言「剖切通道接上了」 */
export const PICK_VERT = /* glsl */ `
  #include <clipping_planes_pars_vertex>

  attribute float aBatchId;
  #ifdef USE_INSTANCING
    // 实例化：单体粒度在实例上，顶点属性里没有可用的 batchId
    attribute float aInstanceBatchId;
    attribute float aInstanceIndex;
  #endif
  uniform float uObjectId;
  ${GLSL_BAKED_MERCATOR_PARS}
  ${GLSL_BATCH_VERTEX_SUPPORT}
  ${glslSelectionUniforms('uSelElevation')}
  varying float vBatch;

  void main() {
    float s3mBatch;
    #ifdef USE_INSTANCING
      s3mBatch = aInstanceBatchId;
      // 编码「实例序号」而不是控制位：CPU 侧要靠它拿到实例矩阵（描边 / 中心点）
      vBatch = aInstanceIndex;
    #else
      s3mBatch = aBatchId;
      vBatch = aBatchId;
    #endif

    // 单体状态与主着色器共用同一套 6 行状态纹理与变换口径
    vec3 p = position;
    ${glslBakedMercatorPos('p')}
    mat3 rot = mat3( 1.0 );
    vec3 pivot = vec3( 0.0 );
    vec3 offset = vec3( 0.0 );
    bool hidden = false;
    ${glslBatchPathTransform({
      batchVar: 's3mBatch',
      row0Fn: 's3mSampleBatchRow0',
      rotVar: 'rot',
      pivotVar: 'pivot',
      offsetVar: 'offset',
      onHidden: 'hidden = true;',
      headingMat3: 'mat3( c, s, 0.0, -s, c, 0.0, 0.0, 0.0, 1.0 )',
    })}

    if ( hidden ) {
      // 直接推出裁剪体：写 p = vec3(0) 对三角形会退化为 0 面积，但对点云（gl_PointSize=2）会在原点留出可拾取点
      gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 );
      return;
    } else {
      p = rot * ( p - pivot ) + pivot + offset;
    }

    // 选中单体自身的拔高（selectElevation）
    float sel = ${glslSelectionFactor('s3mBatch')};
    p.z += sel * uSelElevation;

    #ifdef USE_INSTANCING
      vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4( p, 1.0 );
    #else
      vec4 mvPosition = modelViewMatrix * vec4( p, 1.0 );
    #endif
    // 剖切面挂在 renderer 上（图层级，见 analysis/clipping.ts），拾取这趟用的是同一个
    // renderer，接上 three 的 clipping 通道就自动跟着裁 —— 被切掉的几何不能再被点中。
    #include <clipping_planes_vertex>
    gl_Position = projectionMatrix * mvPosition;
    // 点云也用这条着色器：不写 gl_PointSize 时光栅化出来只有 1px，
    // 跟显示尺寸（2px）不匹配，点云会很难点中。对 Mesh 图元这行被忽略。
    gl_PointSize = 2.0;
  }
`;

/** @internal 拾取片元着色器。导出只为单测能断言 batch 编码前取整 */
export const PICK_FRAG = /* glsl */ `
  #include <clipping_planes_pars_fragment>

  uniform float uObjectId;
  varying float vBatch;
  void main() {
    #include <clipping_planes_fragment>

    // vBatch 是 varying：三角形三个顶点同一个值时插值也不是精确整数，可能差 1 ULP。
    // 直接 b = vBatch + 1.0 拿去 mod/floor，256*k 会解成 256*k-1、-1 会解成 -2
    // （单体号整体偏一位）。先取整再编码。
    float b = floor( vBatch + 0.5 ) + 1.0;
    float o = uObjectId + 1.0;
    gl_FragColor = vec4(
      mod( o, 256.0 ) / 255.0,
      floor( o / 256.0 ) / 255.0,
      mod( b, 256.0 ) / 255.0,
      floor( b / 256.0 ) / 255.0
    );
  }
`;

export interface PickHit {
  /** 由 S3MLayer 分配的网格编号 */
  objectId: number;
  /** 非实例化几何：单体 batchId；实例化几何这里是 -1（改看 instanceIndex） */
  batchId: number;
  /** 实例化几何命中到第几个实例（非实例化为 undefined） */
  instanceIndex?: number;
}

/** S3MLayer 挂到 mesh.userData 上的字段，拾取时会读它 */
interface PickUserData {
  pickId?: number;
  pickMaterial?: THREE.Material;
  /** 高斯泼溅实例网格：拾取要走专用材质，见 SplatMaterial.createSplatPickMaterial */
  isGaussianSplat?: boolean;
  [key: string]: unknown;
}

/** @internal 通用拾取材质（非泼溅）。导出只为单测断言 clipping 已打开 */
export function createPickMaterial(objectId: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uObjectId: { value: objectId },
      uTilePivot: { value: new THREE.Vector3(0, 0, 0) },
      uInvTileScale: { value: new THREE.Vector3(1, 1, 1) },
      ...createBatchPathUniforms(),
      ...createSelectionUniforms(),
      uSelElevation: { value: 0 },
    },
    // 拾取材质必须拿同一套剖切：否则被剖掉的几何照样能点中（点击处出现一个
    // 「画面里没有」的单体）。平面挂在 renderer 上，ShaderMaterial 要显式打开。
    clipping: true,
    vertexShader: PICK_VERT,
    fragmentShader: PICK_FRAG,
    side: THREE.DoubleSide,
    depthTest: true,
    depthWrite: true,
    toneMapped: false,
  });
}

/** 点云是 THREE.Points 不是 Mesh，拾取链路要放行 */
function isPointsObject(o: THREE.Object3D): o is THREE.Points {
  return (o as unknown as THREE.Points).isPoints === true;
}

/**
 * 「这一趟不画」的丢弃材质：把顶点推到裁剪空间之外，一个片元都不产。
 *
 * 用在「自身不可拾取、但子树里有可拾取对象」的节点上 —— 那种节点不能 `visible = false`
 * （three 的可见性是层级的，会连带藏掉子 Mesh），只能换材质。
 * 不能只 discard 片元：顶点仍会参与深度写入，把后面的可拾取片元挡掉。
 */
const DISCARD_MATERIAL = new THREE.ShaderMaterial({
  vertexShader: 'void main() { gl_Position = vec4( 0.0, 0.0, 2.0, 1.0 ); }',
  fragmentShader: 'void main() { discard; }',
  depthWrite: false,
  depthTest: false,
  toneMapped: false,
});

export interface PickerOptions {
  /** 拾取用的渲染目标边长（像素），默认 1 —— 只要点击点那一格 */
  size?: number;
  /**
   * Hover 局部区域缓存边长（像素，默认 0 = 关闭，严守不变式①）。
   *
   * 设为 >= 2（推荐 32 或 64）时，首次拾取渲染并回读一块 `P×P` 的局部 ID 补丁并缓存；
   * 只要相机矩阵、画布尺寸与场景未变，鼠标在补丁范围内连续移动（mousemove / hover）
   * 直接 O(1) 查表，零场景遍历、零绘制、零同步 `readPixels` GPU 停顿。
   */
  cachePatchSize?: number;
}

/** 规范化 Hover 拾取区域缓存边长（< 2 / 非有限值 → 0 关闭，最大 256） */
export function normalizePickCacheSize(raw: number | undefined): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 2 ? Math.min(256, Math.floor(raw)) : 0;
}

export class Picker {
  readonly renderer: THREE.WebGLRenderer;
  /** 拾取用的渲染目标边长（像素），默认 1 —— 只要点击点那一格 */
  readonly size: number;
  /** Hover 局部区域缓存边长（像素，0 = 未开启缓存） */
  private _cachePatchSize: number;
  get cachePatchSize(): number {
    return this._cachePatchSize;
  }
  private target: THREE.WebGLRenderTarget | null = null;
  private readonly buf = new Uint8Array(4);
  /** 复用 scratch，避免每次 pick() 在热路径分配临时向量/矩阵/数组/Set */
  private readonly _prevViewport = new THREE.Vector4();
  private readonly _prevClearColor = new THREE.Color();
  private readonly _cullCenter = new THREE.Vector3();
  private readonly _worldToClipScratch = new THREE.Matrix4();
  private readonly _swapped: Array<[THREE.Object3D, THREE.Material | THREE.Material[]]> = [];
  private readonly _hidden: THREE.Object3D[] = [];
  private readonly _instancedPickIds = new Set<number>();

  /** 区域缓存状态（仅 cachePatchSize >= 2 时启用） */
  private _cacheBuf: Uint8Array | null = null;
  private readonly _cacheInstancedIds = new Set<number>();
  private _cacheValid = false;
  private _cacheScene: THREE.Scene | null = null;
  private _cacheW = 0;
  private _cacheH = 0;
  private _cacheOriginX = 0;
  private _cacheOriginYgl = 0;
  private readonly _cacheMvp = new Float64Array(16);

  /**
   * 本实例创建过的拾取材质 → 它挂在哪个 mesh 的 userData 上。
   *
   * 拾取材质是「按需创建、缓存在 mesh.userData」的，既不归瓦片所有、也不归场景所有：
   * 没有这张表，换上下文（`restoreContext` 会重建 Picker）或卸载瓦片时就没人释放它，
   * 每块描过的瓦片都白留一份 program + uniform。释放时要把 userData 上的引用一起清掉，
   * 否则下次拾取会拿到「已 dispose 的材质」继续当缓存用。
   */
  private readonly _owned = new Map<THREE.Material, PickUserData>();

  constructor(renderer: THREE.WebGLRenderer, options: PickerOptions = {}) {
    this.renderer = renderer;
    this.size = Math.max(1, Math.floor(options.size ?? 1));
    this._cachePatchSize = normalizePickCacheSize(options.cachePatchSize);
  }

  /** 运行时调整 Hover 局部区域缓存边长（0 = 关闭并释放缓存缓冲，2~256 = 启用/切换尺寸） */
  setCachePatchSize(size: number): void {
    const next = normalizePickCacheSize(size);
    if (next === this._cachePatchSize) return;
    this._cachePatchSize = next;
    this.invalidateCache();
    if (next === 0) this._cacheBuf = null;
  }

  /** 主动令局部区域缓存失效（瓦片增删、样式隐藏、剖切或动画变更后调用） */
  invalidateCache(): void {
    this._cacheValid = false;
    this._cacheScene = null;
  }

  private _decodePixel(
    buf: Uint8Array,
    offset: number,
    instancedIds: Set<number>
  ): PickHit | null {
    const r = buf[offset]!;
    const g = buf[offset + 1]!;
    const b = buf[offset + 2]!;
    const a = buf[offset + 3]!;
    const objectId = r + g * 256 - 1;
    if (objectId < 0) return null;
    const rawId = b + a * 256 - 1;
    return instancedIds.has(objectId)
      ? { objectId, batchId: -1, instanceIndex: Math.max(0, rawId) }
      : { objectId, batchId: rawId };
  }

  private _matchesCachedMatrix(els: ArrayLike<number>): boolean {
    const cached = this._cacheMvp;
    for (let i = 0; i < 16; i++) {
      if (cached[i] !== els[i]) return false;
    }
    return true;
  }

  private _ensureTarget(size: number): THREE.WebGLRenderTarget {
    if (this.target && this.target.width === size && this.target.height === size) return this.target;
    this.target?.dispose();
    this.target = new THREE.WebGLRenderTarget(size, size, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: true,
      stencilBuffer: false,
    });
    // 关掉色彩空间转换，否则 ACES / sRGB 会把编码好的 ID 洗掉
    this.target.texture.colorSpace = THREE.LinearSRGBColorSpace;
    return this.target;
  }

  /**
   * @param clientX 相对 canvas 左上角的 CSS 像素
   * @param clientY 同上
   */
  pick(scene: THREE.Scene, camera: THREE.Camera, clientX: number, clientY: number): PickHit | null {
    const renderer = this.renderer;
    const canvas = renderer.domElement;
    const w = canvas.width;
    const h = canvas.height;
    if (!w || !h) return null;

    // clientWidth / clientHeight 为 0（画布还没布局、被隐藏）时除零会产出 Infinity / NaN，
    // 而 NaN 与任何数比较都是 false —— 越界判断形同虚设，接着 NaN 会写进 viewport。
    // 退回到绘制缓冲尺寸（此时点击坐标只能按缓冲像素理解，但至少不会算出 NaN）。
    const cw = canvas.clientWidth > 0 ? canvas.clientWidth : w;
    const ch = canvas.clientHeight > 0 ? canvas.clientHeight : h;
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;

    const px = Math.floor((clientX / cw) * w);
    const py = Math.floor((clientY / ch) * h);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
    if (px < 0 || py < 0 || px >= w || py >= h) return null;

    // 点击点落在整块画布的第几行（WebGL 的 y 轴朝上）
    const ygl = h - 1 - py;

    // 本项目自己的相机是**裸 `THREE.Camera`**，`projectionMatrix` 已经是完整 MVP，
    // 再乘 matrixWorldInverse 会重复一次视图变换（#36 实测）。
    // 但 Picker 是公开的：独立 three 场景会传 PerspectiveCamera / OrthographicCamera，
    // 那时 projectionMatrix 只是投影，world→clip 必须补上视图矩阵，否则粗筛按错的
    // 视锥剔网格 → 明明在点击位置却点不中。
    const isHostCamera =
      (camera as THREE.PerspectiveCamera).isPerspectiveCamera !== true &&
      (camera as THREE.OrthographicCamera).isOrthographicCamera !== true;
    const worldToClip = isHostCamera
      ? camera.projectionMatrix
      : this._worldToClipScratch.copy(camera.projectionMatrix).multiply(camera.matrixWorldInverse);

    // ---- 区域缓存快路径（O(1) 查表，零场景遍历、零绘制、零 readPixels 停顿）
    const patchSize = this.cachePatchSize;
    if (
      patchSize > 0 &&
      this._cacheValid &&
      this._cacheBuf !== null &&
      this._cacheScene === scene &&
      this._cacheW === w &&
      this._cacheH === h
    ) {
      const lx = px - this._cacheOriginX;
      const ly = ygl - this._cacheOriginYgl;
      if (lx >= 0 && lx < patchSize && ly >= 0 && ly < patchSize && this._matchesCachedMatrix(worldToClip.elements)) {
        return this._decodePixel(this._cacheBuf, (ly * patchSize + lx) * 4, this._cacheInstancedIds);
      }
    }

    const useCache = patchSize > 0;
    const targetSize = useCache ? patchSize : this.size;
    const target = this._ensureTarget(targetSize);

    // 目标里我们读的那一格（偶数时取偏左上那格）
    const cx = targetSize >> 1;
    const cy = targetSize >> 1;
    const originX = px - cx;
    const originYgl = ygl - cy;
    // viewport 尺寸仍是整块画布、原点平移，把 (px, ygl) 挪到目标的 (cx, cy)
    target.viewport.set(-originX, -originYgl, w, h);

    // ---- 拾取粗筛（#29）
    // 只把「包围球投影可能盖住这个像素/补丁」的网格送进 ID pass，其余的这一趟不画。
    // 缓存补丁模式需把粗筛余量扩大到半个补丁半径，保证补丁边缘的网格不被误剔。
    const ndcX = ((px + 0.5) / w) * 2 - 1;
    const ndcY = ((ygl + 0.5) / h) * 2 - 1;
    const pixelMargin = useCache ? cx + 2 : 1;
    const cullMargin = (pixelMargin * 2) / Math.min(w, h);
    const cullCenter = this._cullCenter;

    /** true = 确定画不到点击像素，这一趟可以跳过（连材质都不用换） */
    const canSkip = (mesh: THREE.Mesh, prev: THREE.Material | THREE.Material[]): boolean => {
      if ((mesh.userData as PickUserData & { sphereTrusted?: boolean }).sphereTrusted !== true) return false;
      if ((mesh as THREE.InstancedMesh).isInstancedMesh) return false;
      if ((mesh.userData as PickUserData).isGaussianSplat === true) return false;
      if (hasPickDisplacement(prev)) return false;
      const geo = mesh.geometry;
      const sphere = geo.boundingSphere;
      if (!sphere || !Number.isFinite(sphere.radius) || sphere.radius < 0) return false;
      if (geo.getAttribute('aMercatorOffset')) return false;
      cullCenter.copy(sphere.center).applyMatrix4(mesh.matrixWorld);
      const radius = sphere.radius * mesh.matrixWorld.getMaxScaleOnAxis();
      return !sphereMayCoverNdcPoint(cullCenter, radius, worldToClip, ndcX, ndcY, cullMargin);
    };

    // ---- 保存渲染器状态（复用 scratch 对象）
    const prevTarget = renderer.getRenderTarget();
    const prevViewport = renderer.getViewport(this._prevViewport);
    const prevTone = renderer.toneMapping;
    const prevColorSpace = renderer.outputColorSpace;
    const prevAutoClear = renderer.autoClear;
    const prevClearColor = renderer.getClearColor(this._prevClearColor);
    const prevClearAlpha = renderer.getClearAlpha();

    // ---- 换材质 & 收集本趟不画的对象（描边/棱线/粗筛剔除）
    const swapped = this._swapped;
    const hidden = this._hidden;
    const instancedPickIds = this._instancedPickIds;
    swapped.length = 0;
    hidden.length = 0;
    instancedPickIds.clear();

    /** 这棵子树里有没有带 pickId 的可拾取对象 */
    const hasPickableDescendant = (o: THREE.Object3D): boolean => {
      const children = o.children;
      for (let i = 0; i < children.length; i++) {
        const c = children[i]!;
        if ((c.userData as PickUserData)?.pickId !== undefined) return true;
        if (c.children.length > 0 && hasPickableDescendant(c)) return true;
      }
      return false;
    };
    const skipDrawing = (mesh: THREE.Mesh, prev: THREE.Material | THREE.Material[]): void => {
      if (mesh.children.length === 0 || !hasPickableDescendant(mesh)) {
        hidden.push(mesh);
        return;
      }
      swapped.push([mesh, prev]);
      mesh.material = DISCARD_MATERIAL;
    };

    scene.traverseVisible((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh && !isPointsObject(mesh)) return;
      const ud = mesh.userData as PickUserData;
      if (ud.pickId === undefined) {
        skipDrawing(mesh, mesh.material);
        return;
      }
      const prev = mesh.material;
      // 粗筛：确定盖不到点击像素的网格这一趟不画，连材质都不用换
      if (mesh.isMesh && canSkip(mesh, prev)) {
        skipDrawing(mesh, prev);
        return;
      }
      // 泼溅走自己的拾取材质：通用拾取着色器只读 position，不知道 iCenter
      const isSplat = ud.isGaussianSplat === true;
      if (!ud.pickMaterial) {
        ud.pickMaterial = isSplat ? createSplatPickMaterial(ud.pickId) : createPickMaterial(ud.pickId);
        this._owned.set(ud.pickMaterial, ud);
      }
      if (!isSplat && (mesh as THREE.InstancedMesh).isInstancedMesh) instancedPickIds.add(ud.pickId);
      const pm = ud.pickMaterial as THREE.ShaderMaterial;
      if (!isSplat) {
        // 把当前的「单体状态纹理 / GPU 路径 / 选中拔高」抄给拾取材质
        const src = (Array.isArray(prev) ? prev[0] : prev) as THREE.Material & {
          userData?: Record<string, THREE.IUniform>;
          uniforms?: Record<string, THREE.IUniform>;
        };
        const su = src?.userData;
        const hasBaked = !!mesh.geometry?.getAttribute('aMercatorOffset') && !!su?.uTilePivot && !!su?.uInvTileScale;
        const pmHasBaked = !!pm.defines?.S3M_BAKED_MERCATOR;
        if (hasBaked !== pmHasBaked) {
          if (hasBaked) pm.defines = { ...(pm.defines ?? {}), S3M_BAKED_MERCATOR: '' };
          else if (pm.defines) delete pm.defines.S3M_BAKED_MERCATOR;
          pm.needsUpdate = true;
        }
        if (hasBaked) {
          pm.uniforms.uTilePivot.value.copy(su.uTilePivot.value);
          pm.uniforms.uInvTileScale.value.copy(su.uInvTileScale.value);
        }
        const batchTex = su?.uBatchTex;
        pm.uniforms.uBatchTex.value = batchTex ? batchTex.value : DUMMY_BATCH_TEX;
        pm.uniforms.uBatchTex2.value = batchTex ? (su?.uBatchTex2?.value ?? batchTex.value) : DUMMY_BATCH_TEX;
        pm.uniforms.uBatchTexWidth.value = batchTex ? ((su?.uBatchTexWidth?.value as number) ?? 1) : 1;
        pm.uniforms.uBatchTexActive.value = batchTex ? ((su?.uBatchTexActive?.value as number) ?? 0) : 0;
        pm.uniforms.uBatchMix.value = (su?.uBatchMix?.value as number) ?? 0;
        pm.uniforms.uPathTex.value = su?.uPathTex?.value ?? GPUPathManager.DUMMY_PATH_TEX;
        pm.uniforms.uPathCount.value = (su?.uPathCount?.value as number) ?? 1;
        pm.uniforms.uPathTime.value = (su?.uPathTime?.value as number) ?? 0;
        pm.uniforms.uPathTexActive.value = (su?.uPathTexActive?.value as number) ?? 0;
        pm.uniforms.uSelBatch.value = (su?.uSelBatch?.value as number) ?? -1;
        pm.uniforms.uSelWhole.value = (su?.uSelWhole?.value as number) ?? 0;
        pm.uniforms.uSelElevation.value =
          (su?.uSelElevation?.value as number) ?? (src?.uniforms?.uSelElevation?.value as number) ?? 0;
      }
      swapped.push([mesh, prev]);
      mesh.material = pm;
    });
    for (let i = 0; i < hidden.length; i++) hidden[i]!.visible = false;

    let hit: PickHit | null = null;
    try {
      renderer.resetState();

      renderer.setRenderTarget(target);
      renderer.toneMapping = THREE.NoToneMapping;
      renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
      renderer.autoClear = true;
      renderer.setClearColor(0x000000, 0);
      renderer.clear();
      renderer.render(scene, camera);

      if (useCache) {
        const needed = targetSize * targetSize * 4;
        if (!this._cacheBuf || this._cacheBuf.length !== needed) {
          this._cacheBuf = new Uint8Array(needed);
        }
        renderer.readRenderTargetPixels(target, 0, 0, targetSize, targetSize, this._cacheBuf);
        const els = worldToClip.elements;
        for (let i = 0; i < 16; i++) this._cacheMvp[i] = els[i]!;
        this._cacheScene = scene;
        this._cacheW = w;
        this._cacheH = h;
        this._cacheOriginX = originX;
        this._cacheOriginYgl = originYgl;
        this._cacheInstancedIds.clear();
        for (const id of instancedPickIds) this._cacheInstancedIds.add(id);
        this._cacheValid = true;
        hit = this._decodePixel(this._cacheBuf, (cy * targetSize + cx) * 4, this._cacheInstancedIds);
      } else {
        renderer.readRenderTargetPixels(target, cx, cy, 1, 1, this.buf);
        hit = this._decodePixel(this.buf, 0, instancedPickIds);
      }
    } finally {
      for (let i = 0; i < swapped.length; i++) {
        const pair = swapped[i]!;
        (pair[0] as THREE.Mesh).material = pair[1];
      }
      for (let i = 0; i < hidden.length; i++) hidden[i]!.visible = true;
      swapped.length = 0;
      hidden.length = 0;
      renderer.setRenderTarget(prevTarget);
      renderer.setViewport(prevViewport);
      renderer.toneMapping = prevTone;
      renderer.outputColorSpace = prevColorSpace;
      renderer.autoClear = prevAutoClear;
      renderer.setClearColor(prevClearColor, prevClearAlpha);
      renderer.resetState();
    }

    return hit;
  }

  dispose(): void {
    this.invalidateCache();
    this._cacheBuf = null;
    this.target?.dispose();
    this.target = null;
    for (const [mat, ud] of this._owned) {
      // 缓存引用一起清掉：材质已经作废，留着会让下一次拾取直接拿来用
      if (ud.pickMaterial === mat) ud.pickMaterial = undefined;
      mat.dispose();
    }
    this._owned.clear();
  }

  /**
   * 释放某块网格的拾取材质（瓦片淘汰时调）。
   *
   * `TileRegistry.unregisterTile` 走这条路，而不是等 `Picker.dispose()` —— 瓦片是
   * 运行中反复进出的，堆到卸载才统一释放等于一直涨。
   */
  releasePickMaterial(mesh: THREE.Object3D): void {
    this.invalidateCache();
    const ud = mesh.userData as PickUserData;
    const mat = ud.pickMaterial;
    if (!mat) return;
    ud.pickMaterial = undefined;
    this._owned.delete(mat);
    mat.dispose();
  }
}
