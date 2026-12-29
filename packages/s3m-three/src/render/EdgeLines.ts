/**
 * 屏幕空间等宽棱线
 *
 * 为什么不用 `LineBasicMaterial`：WebGL 下 `linewidth` 在绝大多数平台被忽略，
 * 线宽恒定 1px，想「调粗细」是做不到的。所以要自己把每条线段摊成一条面向屏幕的四边形：
 * 每条棱 4 个顶点，顶点着色器里把两端点投到屏幕空间，沿屏幕法线方向撑开 `uWidth` 个像素，
 * 再沿线段方向各外延半线宽，把相邻棱线的接缝盖住，避免拐角处出现缺口。
 *
 * 顶点布局（每段 4 个顶点，2 个三角形）：
 *   v0 = A 端, aSide = -1      v1 = A 端, aSide = +1
 *   v2 = B 端, aSide = +1      v3 = B 端, aSide = -1
 * B 端的 side 之所以反号，是因为着色器里方向向量统一取「aOther → position」，
 * B 端算出来的法线正好和 A 端相反，反号一次才能拼成同一个四边形。
 */
import * as THREE from 'three';
import {
  GLSL_BATCH_VERTEX_SUPPORT,
  glslBatchPathTransform,
  createBatchPathUniforms,
} from './StyleMaterial.js';
import { positionQuantKey } from './MergeVertices.js';
import { Int32SpatialMap } from './SpatialHash.js';
export { positionQuantKey };

/** 所有等宽线材质共享的分辨率 uniform（每帧更新一次即可） */
export interface LineSharedUniforms {
  uResolution: { value: THREE.Vector2 };
  uDpr: { value: number };
}

/**
 * 等宽线的「外观」uniform（颜色 / 粗细 / 透明度 / 拔高）。
 *
 * 棱线材质是**逐网格一份**的（见 createThickLineMaterial 的 batchUniforms 参数），
 * 但外观必须全局统一——所以这些 `{ value }` 对象由调用方持有并共享给每一份材质，
 * 改一次全场景生效，棱线淡入淡出才能保持 O(1)。
 */
export interface ThickLineStyleUniforms {
  uColor: { value: THREE.Color };
  uWidth: { value: number };
  uOpacity: { value: number };
  uElevation?: { value: number };
  /** 沿边法线外推的距离（米）。不传或 0 = 线贴在面上，与改动前一致 */
  uOffset?: { value: number };
}

/** 等宽线的「单体状态」uniform：直接复用主材质 userData 里那几个对象，自动跟随 */
export interface ThickLineBatchUniforms {
  uBatchTex: { value: THREE.Texture };
  uBatchTex2?: { value: THREE.Texture };
  uBatchMix?: { value: number };
  uBatchTexWidth: { value: number };
  uBatchTexActive: { value: number };
  uPathTex?: { value: unknown };
  uPathCount?: { value: number };
  uPathTime?: { value: number };
  uPathTexActive?: { value: number };
}

export interface ThickLineMaterial extends THREE.ShaderMaterial {
  uniforms: LineSharedUniforms &
    ThickLineStyleUniforms &
    Required<ThickLineBatchUniforms> & {
      uTranslation: { value: THREE.Vector3 };
      uOffset: { value: number };
      [uniform: string]: THREE.IUniform;
    };
}

export function createLineSharedUniforms(): LineSharedUniforms {
  return {
    uResolution: { value: new THREE.Vector2(1, 1) },
    uDpr: { value: 1 },
  };
}

/**
 * 等宽线的着色器注入点。
 *
 * 存在的意义：屏幕空间等宽、近平面裁剪、端点外延这套顶点逻辑调起来很啰嗦，
 * 但飞线 / 光柱 / 流水纹理这些形态只有片元不一样。没有注入点，使用者只能
 * 整段抄顶点着色器（抄完库一改就漂），或者干脆自己重写一遍（丢掉上面那些细节）。
 *
 * 三个钩子都是**在固定锚点后插入**，锚点找不到会 warn 而不是静默失效 ——
 * 这类静默在 shader 里表现为「样式不生效但画面正常」，最难查。
 */
export interface ThickLineShaderExtras {
  /** 追加到顶点着色器 attribute 声明之后 */
  attributeDeclarations?: string;
  /** 追加到两个着色器的全局区（`void main` 之前），放 varying 声明 */
  varyingDeclarations?: string;
  /** 插在顶点着色器 `gl_Position` 赋值之后，用来给 varying 赋值 */
  vertexTail?: string;
  /** 整体替换片元着色器。不传用内置的纯色 + uOpacity */
  fragmentShader?: string;
  /** 追加的 uniform，与内置的合并（同名会覆盖内置值） */
  uniforms?: Record<string, THREE.IUniform>;
}

const VERT = /* glsl */ `
  #include <clipping_planes_pars_vertex>
  attribute vec3 aOther;
  attribute float aSide;
  attribute float aBatchId;
  attribute vec3 aNormal;

  uniform vec2 uResolution;
  uniform float uDpr;
  uniform float uWidth;
  uniform float uElevation;
  uniform float uOffset;
  uniform vec3 uTranslation;
  ${GLSL_BATCH_VERTEX_SUPPORT}

  void main() {
    // 外推画法：整段沿「边法线」挪出去 uOffset 米，必须在旋转 / 拔高之前做
    vec3 s3mEdgeOffset = aNormal * uOffset;
    vec3 s3mA = position + s3mEdgeOffset;
    vec3 s3mB = aOther + s3mEdgeOffset;
    vec3 s3mCustomOffset = vec3( 0.0 );
    mat3 s3mRot = mat3( 1.0 );
    vec3 s3mPivot = vec3( 0.0 );
    ${glslBatchPathTransform({
      batchVar: 'aBatchId',
      onHidden: 'gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 ); return;',
      headingMat3: 'mat3( c, s, 0.0, -s, c, 0.0, 0.0, 0.0, 1.0 )',
    })}

    s3mA = s3mRot * ( s3mA - s3mPivot ) + s3mPivot + s3mCustomOffset;
    s3mB = s3mRot * ( s3mB - s3mPivot ) + s3mPivot + s3mCustomOffset;

    // 选中单体平移/拔高：与着色器里 transformed += uTranslation 保持同一口径（物体空间）
    vec3 offset = uTranslation + vec3( 0.0, 0.0, uElevation );
    vec4 mvPosition = modelViewMatrix * vec4( s3mA + offset, 1.0 );
    #include <clipping_planes_vertex>
    vec4 clipA = projectionMatrix * mvPosition;
    vec4 clipB = projectionMatrix * modelViewMatrix * vec4( s3mB + offset, 1.0 );

    if ( clipA.w <= 0.0 || clipB.w <= 0.0 ) {
      // 端点跑到相机后面，整段丢弃（裁到近平面的线段会有轻微截断，可接受）
      gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 );
      return;
    }

    vec2 sA = clipA.xy / clipA.w;
    vec2 sB = clipB.xy / clipB.w;

    // 屏幕空间方向（设备像素），再取法线
    vec2 dirPx = ( sB - sA ) * uResolution;
    float len = length( dirPx );
    dirPx = len > 1e-6 ? dirPx / len : vec2( 1.0, 0.0 );
    vec2 nrm = vec2( -dirPx.y, dirPx.x );

    // 半线宽：一侧撑开，一端外延（-dirPx 对两端都是「往外」的，见文件头）
    float halfPx = 0.5 * uWidth * uDpr;
    vec2 offsetPx = ( nrm * aSide - dirPx ) * halfPx;
    vec2 ndc = clipA.xy / clipA.w + offsetPx * 2.0 / uResolution;

    gl_Position = vec4( ndc * clipA.w, clipA.z, clipA.w );
  }
`;

const FRAG = /* glsl */ `
  #include <clipping_planes_pars_fragment>
  uniform vec3 uColor;
  uniform float uOpacity;

  void main() {
    #include <clipping_planes_fragment>
    if ( uOpacity <= 0.003 ) discard;
    gl_FragColor = vec4( uColor, uOpacity );
  }
`;

/**
 * 创建一份等宽线材质。
 *
 * @param styleUniforms  外观 uniform（颜色 / 粗细 / 透明度 / 拔高）。传入时**直接
 *   复用这些 `{ value }` 对象**而不是新建——棱线材质逐网格一份，但外观必须全局统一，
 *   共享对象才能让 `_syncEdgeStyle()` 的一次赋值作用到所有棱线上。
 * @param batchUniforms  单体状态纹理 uniform。传入时同样直接复用主材质 userData 里
 *   的那几个对象，主材质换纹理 / 开关 active 时棱线自动跟着走，零同步成本。
 *   不传（或几何没有 aBatchId）时棱线不参与单体状态。
 */
export function createThickLineMaterial(
  shared: LineSharedUniforms,
  opts: { color?: THREE.ColorRepresentation; opacity?: number; width?: number; elevation?: number } = {},
  styleUniforms?: ThickLineStyleUniforms,
  batchUniforms?: ThickLineBatchUniforms,
  extras?: ThickLineShaderExtras
): ThickLineMaterial {
  const style: ThickLineStyleUniforms = styleUniforms ?? {
    uColor: { value: new THREE.Color(opts.color ?? '#ffffff') },
    uOpacity: { value: opts.opacity ?? 1 },
    uWidth: { value: opts.width ?? 1.5 },
    uElevation: { value: opts.elevation ?? 0 },
  };
  if (opts.color !== undefined && styleUniforms) style.uColor.value.set(opts.color);
  if (opts.opacity !== undefined && styleUniforms) style.uOpacity.value = opts.opacity;
  if (opts.width !== undefined && styleUniforms) style.uWidth.value = opts.width;

  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uResolution: shared.uResolution,
      uDpr: shared.uDpr,
      uColor: style.uColor,
      uOpacity: style.uOpacity,
      uWidth: style.uWidth,
      uElevation: style.uElevation ?? { value: opts.elevation ?? 0 },
      uOffset: style.uOffset ?? { value: 0 },
      uTranslation: { value: new THREE.Vector3(0, 0, 0) },
      ...createBatchPathUniforms(batchUniforms),
      ...(extras?.uniforms ?? {}),
    },
    vertexShader: patchVertex(VERT, extras),
    fragmentShader: patchFragment(extras?.fragmentShader ?? FRAG, extras),
    clipping: true,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    // 棱线本来就和建筑表面共面，往前推一点避免 z-fighting
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  }) as ThickLineMaterial;
  (mat.userData as Record<string, unknown>).isThickLine = true;
  return mat;
}

/** 在锚点之前或之后插入代码；锚点不存在时 warn，不静默吞掉 */
function insertAt(src: string, anchor: string, text: string, before: boolean): string {
  const i = src.indexOf(anchor);
  if (i < 0) {
    console.warn(`[s3m] 等宽线着色器注入失败：找不到锚点「${anchor}」，注入被忽略`);
    return src;
  }
  return before
    ? `${src.slice(0, i)}  ${text}\n  ${src.slice(i)}`
    : `${src.slice(0, i + anchor.length)}\n  ${text}${src.slice(i + anchor.length)}`;
}

/**
 * 按注入点拼顶点着色器。
 * 不传 extras 时原样返回（默认路径逐字不变）。
 */
function patchVertex(src: string, extras?: ThickLineShaderExtras): string {
  if (!extras) return src;
  let out = src;
  if (extras.attributeDeclarations) out = insertAt(out, 'attribute vec3 aNormal;', extras.attributeDeclarations, false);
  if (extras.varyingDeclarations) out = insertAt(out, 'void main() {', extras.varyingDeclarations, true);
  if (extras.vertexTail) out = insertAt(out, 'gl_Position = vec4( ndc * clipA.w, clipA.z, clipA.w );', extras.vertexTail, false);
  return out;
}

/**
 * varying 必须在顶点与片元两侧都声明：原先只注入 vertex，片元里用到这个
 * varying 时编译直接失败（或读到未声明变量），自定义棱线着色器完全不可用。
 */
function patchFragment(src: string, extras?: ThickLineShaderExtras): string {
  if (!extras?.varyingDeclarations) return src;
  return insertAt(src, 'void main() {', extras.varyingDeclarations, true);
}

/**
 * 线段对（每 6 个 float：x1 y1 z1 x2 y2 z2）→ 可绘制等宽线的几何体。
 *
 * @param batchIds 每段所属的单体 batchId（长度 = 段数）。给了它，顶点着色器才能
 *   按单体从状态纹理取平移/拔高——棱线跟随移动靠的就是这个。不传全部填 -1，
 *   着色器会跳过采样（等于不参与单体状态）。
 * @param normals 每段一条「边法线」（长度 = 段数 × 6，两端点各一份，同一条棱共用）。
 *   只有外推画法需要；不传就全填 0，`uOffset` 乘上去等于没推，普通折边线的行为不变。
 */
export function buildThickLineGeometry(
  segments: ArrayLike<number>,
  batchIds?: ArrayLike<number>,
  normals?: ArrayLike<number>
): THREE.BufferGeometry {
  const count = Math.floor(segments.length / 6);
  const vertexCount = count * 4;

  const position = new Float32Array(vertexCount * 3);
  const other = new Float32Array(vertexCount * 3);
  const side = new Float32Array(vertexCount);
  const batch = new Float32Array(vertexCount);
  const normal = new Float32Array(vertexCount * 3);
  const index = vertexCount > 65535 ? new Uint32Array(count * 6) : new Uint16Array(count * 6);

  const bat = batchIds;
  const nrm = normals;
  for (let i = 0, o = 0, v = 0; i < count; i++, o += 6, v += 4) {
    const ax = segments[o]!;
    const ay = segments[o + 1]!;
    const az = segments[o + 2]!;
    const bx = segments[o + 3]!;
    const by = segments[o + 4]!;
    const bz = segments[o + 5]!;
    // 直接下标读 + `?? 缺省`，不要包 `Number(...)`：实测在 Bun/JSC 下
    // `Number(arr[i] ?? 0)` 会让这个循环退化到 2 倍以上（分数法线场景 5.6ms → 8.3ms），
    // 去掉 Number 即恢复。缺项回落语义（缺法线→0，缺 batchId→-1）保持不变。
    const b = bat ? (bat[i] ?? -1) : -1;
    const nx = nrm ? (nrm[o] ?? 0) : 0;
    const ny = nrm ? (nrm[o + 1] ?? 0) : 0;
    const nz = nrm ? (nrm[o + 2] ?? 0) : 0;

    // A 端两枚（v, v+1）
    let p = v * 3;
    position[p] = ax;
    position[p + 1] = ay;
    position[p + 2] = az;
    other[p] = bx;
    other[p + 1] = by;
    other[p + 2] = bz;
    normal[p] = nx;
    normal[p + 1] = ny;
    normal[p + 2] = nz;
    side[v] = -1;

    p += 3;
    position[p] = ax;
    position[p + 1] = ay;
    position[p + 2] = az;
    other[p] = bx;
    other[p + 1] = by;
    other[p + 2] = bz;
    normal[p] = nx;
    normal[p + 1] = ny;
    normal[p + 2] = nz;
    side[v + 1] = 1;

    // B 端两枚（v+2, v+3，side 反号）
    p += 3;
    position[p] = bx;
    position[p + 1] = by;
    position[p + 2] = bz;
    other[p] = ax;
    other[p + 1] = ay;
    other[p + 2] = az;
    normal[p] = nx;
    normal[p + 1] = ny;
    normal[p + 2] = nz;
    side[v + 2] = 1;

    p += 3;
    position[p] = bx;
    position[p + 1] = by;
    position[p + 2] = bz;
    other[p] = ax;
    other[p + 1] = ay;
    other[p + 2] = az;
    normal[p] = nx;
    normal[p + 1] = ny;
    normal[p + 2] = nz;
    side[v + 3] = -1;

    batch[v] = b;
    batch[v + 1] = b;
    batch[v + 2] = b;
    batch[v + 3] = b;

    index[o] = v;
    index[o + 1] = v + 1;
    index[o + 2] = v + 2;
    index[o + 3] = v;
    index[o + 4] = v + 2;
    index[o + 5] = v + 3;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geometry.setAttribute('aOther', new THREE.BufferAttribute(other, 3));
  geometry.setAttribute('aSide', new THREE.BufferAttribute(side, 1));
  geometry.setAttribute('aBatchId', new THREE.BufferAttribute(batch, 1));
  geometry.setAttribute('aNormal', new THREE.BufferAttribute(normal, 3));
  geometry.setIndex(new THREE.BufferAttribute(index, 1));
  // 替代 geometry.computeBoundingSphere()：three 的版本逐顶点走 Vector3.fromBufferAttribute
  // 的虚调用，9.6 万顶点实测 1.4ms，而这里裸下标两遍扫描只要零头，结果口径一致（盒子中心 +
  // 到中心最大距离）。空几何保持 three 的行为：球心原点、半径 0，不能让 boundingSphere 变 null。
  geometry.boundingSphere = computeLineBoundingSphere(position, vertexCount);
  return geometry;
}

/** 与 THREE.BufferGeometry.computeBoundingSphere 同口径（包围盒中心 → 最远顶点距离） */
function computeLineBoundingSphere(position: Float32Array, vertexCount: number): THREE.Sphere {
  if (vertexCount <= 0) return new THREE.Sphere(new THREE.Vector3(0, 0, 0), 0);
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  const n = vertexCount * 3;
  for (let i = 0; i < n; i += 3) {
    const x = position[i]!;
    const y = position[i + 1]!;
    const z = position[i + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  let maxRadiusSq = 0;
  for (let i = 0; i < n; i += 3) {
    const dx = position[i]! - cx;
    const dy = position[i + 1]! - cy;
    const dz = position[i + 2]! - cz;
    const d = dx * dx + dy * dy + dz * dz;
    if (d > maxRadiusSq) maxRadiusSq = d;
  }
  return new THREE.Sphere(new THREE.Vector3(cx, cy, cz), Math.sqrt(maxRadiusSq));
}

/**
 * 从带 `aBatchId` 的几何里建「量化位置 → batchId」的查找表。
 *
 * `EdgesGeometry` 输出的线段只有坐标、没有顶点号，要知道每段棱线属于哪个单体，
 * 只能拿端点坐标回来查。key 的量化方式必须和 `mergeVerticesByPosition` 完全一致，
 * 否则焊过的顶点会对不上。返回 null 表示这个几何没有单体化信息。
 */
/**
 * 高速无字符串版「量化位置 → batchId」查找表（供 EdgeDecorator 回填棱线 batchId，消除双倍字符串分配）。
 */
export function buildPositionBatchLookup(
  geometry: THREE.BufferGeometry,
  tolerance: number
): Int32SpatialMap | null {
  const pos = geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  const bid = geometry.getAttribute('aBatchId') as THREE.BufferAttribute | undefined;
  if (!pos || !bid || pos.count === 0 || pos.count !== bid.count) return null;

  const inv = 1 / Math.max(tolerance, 1e-9);
  const count = pos.count;
  const map = new Int32SpatialMap(inv, count);
  const posDirect = !(pos as unknown as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute && pos.itemSize >= 3;
  const bidDirect = !(bid as unknown as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute && bid.itemSize >= 1;
  const posArr = posDirect ? (pos.array as ArrayLike<number>) : null;
  const bidArr = bidDirect ? (bid.array as ArrayLike<number>) : null;
  const pStride = pos.itemSize;
  const bStride = bid.itemSize;

  for (let i = 0; i < count; i++) {
    const x = posArr ? posArr[i * pStride]! : pos.getX(i);
    const y = posArr ? posArr[i * pStride + 1]! : pos.getY(i);
    const z = posArr ? posArr[i * pStride + 2]! : pos.getZ(i);
    const b = bidArr ? bidArr[i * bStride]! : bid.getX(i);
    map.setIfAbsent(x, y, z, b);
  }
  return map.size > 0 ? map : null;
}

export function buildPositionBatchMap(
  geometry: THREE.BufferGeometry,
  tolerance: number
): Map<string, number> | null {
  const pos = geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  const bid = geometry.getAttribute('aBatchId') as THREE.BufferAttribute | undefined;
  if (!pos || !bid || pos.count === 0 || pos.count !== bid.count) return null;

  const inv = 1 / Math.max(tolerance, 1e-9);
  const map = new Map<string, number>();
  for (let i = 0; i < pos.count; i++) {
    const key = positionQuantKey(pos.getX(i), pos.getY(i), pos.getZ(i), inv);
    if (!map.has(key)) map.set(key, bid.getX(i));
  }
  return map.size > 0 ? map : null;
}

/* ------------------------------------------------------------------ 单体棱线提取 */

export interface EdgeVertexRange {
  vertexOffset: number;
  vertexCount: number;
}

/** 棱线提取的线段上限（无字符串整型哈希下 20 万段仅需数毫秒，兼顾大合批瓦片与极端保护） */
const MAX_EDGE_SEGMENTS = 200000;
/** 非索引几何按位置量化去重用的小数位（0.01m 足够区分不同顶点） */
const QUANT = 100;

/**
 * 从几何里只挑出「指定顶点区间」的棱线，作为线段对返回。
 *
 * `ranges` 为空表示整块网格。判定规则与 `THREE.EdgesGeometry` 一致：
 *   - 只被一个三角形用到的边 → 边界边，保留；
 *   - 被两个三角形共用、且两面夹角大于 `creaseAngle` → 折边，保留；
 *   - 其余（共面内部边）→ 丢掉，否则平面会被切成三角网格。
 *
 * 非索引几何没有共享顶点，直接用顶点号去重会让每条边都被判成边界边。
 * 所以这里先按位置量化把顶点归一化成 canonical id，再走同一套逻辑。
 *
 * @param outNormals 传了就把「边法线」按段追加进去（每段 6 个 float，两端点各一份）。
 *   折边取相邻两面的平均法线，边界边取唯一那一面的法线。外推画法靠它决定往哪推。
 */
export function buildFeatureEdgeSegments(
  geometry: THREE.BufferGeometry,
  ranges?: EdgeVertexRange[] | null,
  creaseAngle = 40,
  outNormals?: number[],
  outBatchIds?: number[]
): Float32Array | null {
  const position = geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!position) return null;
  const total = position.count;
  if (total < 3) return null;

  const px = new Float32Array(total);
  const py = new Float32Array(total);
  const pz = new Float32Array(total);
  const isDirect = !(position as unknown as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute && position.itemSize >= 3;
  if (isDirect) {
    const arr = position.array as ArrayLike<number>;
    const stride = position.itemSize;
    for (let i = 0; i < total; i++) {
      const o = i * stride;
      px[i] = arr[o]!;
      py[i] = arr[o + 1]!;
      pz[i] = arr[o + 2]!;
    }
  } else {
    for (let i = 0; i < total; i++) {
      px[i] = position.getX(i);
      py[i] = position.getY(i);
      pz[i] = position.getZ(i);
    }
  }

  // 顶点归一化：canon[i] → canonical id，rep[id] → 用于取坐标的代表顶点
  let canon: Uint32Array | null = null;
  let rep: Uint32Array | null = null;
  if (!geometry.index) {
    const lookup = new Int32SpatialMap(QUANT, total);
    canon = new Uint32Array(total);
    rep = new Uint32Array(total);
    let n = 0;
    for (let i = 0; i < total; i++) {
      const id = lookup.getOrSet(px[i]!, py[i]!, pz[i]!, n);
      if (id === n) {
        rep[id] = i;
        n++;
      }
      canon[i] = id;
    }
  }
  const repIdx = (c: number): number => (rep ? rep[c] : c);

  const index = geometry.index;
  const idxArr = index ? (index.array as ArrayLike<number>) : null;
  const triCount = index ? Math.floor(index.count / 3) : Math.floor(total / 3);
  if (triCount < 1) return null;

  let mask: Uint8Array | null = null;
  if (ranges && ranges.length > 0) {
    mask = new Uint8Array(total);
    for (const r of ranges) {
      const start = Math.max(0, r.vertexOffset | 0);
      const end = Math.min(total, start + (r.vertexCount | 0));
      if (end > start) mask.fill(1, start, end);
    }
    if (!mask.includes(1)) return null;
  }

  const normals = new Float32Array(triCount * 3);
  // 开放寻址整型边哈希表（替代 JS Map<number, number> 装箱与浮点乘除）：
  // triCount 个三角形最多 3×triCount 条边，容量取 >= triCount*4 的 2 的幂保证负载因子 <= 0.75。
  let edgeCap = 64;
  const minEdgeCap = triCount * 4;
  while (edgeCap < minEdgeCap) edgeCap *= 2;
  const edgeMask = edgeCap - 1;
  const edgeLo = new Int32Array(edgeCap).fill(-1);
  const edgeHi = new Int32Array(edgeCap);
  // >=0 首次出现的三角形号；-1 已判定为折边，-2 已判定为平面内部边
  const edgeVal = new Int32Array(edgeCap);

  const bidAttr = outBatchIds
    ? (geometry.getAttribute('aBatchId') as THREE.BufferAttribute | undefined)
    : undefined;
  const bidValid = !!bidAttr && bidAttr.count === total;
  const bidDirect =
    bidValid &&
    !(bidAttr as unknown as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute &&
    bidAttr.itemSize >= 1;
  const bidArr = bidDirect ? (bidAttr.array as ArrayLike<number>) : null;
  const bidStride = bidAttr ? bidAttr.itemSize : 1;

  // 段输出缓冲：预分配 Float32Array 按需倍增（旧实现用 number[] push，144k 次装箱 + 尾部
  // 一次 Float32Array 转换占了整段耗时的三成；预分配后产出顺序不变）。初始容量取 triCount 段，
  // 大多数网格的折边数与之同量级；超过就 ×2 扩容，最终按容量浪费决定是否切精确长度。
  let capSeg = Math.min(MAX_EDGE_SEGMENTS, Math.max(16, triCount));
  let out = new Float32Array(capSeg * 6);
  let outLen = 0;
  const cosLimit = Math.cos((creaseAngle * Math.PI) / 180);
  let tri = -1;
  let nx = 0;
  let ny = 0;
  let nz = 0;

  const emit = (lo: number, hi: number, ex: number, ey: number, ez: number): boolean => {
    if (outLen + 6 > out.length) {
      if (outLen / 6 >= MAX_EDGE_SEGMENTS) return false;
      const nextCap = Math.min(MAX_EDGE_SEGMENTS, capSeg * 2);
      const next = new Float32Array(nextCap * 6);
      next.set(out.subarray(0, outLen));
      out = next;
      capSeg = nextCap;
    }
    const a = repIdx(lo);
    const b = repIdx(hi);
    const o = outLen;
    out[o] = px[a]!;
    out[o + 1] = py[a]!;
    out[o + 2] = pz[a]!;
    out[o + 3] = px[b]!;
    out[o + 4] = py[b]!;
    out[o + 5] = pz[b]!;
    outLen = o + 6;
    outNormals?.push(ex, ey, ez, ex, ey, ez);
    if (outBatchIds) {
      outBatchIds.push(bidValid ? (bidArr ? bidArr[a * bidStride]! : bidAttr!.getX(a)) : -1);
    }
    return true;
  };

  for (tri = 0; tri < triCount; tri++) {
    const i0 = idxArr ? idxArr[tri * 3]! : tri * 3;
    const i1 = idxArr ? idxArr[tri * 3 + 1]! : tri * 3 + 1;
    const i2 = idxArr ? idxArr[tri * 3 + 2]! : tri * 3 + 2;
    if (mask && !(mask[i0] && mask[i1] && mask[i2])) continue;

    const ax = px[i0]!;
    const ay = py[i0]!;
    const az = pz[i0]!;
    const e1x = px[i1]! - ax;
    const e1y = py[i1]! - ay;
    const e1z = pz[i1]! - az;
    const e2x = px[i2]! - ax;
    const e2y = py[i2]! - ay;
    const e2z = pz[i2]! - az;
    nx = e1y * e2z - e1z * e2y;
    ny = e1z * e2x - e1x * e2z;
    nz = e1x * e2y - e1y * e2x;
    // Math.sqrt 替掉 Math.hypot：三参 hypot 实测约 15ns/次（比 sqrt 慢 7 倍以上），
    // 这里法线各分量在 [-1,1]、边法线在 [-2,2]，不存在 hypot 要防的上溢问题。
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
    // NaN < 1e-12 是 false：坐标里混进 NaN 时法线会是 NaN，归一化后
    // 推出 NaN 外推向量，棱线整段飞掉。非有限值一律当退化跳过。
    if (!Number.isFinite(len) || len < 1e-12) continue;
    const invLen = 1 / len;
    nx *= invLen;
    ny *= invLen;
    nz *= invLen;
    const no = tri * 3;
    normals[no] = nx;
    normals[no + 1] = ny;
    normals[no + 2] = nz;

    // 三条边就地处理（原先是 addEdge 闭包；内联后省掉每三角 3 次跨函数传参）
    const c0 = canon ? canon[i0]! : i0;
    const c1 = canon ? canon[i1]! : i1;
    const c2 = canon ? canon[i2]! : i2;
    for (let e = 0; e < 3; e++) {
      const va = e === 0 ? c0 : e === 1 ? c1 : c2;
      const vb = e === 0 ? c1 : e === 1 ? c2 : c0;
      if (va === vb) continue;
      const lo = va < vb ? va : vb;
      const hi = va < vb ? vb : va;
      let h = Math.imul(lo, 73856093) ^ Math.imul(hi, 19349663);
      h ^= h >>> 16;
      let slot = h & edgeMask;
      while (true) {
        const eLo = edgeLo[slot]!;
        if (eLo === -1) {
          edgeLo[slot] = lo;
          edgeHi[slot] = hi;
          edgeVal[slot] = tri;
          break;
        }
        if (eLo === lo && edgeHi[slot] === hi) {
          const first = edgeVal[slot]!;
          if (first < 0) break;
          // 与首个共用该边的三角形比夹角（<= 与 THREE.EdgesGeometry 的 dot <= thresholdDot 口径严格一致）
          const fo = first * 3;
          const dot = nx * normals[fo]! + ny * normals[fo + 1]! + nz * normals[fo + 2]!;
          if (dot <= cosLimit) {
            // 两面的平均法线就是这条棱「往外」的方向；两面接近反向时退回当前面法线
            let ex = normals[fo]! + nx;
            let ey = normals[fo + 1]! + ny;
            let ez = normals[fo + 2]! + nz;
            const l = Math.sqrt(ex * ex + ey * ey + ez * ez);
            if (l > 1e-9) {
              const il = 1 / l;
              ex *= il;
              ey *= il;
              ez *= il;
            } else {
              ex = nx;
              ey = ny;
              ez = nz;
            }
            emit(lo, hi, ex, ey, ez);
            edgeVal[slot] = -1;
          } else {
            edgeVal[slot] = -2;
          }
          break;
        }
        slot = (slot + 1) & edgeMask;
      }
    }
  }

  // 只出现一次的边 = 边界边（洞口、女儿墙顶沿等），保留
  for (let slot = 0; slot < edgeCap; slot++) {
    const lo = edgeLo[slot]!;
    if (lo === -1) continue;
    const first = edgeVal[slot]!;
    if (first < 0) continue;
    const fo = first * 3;
    if (!emit(lo, edgeHi[slot]!, normals[fo]!, normals[fo + 1]!, normals[fo + 2]!)) break;
  }

  if (outLen === 0) return null;
  // 容量明显浪费时切精确长度，否则用视图，避免长寿命引用背着多余容量
  if (out.length - outLen > 65536 || out.length - outLen > outLen * 0.25) return out.slice(0, outLen);
  return out.subarray(0, outLen);
}
