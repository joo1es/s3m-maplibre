/**
 * 给 MapLibre 换正交投影（**实验性选配**，默认不启用）
 *
 * 背景：MapLibre v5 只提供 mercator / globe / vertical-perspective 三种投影，
 * `_setProjectionInternal` 是写死的 switch，官方明确不支持自定义 transform。
 * 所以这里不去替换 transform 类，而是在运行时**接管它的矩阵计算**：
 *
 *   Transform.calcMatrices()            ← 基类壳，只算像素相关常量
 *     └─ this._callbacks.calcMatrices() ← 固定为 `() => this._calcMatrices()`
 *          └─ MercatorTransform._calcMatrices()   ← 真正的投影矩阵链
 *
 * `_callbacks` 调的是 `this._calcMatrices()`（动态查表），所以覆盖实例上的
 * `_calcMatrices` 就能在原始计算之后把整条矩阵链按正交重算一遍。原始实现仍然
 * 照常执行——`_helper._nearZ / _farZ / _pixelPerMeter / cameraToCenterDistance`
 * 这些由它算好的中间量我们直接复用，不必自己复刻。
 *
 * ## 只改一件事：透视矩阵 → 正交矩阵
 *
 * 原链里 `n = perspective(fov, aspect, near, far)`，之后 view 变换（翻 y、后退
 * cameraToCenterDistance、roll/pitch/bearing 旋转、平移到中心）与派生矩阵都是
 * 在这一个 n 上做乘法。因此**只需要换掉 n 的构造**，其余逐字复刻即可。
 *
 * 正交矩阵取「中心平面等比」：让 z = -cameraToCenterDistance 那个平面上的点
 * 投影结果与透视完全一致。因为
 *   cameraToCenterDistance = 0.5 / tan(fov/2) * height
 * 所以这一平面上的正交缩放正好是 2/width、2/height——**中心平面上的像素就是
 * 世界单位**，瓦片边界天然落在整数像素上（这也是 deck.gl 的 OrthographicViewport
 * 的做法：`ortho(-w/2, w/2, -h/2, h/2)` + `scale = 2^zoom`）。
 *
 * ## 已知代价（选配的原因）
 *
 * - 地形高程 / fog 仍按透视语义推导，正交下会有偏差；
 *   注记（symbol_sdf / symbol_icon / circle）与 CPU 避让（CollisionIndex）通过齐次乘
 *   `camDist`（使 `projectedPoint.w ≡ cameraToCenterDistance`）已恢复 1:1 尺寸；
 *   `pixelMatrix` 已一起重算，`queryRenderedFeatures` 拾取基本可用。
 * - 与 maplibre-gl 内部实现强耦合（当前验证版本 5.24.0）。升级大版本必须重跑。
 * - `setProjection()` 会重建 transform 实例，patch 会丢失，需要在
 *   `projectiontransition` 之后重新安装（见 `enableMapLibreOrtho` 返回值）。
 */
import { Matrix4 } from 'three';

/** 只依赖运行时能读到的字段，避免和 maplibre 的类型定义死磕 */
type AnyTransform = Record<string, any> & {
  center?: { lng: number; lat: number };
  worldSize?: number;
  clipSpaceToPixelsMatrix?: ArrayLike<number>;
};

export interface MapLibreOrthoOptions {
  /** 是否立即生效，默认 true */
  enabled?: boolean;
  /** 首次接管时打印一行诊断（字段是否齐全、是否生效），默认 false */
  debug?: boolean;
}

const MERCATOR_MAX_LAT = 85.051129;
/** 略高于 MapLibre 的 maxMercatorHorizonAngle (89.25°)，防止 pitch → 90° 时 tan/1/cos 溢出 */
const MAX_ORTHO_PITCH_RAD = (89.5 * Math.PI) / 180;

function finiteOrZero(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** 纬度 → mercator y（0..1，北为小） */
function mercatorY(lat: number): number {
  const clamped = Math.max(-MERCATOR_MAX_LAT, Math.min(MERCATOR_MAX_LAT, lat));
  const s = Math.sin((clamped * Math.PI) / 180);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
}

function toMat4(m: Matrix4): Float64Array {
  return Float64Array.from(m.elements);
}

/** 读取 MapLibre v5 (_helper) / v6 (_cameraState) 统一的视锥与尺寸参数 */
function readTransformMetrics(t: AnyTransform) {
  const st = (t._cameraState ?? t._helper) as Record<string, any> | undefined;
  return {
    st,
    width: (st?.width ?? st?._width) as number,
    height: (st?.height ?? st?._height) as number,
    near: (st?.nearZ ?? st?._nearZ ?? t.nearZ ?? t._nearZ) as number,
    far: (st?.farZ ?? st?._farZ ?? t.farZ ?? t._farZ) as number,
    camDist: (st?.cameraToCenterDistance ?? t.cameraToCenterDistance) as number,
    ppm: (st?.pixelsPerMeter ?? st?._pixelPerMeter) as number,
    clipToPixels: t.clipSpaceToPixelsMatrix ?? st?.clipSpaceToPixelsMatrix,
    center: t.center ?? st?.center,
    worldSize: (t.worldSize ?? st?.worldSize) as number,
  };
}

/**
 * 把 transform 上已有的矩阵链按正交重算一遍。返回 false = 本帧条件不满足，
 * 保持原始（透视）结果。
 *
 * 结构完整复刻 `MercatorTransform._calcMatrices`，唯一区别是第一步的 n。
 */
export function applyOrthoMatrices(t: AnyTransform): boolean {
  const { st, width, height, near, far, camDist, ppm, clipToPixels, center, worldSize } =
    readTransformMetrics(t);

  if (
    !st ||
    !(width > 0) ||
    !(height > 0) ||
    !(camDist > 0) ||
    !(far > near) ||
    !(ppm > 0) ||
    !center ||
    !(worldSize > 0) ||
    !clipToPixels
  ) {
    return false;
  }

  const offset = t.centerOffset ?? { x: 0, y: 0 };
  const ox = finiteOrZero(offset.x);
  const oy = finiteOrZero(offset.y);
  const elevation = finiteOrZero(t.elevation);
  const roll = finiteOrZero(t.rollInRadians);
  const pitch = finiteOrZero(t.pitchInRadians);
  const bearing = finiteOrZero(t.bearingInRadians);
  // 注意单位：`_viewProjMatrix` / `_pixelMatrix` 吃的是**像素空间**（mercator ×
  // worldSize），不是 0..1 的 mercator —— 证据是 `_mercatorMatrix = viewProj ×
  // scale(worldSize)`，那份才是给 0..1 输入用的。写成 0..1 时中心点仍然正确
  // （偏差被平移到中心抵消），所以容易漏，但所有偏移量都会错 worldSize 倍。
  const mx = ((center.lng + 180) / 360) * worldSize;
  const my = mercatorY(center.lat) * worldSize;

  // 正交裁剪深度范围（单位：视图空间像素）：
  // MapLibre 算出的 `near`（硬编码 height/50 > 0）和 `far` 是按透视视锥推导的。
  // 正交视线彼此平行、没有近大远小，高 pitch（> ~71°）下屏幕下半部的地面会沿
  // `z_view = y1 * tan(pitch) - camDist` 冲到相机前方乃至相机背后（z_view > -near），
  // 直接沿用正数 `near` 会把近处底图与建筑硬切掉，且连带触发 `coveringTiles` 视锥剔除；
  // 极端 pitch / roll / padding 下远端也可能撞上透视 `far`。
  // 正交投影没有 z = 0 透视除零奇点，深度缓冲呈线性，允许 `orthoNear < 0`（置于相机后方）：
  //   - `y1Max` 为视口四角反旋 roll 后在 pitch 作用轴上的最大半跨度（像素）；
  //   - `groundHalfZ = y1Max * tan(|pitch|)` 覆盖整个视口内的地面深度跨度；
  //   - 额外预留 `y1Max / cos(|pitch|)` 覆盖前景/远景高层建筑与地形高程（相当于屏幕半高像素的立体余量）。
  const halfViewW = width * 0.5 + Math.abs(ox);
  const halfViewH = height * 0.5 + Math.abs(oy);
  const y1Max = halfViewW * Math.abs(Math.sin(roll)) + halfViewH * Math.abs(Math.cos(roll));
  const absPitch = Math.min(Math.abs(pitch), MAX_ORTHO_PITCH_RAD);
  const halfDepthSpan = y1Max * Math.tan(absPitch) + y1Max / Math.cos(absPitch);
  const orthoNear = Math.min(near, camDist - halfDepthSpan);
  const orthoFar = Math.max(far, camDist + halfDepthSpan);

  // ---- 唯一改动处：正交而非透视 ----------------------------------------
  // 标准 ortho，x/y 缩放 2/w、2/h 保证中心平面与透视完全重合（见文件头）。
  //
  // centerOffset 的**符号**必须按透视的推导来，不能照抄字面：
  // 透视把它写进 n[8] / n[9]（列主序 = 行 0/1 的第 z 列），clip.x 因此多出
  // `n[8] * z_view` 这一项，而中心平面的 z_view = -camDist、w 也正好是 camDist：
  //   x_ndc = (-ox·2/W) · (-camDist) / camDist = +2·ox/W
  //   y_ndc = ( oy·2/H) · (-camDist) / camDist = -2·oy/H
  // camDist 正好约掉，所以正交这边只要把这**同一个** ndc 位移写进平移项
  // （第 12/13 位，w = 1）即可。写成 `-2ox/W` 会与透视方向相反 —— 表现是
  // `setPadding()` 之后整幅图朝反方向平移 2·centerOffset。
  // 齐次缩放 camDist（整矩阵乘 camDist，第 4 行变为 (0, 0, 0, camDist)）：
  // 透视除法 (c·x, c·y, c·z, c) → (x, y, z) 后 NDC 与深度完全不变，但令 projectedPoint.w
  // 恒等于 cameraToCenterDistance（与透视中心平面同口径）：
  //   - MapLibre 注记着色器（symbol_sdf / symbol_icon / symbol_text_and_icon）计算
  //     distance_ratio = camDist / w（或 w / camDist）→ 恒为 1.0，perspective_ratio ≡ 1.0，
  //     避免 w=1 时面向视口文字/图标被顶爆到 4×、平贴地面注记缩半且 SDF gamma_scale 失真；
  //   - CPU 侧避让（CollisionIndex.getPerspectiveRatio，无 4× 上限）与 circle 图层半径缩放
  //     同样依赖 projectedPoint.w / camDist，一并恢复正常 1:1 尺寸。
  const n = new Matrix4().set(
    (2 * camDist) / width,
    0,
    0,
    (2 * ox * camDist) / width,
    0,
    (2 * camDist) / height,
    0,
    (-2 * oy * camDist) / height,
    0,
    0,
    (-2 * camDist) / (orthoFar - orthoNear),
    (-(orthoFar + orthoNear) * camDist) / (orthoFar - orthoNear),
    0,
    0,
    0,
    camDist
  );
  // `projectionMatrix` 只含投影本身（不含 view），后面 view 链另算
  const projection = n.clone();

  // ---- 以下逐字复刻 MapLibre 的 view 链（都是右乘 = three 的 multiply）----
  n.multiply(new Matrix4().makeScale(1, -1, 1));
  n.multiply(new Matrix4().makeTranslation(0, 0, -camDist));
  n.multiply(new Matrix4().makeRotationZ(-roll));
  n.multiply(new Matrix4().makeRotationX(pitch));
  n.multiply(new Matrix4().makeRotationZ(-bearing));
  n.multiply(new Matrix4().makeTranslation(-mx, -my, 0));

  const mercatorMatrix = n.clone().multiply(new Matrix4().makeScale(worldSize, worldSize, worldSize));

  const pixelView = n.clone().multiply(new Matrix4().makeScale(1, 1, ppm));
  const pixelMatrix = new Matrix4().fromArray(clipToPixels as number[]).multiply(pixelView);

  // 像素矩阵之后还要沿相机 z 抬高 elevation，得到真正喂给渲染的 viewProj（必须保留 pixelView 的 ppm 垂直米制缩放）
  const viewProj = pixelView.clone().multiply(new Matrix4().makeTranslation(0, 0, -elevation));
  const pixelMatrix3D = new Matrix4().fromArray(clipToPixels as number[]).multiply(viewProj);

  // 对齐版：抵消半像素偏移，避免符号层抖动
  const halfW = (width % 2) / 2;
  const halfH = (height % 2) / 2;
  const cosB = Math.cos(bearing);
  const sinB = Math.sin(-bearing);
  const sx = mx - Math.round(mx) + cosB * halfW + sinB * halfH;
  const sy = my - Math.round(my) + cosB * halfH + sinB * halfW;
  const aligned = viewProj
    .clone()
    .multiply(new Matrix4().makeTranslation(sx > 0.5 ? sx - 1 : sx, sy > 0.5 ? sy - 1 : sy, 0));

  const invViewProj = viewProj.clone().invert();
  const pixelMatrixInverse = pixelMatrix.clone().invert();

  // ---- 写回（支持 MapLibre v5 挂在 t，MapLibre v6 挂在 currentTransform）-----
  const targets = [t];
  const cur = t._projection?.currentTransform;
  if (cur && cur !== t) targets.push(cur);

  for (const target of targets) {
    target._projectionMatrix = toMat4(projection);
    target._invProjMatrix = toMat4(projection.clone().invert());
    target._mercatorMatrix = toMat4(mercatorMatrix);
    target._pixelMatrix = toMat4(pixelMatrix);
    target._pixelMatrix3D = toMat4(pixelMatrix3D);
    target._viewProjMatrix = toMat4(viewProj);
    target._invViewProjMatrix = toMat4(invViewProj);
    target._alignedProjMatrix = toMat4(aligned);
    target._pixelMatrixInverse = toMat4(pixelMatrixInverse);
    target._cameraPosition = unprojectCamera(invViewProj);
    target._clearMatrixCaches?.();
  }
  return true;
}

/** clip 空间 (0,0,-1,1) 经逆 viewProj 反投影得到相机世界坐标 */
function unprojectCamera(invViewProj: Matrix4): [number, number, number] {
  const e = invViewProj.elements;
  // (x, y, z, w) = (0, 0, -1, 1) → 每行只剩 e[8]、e[12] 两项
  const x = -e[8] + e[12];
  const y = -e[9] + e[13];
  const z = -e[10] + e[14];
  const w = -e[11] + e[15] || 1;
  return [x / w, y / w, z / w];
}

/**
 * 在指定地图上安装正交投影接管。返回一个「重新安装」函数：
 * `setProjection()` 会重建 transform，之后需要调用它补上 patch。
 */
export function enableMapLibreOrtho(
  map: { transform?: unknown; _camera?: { projectedCamera?: unknown; transform?: unknown } },
  options: MapLibreOrthoOptions = {}
): { setEnabled: (on: boolean) => void; reinstall: () => void; dispose: () => void } {
  let enabled = options.enabled ?? true;

  const getTransform = (): AnyTransform | null => {
    const cam = (map as any)._camera;
    return (cam?.projectedCamera ?? cam?.transform ?? (map as any).transform) as AnyTransform | null;
  };

  /**
   * Globe 投影下不能接管：正交那套推导假设的是**平面墨卡托**（世界坐标在相机
   * 前方的一个平面上），而 GlobeTransform 会把世界坐标卷成球面、并按视点切换
   * `currentTransform`。照原样套上去得到的是「平铺的地图叠在球上」，比不接管还糟。
   * v5 起 `transform.projection.name === 'globe'` 能直接认出来。
   */
  const isGlobe = (t: AnyTransform | null): boolean => {
    const name = (t as { projection?: { name?: unknown } } | null)?.projection?.name;
    return typeof name === 'string' && name.toLowerCase() === 'globe';
  };

  let globeWarned = false;

  interface OrthoPatchState {
    enabled: boolean;
    origFn: () => void;
    refs: number;
    handles: Map<symbol, boolean>;
    reported?: boolean;
  }

  const handleKey = Symbol('s3mOrthoHandle');
  const syncAggregateEnabled = (state: OrthoPatchState): void => {
    let any = false;
    for (const v of state.handles.values()) {
      if (v) {
        any = true;
        break;
      }
    }
    state.enabled = any;
  };

  const detachTransform = (t: AnyTransform | null): void => {
    if (!t) return;
    const state = (t as any).__s3mOrtho as OrthoPatchState | undefined;
    if (!state) return;
    state.handles.delete(handleKey);
    state.refs = Math.max(0, state.refs - 1);
    if (state.refs > 0) {
      syncAggregateEnabled(state);
      if (typeof t._calcMatrices === 'function') t._calcMatrices();
      (map as any).triggerRepaint?.();
      return;
    }
    t._calcMatrices = state.origFn;
    delete (t as any).__s3mOrtho;
    if (typeof t._calcMatrices === 'function') t._calcMatrices();
    (map as any).triggerRepaint?.();
  };

  const install = (): void => {
    const t = getTransform();
    if (!t || typeof t._calcMatrices !== 'function') {
      console.warn('[s3m] 当前 maplibre 版本没有可接管的 _calcMatrices，正交不可用');
      return;
    }
    if (isGlobe(t)) {
      if (!globeWarned) {
        globeWarned = true;
        console.warn('[s3m] 当前为 globe 投影，正交接管不受支持（本帧保持透视）');
      }
      return;
    }
    if (countedTransform && countedTransform !== t) {
      detachTransform(countedTransform);
      countedTransform = null;
    }
    const state = (t as any).__s3mOrtho as OrthoPatchState | undefined;
    if (state) {
      state.handles.set(handleKey, enabled);
      syncAggregateEnabled(state);
      if (countedTransform !== t) {
        state.refs++;
        countedTransform = t;
      }
      return;
    }
    const origFn = t._calcMatrices;
    const handles = new Map<symbol, boolean>([[handleKey, enabled]]);
    (t as any).__s3mOrtho = { enabled, origFn, refs: 1, handles } satisfies OrthoPatchState;
    countedTransform = t;
    t._calcMatrices = function (this: AnyTransform) {
      origFn.call(this);
      // 运行中切到 globe（setProjection 之后同一个 transform 也可能被复用）：
      // 这时候再套正交会把球面卷曲算进平面矩阵，整幅地图搓成一片
      const on = (this as any).__s3mOrtho?.enabled && !isGlobe(this);
      const ok = on ? applyOrthoMatrices(this) : false;
      const dbg = (this as any).__s3mOrtho;
      if (on && options.debug && !dbg.reported) {
        dbg.reported = true;
        const m = readTransformMetrics(this);
        // 只在首次生效/失败时打一行，方便确认接管是否真的装上
        console.info(
          `[s3m] MapLibre 正交接管 ${ok ? '已生效' : '未生效'} · helper=${!!m.st} ` +
            `ws=${this.worldSize} size=${m.width}x${m.height} ` +
            `camDist=${m.camDist} ppm=${m.ppm} ` +
            `near=${m.near} far=${m.far} clip=${!!m.clipToPixels}`
        );
      }
    };
  };

  let countedTransform: AnyTransform | null = null;
  install();

  return {
    setEnabled: (on: boolean) => {
      enabled = on;
      const t = getTransform();
      const state = t && ((t as any).__s3mOrtho as OrthoPatchState | undefined);
      if (state) {
        state.handles.set(handleKey, on);
        syncAggregateEnabled(state);
      } else {
        install();
      }
      // 矩阵是惰性的：只有 transform 变化（pan/zoom/pitch）时才重算，开关切换本身
      // 不会触发。这里主动跑一次，否则「打开正交」要等用户拖一下地图才看得到效果。
      const tt = getTransform();
      if (typeof tt?._calcMatrices === 'function') tt._calcMatrices();
      (map as any).triggerRepaint?.();
    },
    reinstall: () => {
      install();
      // 矩阵是惰性算的：`setProjection()` 换掉 transform 之后，新 transform 的
      // 矩阵**已经按透视算过一遍**了，只补 patch 不重算的话，画面会一直停在旧投影，
      // 直到用户随手拖一下地图（这也是「重新安装后没反应」的全部原因）。
      const t = getTransform();
      if (typeof t?._calcMatrices === 'function') t._calcMatrices();
      (map as any).triggerRepaint?.();
    },
    dispose: () => {
      const prev = countedTransform;
      countedTransform = null;
      detachTransform(prev);
    },
  };
}
