/**
 * 单体自定义样式、专题图着色、业务过滤与状态纹理管理器
 *
 * 负责：
 * 1. 单体（SMID）自定义颜色、独立拔高、平移与显隐控制
 * 2. 专题图分析（按业务字段分段着色、连续插值着色、字段过滤、高度拉伸）
 * 3. 2 行状态纹理（uBatchTex）的烘焙与 GPU 上传：
 *    - Row 0: [R, G, B, elevation / hidden(远端点哨兵)]
 *    - Row 1: [translationX, translationY, translationZ, opacity]
 *      约定：alpha 0 = 无单体透明覆盖（shader 不乘），(0,1) 开区间为实际透明度，
 *      opacity <= 0 等价 hidden（走 Row 0 的 -1 隐藏位）
 * 4. 批次冲突审计（auditBatches）
 */
import * as THREE from 'three';
import {
  resolveFeature,
  measureSegments,
  buildAttributes,
  pickEntryId,
} from '../core/FeatureInfo.js';
import type { AttributeQuery, AttributeRow } from '../core/AttributeQuery.js';
import type { StyledMaterial } from './StyleMaterial.js';
import { FEATURE_HIDDEN_SENTINEL, restoreBaseBlendState } from './StyleMaterial.js';

export interface GPUPathOptions {
  /** 绑定的路径索引 ID（0, 1, 2...） */
  pathId: number;
  /** 进度的运动速率（归一化进度/秒，例如 0.05 即 20 秒一圈；为 0 则靠 progress/phase 驱动） */
  speed?: number;
  /** 初始相位 / 进度偏移（0.0 ~ 1.0） */
  phase?: number;
  /** 循环模式：'loop'（循环，默认） | 'pingpong'（往返） | 'clamp'（单次到达终点停止） */
  loop?: 'loop' | 'pingpong' | 'clamp' | boolean;
  /** 是否根据路径切线自动旋转朝向（偏航角 yaw，默认 true） */
  autoHeading?: boolean;
}

export type RotationInput =
  | number
  | [number, number, number]
  | [number, number, number, number]
  | THREE.Euler
  | THREE.Quaternion
  | THREE.Matrix3
  | THREE.Matrix4;

export interface FeatureStyle {
  /** 自定义单体颜色 */
  color?: string;
  /** 自定义单体独立拔高高度（米，垂直方向） */
  elevation?: number;
  /** 自定义单体三维平移偏移量 [dx, dy, dz]（米） */
  translation?: [number, number, number];
  /** 自定义单体透明度（0~1，batch 粒度；<= 0 等价 hidden，1 / 不传 = 不覆盖） */
  opacity?: number;
  /** 是否隐藏该单体 */
  hidden?: boolean;
  /**
   * 单体姿态旋转：纯数字（绕 Z 轴弧度）| [rx,ry,rz] 欧拉角 | [x,y,z,w] 四元数 |
   * THREE.Euler | THREE.Quaternion | THREE.Matrix3 | THREE.Matrix4
   */
  rotation?: RotationInput;
  /** 旋转中心轴心点 [px, py, pz]（局部坐标，默认 [0, 0, 0]） */
  pivot?: [number, number, number];
  /** GPU 路径动画配置 */
  gpuPath?: GPUPathOptions;
}

export type RotationMatrix9 = [
  number, number, number, // Row 0: R00, R01, R02
  number, number, number, // Row 1: R10, R11, R12
  number, number, number  // Row 2: R20, R21, R22
];

const _scratchMat4 = new THREE.Matrix4();
const _scratchEuler = new THREE.Euler();
const _scratchQuat = new THREE.Quaternion();
const _scratchColor = new THREE.Color();

function mat4FromRotation(rot: RotationInput): THREE.Matrix4 | null {
  if (Array.isArray(rot)) {
    if (rot.length === 3) return _scratchMat4.makeRotationFromEuler(_scratchEuler.set(rot[0], rot[1], rot[2]));
    if (rot.length === 4) return _scratchMat4.makeRotationFromQuaternion(_scratchQuat.set(rot[0], rot[1], rot[2], rot[3]));
    return null;
  }
  if (rot instanceof THREE.Euler) return _scratchMat4.makeRotationFromEuler(rot);
  if (rot instanceof THREE.Quaternion) return _scratchMat4.makeRotationFromQuaternion(rot);
  if (rot instanceof THREE.Matrix3) return _scratchMat4.setFromMatrix3(rot);
  if (rot instanceof THREE.Matrix4) return rot;
  return null;
}

/** 将各类旋转表示统一解析为 3x3 行优先矩阵数组 */
export function resolveRotationMatrix(rot?: RotationInput | null): RotationMatrix9 | null {
  if (rot == null) return null;
  if (typeof rot === 'number') {
    const c = Math.cos(rot), s = Math.sin(rot);
    return [c, -s, 0, s, c, 0, 0, 0, 1];
  }
  if (rot instanceof THREE.Matrix3) {
    const e = rot.elements;
    return [e[0], e[3], e[6], e[1], e[4], e[7], e[2], e[5], e[8]];
  }
  const m = mat4FromRotation(rot);
  if (!m) return null;
  const e = m.elements;
  return [e[0], e[4], e[8], e[1], e[5], e[9], e[2], e[6], e[10]];
}

/** 提取欧拉角 [rx, ry, rz]（弧度）用于动画插值 */
export function extractEulerAngles(rot?: RotationInput | null): [number, number, number] {
  if (rot == null) return [0, 0, 0];
  if (typeof rot === 'number') return [0, 0, rot];
  if (Array.isArray(rot) && rot.length === 3) return [rot[0], rot[1], rot[2]];
  if (rot instanceof THREE.Euler) return [rot.x, rot.y, rot.z];
  if (rot instanceof THREE.Quaternion) {
    _scratchEuler.setFromQuaternion(rot);
    return [_scratchEuler.x, _scratchEuler.y, _scratchEuler.z];
  }
  const m = mat4FromRotation(rot);
  if (!m) return [0, 0, 0];
  _scratchEuler.setFromRotationMatrix(m);
  return [_scratchEuler.x, _scratchEuler.y, _scratchEuler.z];
}

export interface ColorByFieldOptions {
  field: string;
  colors?: string[] | { [key: string]: string };
  defaultColor?: string;
  nullColor?: string;
  ramp?: string[];
  stops?: number;
  smids?: number[];
}

export interface ThematicLegendEntry {
  color: string;
  label: string;
  count: number;
  min?: number;
  max?: number;
}

export interface ThematicResult {
  field: string;
  type: 'discrete' | 'continuous';
  matched: number;
  missing: number;
  legend: ThematicLegendEntry[];
}

export interface BatchConflict {
  datasetId: string;
  batchId: number;
  smids: number[];
}

export interface BatchAudit {
  smids: number;
  batches: number;
  conflicts: BatchConflict[];
  conflictingSmids: number;
}

export interface FieldFilterOptions {
  field: string;
  mode?: 'keep' | 'hide' | 'drop';
  values?: Array<string | number>;
  min?: number;
  max?: number;
  keep?: (value: string | number | null, row: AttributeRow) => boolean;
  onMissing?: 'keep' | 'hide' | 'drop';
  smids?: number[];
}

export interface FieldFilterResult {
  field: string;
  mode: 'keep' | 'hide' | 'drop';
  matched: number;
  hidden: number[];
}

export interface FieldElevationOptions {
  field: string;
  scale?: number;
  offset?: number;
  max?: number;
  map?: (value: number, range: { min: number; max: number }) => number;
  smids?: number[];
}

export interface FieldElevationResult {
  field: string;
  matched: number;
  missing: number;
  min: number;
  max: number;
  appliedMax: number;
}

export interface S3MFilter {
  include?: number[];
  exclude?: number[];
  predicate?: (attrs: { smid: number; [key: string]: unknown }) => boolean;
  minHeight?: number;
  maxHeight?: number;
}

function styledMaterialOf(mesh: THREE.Mesh): StyledMaterial | null {
  const m = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
  const styled = m as StyledMaterial | undefined;
  return styled?.userData?.isStyled ? styled : null;
}

const DEFAULT_RAMP = ['#3b82f6', '#10b981', '#f59e0b', '#ef4444'];
const DEFAULT_PALETTE = [
  '#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#06b6d4', '#84cc16',
];

function sampleRamp(stops: THREE.Color[], t: number): THREE.Color {
  if (stops.length === 0) return new THREE.Color(0x64748b);
  if (stops.length < 2) return stops[0].clone();
  const clamped = Math.min(1, Math.max(0, t));
  const scaled = clamped * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(scaled));
  return stops[i].clone().lerp(stops[i + 1], scaled - i);
}

function matchFieldValue(
  value: string | number | null,
  row: AttributeRow,
  options: FieldFilterOptions
): boolean {
  if (options.keep && !options.keep(value, row)) return false;
  if (options.values?.length) {
    const text = value == null ? '' : String(value);
    if (!options.values.some((v) => String(v) === text)) return false;
  }
  if (options.min != null || options.max != null) {
    const num = Number(value);
    if (!Number.isFinite(num)) return false;
    if (options.min != null && num < options.min) return false;
    if (options.max != null && num > options.max) return false;
  }
  if (!options.keep && !options.values?.length && options.min == null && options.max == null) {
    return value != null && String(value) !== '';
  }
  return true;
}

function formatNumber(v: number): string {
  if (!Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  if (abs >= 100) return v.toFixed(0);
  if (abs >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

export class FeatureStyleManager {
  readonly featureStyles = new Map<number, FeatureStyle>();
  thematicColors = new Map<number, string>();
  thematicElevation = new Map<number, number>();
  thematicField: string | null = null;
  elevationField: string | null = null;

  filter: S3MFilter | null = null;
  fieldFilter: { field: string; mode: 'keep' | 'drop'; matched: Set<number> } | null = null;

  private readonly _meshBatchTextures = new WeakMap<
    THREE.Mesh,
    {
      texture: THREE.DataTexture;
      data: Float32Array;
      texture2?: THREE.DataTexture;
      data2?: Float32Array;
      width: number;
      hasActive2?: boolean;
      hasFade2?: boolean;
      /** 已完成一次全量烘焙且 data 与当前非局部状态一致时为 true，允许单 SMID O(1) 局部覆写 */
      baked?: boolean;
      pickInfoRef?: object;
      /** 每 batchId 标志位：bit0=active，bit1=fade */
      batchFlags?: Uint8Array;
      activeCount?: number;
      fadeCount?: number;
    }
  >();
  /** 缓存每份 pickInfo 的解析摘要（maxBatch + 展开列表 + smid→batchId 索引），按 keyCount 校验防止原地增删键时脏读 */
  private readonly _pickInfoCache = new WeakMap<
    object,
    {
      keyCount: number;
      maxBatch: number;
      entries: Array<{ smid: number; batchId: number; segments?: Array<{ vertexOffset: number; vertexCount: number }> }>;
      smidToBatch: Map<number, number>;
      batchOwnerCount: Int32Array;
    }
  >();
  private readonly _markedMeshes = new Set<THREE.Mesh>();
  private _dirtyAll = false;
  private _flushScheduled = false;
  private readonly _dirtySmids = new Set<number>();
  private _forceFullRebake = false;
  private _pendingIncrementalSmids: Set<number> | null = null;
  private readonly _flushSmidScratch = new Set<number>();
  private _batchConflictWarned = false;
  /** crossFade 在途：此时 blend 状态由双纹理流程独占，微任务冲刷不许抢回去 */
  private _crossFading = false;

  constructor(
    private readonly _getLayerFloorHeight: () => number,
    private readonly _triggerRepaint: () => void,
    private readonly _onStyleChanged: () => void,
    private readonly _getAllMeshes?: () => Iterable<THREE.Mesh>,
    private readonly _applyOverrideHook?: (mesh: THREE.Mesh) => void,
    /**
     * 图层自身是否处于半透明状态。
     *
     * 以前这里读 `material.opacity` 来判断「要不要把 transparent 还原」——自从全局
     * 透明度改走共享 `uOpacity` 之后，`material.opacity` 不再等于图层透明度，
     * 再读它就会在图层半透明时把材质错判成不透明、把整层透明效果抹掉。
     */
    private readonly _isLayerTransparent: () => boolean = () => false
  ) {}

  /**
   * 该网格的「基础透明度」：数据集覆盖优先于图层。
   *
   * 数据集可以有自己的 `opacity`（见 `DatasetStyle`），此时它的混合开关由数据集
   * 说了算 —— 这里若继续按图层判定，会把半透明数据集踩回不透明（alpha 直接失效）。
   */
  private _baseTransparent(mat: THREE.Material): boolean {
    const ud = mat.userData as { s3mDatasetOpacity?: number; s3mOpts?: { transparent?: boolean } };
    if (ud.s3mDatasetOpacity !== undefined) return ud.s3mDatasetOpacity < 0.999;
    // 材质自身可能是 blend / 顶点 alpha 透明，不能只看图层
    return ud.s3mOpts?.transparent === true || this._isLayerTransparent();
  }

  private _notify(meshes?: Iterable<THREE.Mesh>, styleChanged = true): void {
    this._forceFullRebake = true;
    this._dirtySmids.clear();
    this._scheduleMark(meshes);
    if (styleChanged) this._onStyleChanged();
    this._triggerRepaint();
  }

  private _notifySmids(smids: number | number[], meshes?: Iterable<THREE.Mesh>): void {
    if (!this._forceFullRebake) {
      if (typeof smids === 'number') {
        this._dirtySmids.add(smids);
      } else if (smids.length <= 16) {
        for (let i = 0; i < smids.length; i++) this._dirtySmids.add(smids[i]!);
      } else {
        this._forceFullRebake = true;
        this._dirtySmids.clear();
      }
      if (this._dirtySmids.size > 16) {
        this._forceFullRebake = true;
        this._dirtySmids.clear();
      }
    }
    this._scheduleMark(meshes);
    this._onStyleChanged();
    this._triggerRepaint();
  }

  private _resolveFieldTargets(
    options: { smids?: number[] },
    query: AttributeQuery | null,
    loadedSmids: number[]
  ): number[] {
    if (!query) {
      throw new Error('[s3m] 未配置业务属性数据源，先调用 setAttributeSource() 或构造时传 attributes');
    }
    return options.smids?.length ? [...new Set(options.smids)] : loadedSmids;
  }

  setFeatureStyle(smid: number, style: FeatureStyle, meshes?: Iterable<THREE.Mesh>): void {
    this.featureStyles.set(smid, style);
    this._notifySmids(smid, meshes);
  }

  setFeaturesStyle(smids: number[], style: FeatureStyle, meshes?: Iterable<THREE.Mesh>): void {
    for (const smid of smids) this.featureStyles.set(smid, style);
    this._notifySmids(smids, meshes);
  }

  getFeatureStyle(smid: number): FeatureStyle | null {
    return this.featureStyles.get(smid) ?? null;
  }

  getFeatureEffectiveOffset(smid: number | null): {
    translation?: [number, number, number];
    elevation?: number;
    rotation?: FeatureStyle['rotation'];
    pivot?: [number, number, number];
  } {
    if (smid == null) return {};
    const st = this.featureStyles.get(smid);
    const elev = st?.elevation ?? this.thematicElevation.get(smid);
    return {
      translation: st?.translation,
      elevation: elev,
      rotation: st?.rotation,
      pivot: st?.pivot,
    };
  }

  getFeatureStyles(): Map<number, FeatureStyle> {
    return new Map(this.featureStyles);
  }

  removeFeatureStyle(smid: number, meshes?: Iterable<THREE.Mesh>): void {
    if (this.featureStyles.delete(smid)) this._notifySmids(smid, meshes);
  }

  clearFeatureStyles(): void {
    if (this.featureStyles.size > 0) {
      this.featureStyles.clear();
      this._notify();
    }
  }

  setThematicColors(colors: Map<number, string> | null, field = 'custom'): void {
    this.thematicColors = colors && colors.size > 0 ? new Map(colors) : new Map();
    this.thematicField = this.thematicColors.size > 0 ? field : null;
    this._notify(undefined, false);
  }

  clearThematicColors(): void {
    if (this.thematicColors.size === 0) return;
    this.thematicColors = new Map();
    this.thematicField = null;
    this._notify(undefined, false);
  }

  setThematicElevation(elevations: Map<number, number> | null, field = 'custom'): void {
    this.thematicElevation =
      elevations && elevations.size > 0
        ? new Map([...elevations].filter(([, h]) => Number.isFinite(h) && h > 0))
        : new Map();
    this.elevationField = this.thematicElevation.size > 0 ? field : null;
    this._notify();
  }

  clearThematicElevation(): void {
    if (this.thematicElevation.size === 0) return;
    this.thematicElevation = new Map();
    this.elevationField = null;
    this._notify();
  }

  setFilter(filter: S3MFilter | null, uniforms: any): void {
    this.filter = filter;
    if (filter && (filter.minHeight != null || filter.maxHeight != null)) {
      if (uniforms.uFilterMinZ) uniforms.uFilterMinZ.value = filter.minHeight ?? -99999;
      if (uniforms.uFilterMaxZ) uniforms.uFilterMaxZ.value = filter.maxHeight ?? 99999;
      if (uniforms.uFilterHeightActive) uniforms.uFilterHeightActive.value = 1;
    } else if (uniforms.uFilterHeightActive) {
      uniforms.uFilterHeightActive.value = 0;
    }
    this._notify();
  }

  clearFilter(uniforms: any): void {
    this.setFilter(null, uniforms);
  }

  async colorByField(
    options: ColorByFieldOptions,
    query: AttributeQuery | null,
    loadedSmids: number[]
  ): Promise<ThematicResult> {
    const all = this._resolveFieldTargets(options, query, loadedSmids);
    if (!all.length) {
      this.clearThematicColors();
      return { field: options.field, type: 'discrete', matched: 0, missing: 0, legend: [] };
    }

    const rows: Map<number, AttributeRow> = await query!.queryBySmids(all);
    const numericValues: Array<{ smid: number; val: number }> = [];
    const stringValues: Array<{ smid: number; val: string }> = [];

    for (const smid of all) {
      const r = rows.get(smid);
      const raw = r ? r[options.field] : undefined;
      if (raw == null || raw === '') continue;
      const num = Number(raw);
      if (Number.isFinite(num)) numericValues.push({ smid, val: num });
      else stringValues.push({ smid, val: String(raw) });
    }

    const isNumeric = numericValues.length >= stringValues.length && numericValues.length > 0;
    const colors = new Map<number, string>();
    const legend: ThematicLegendEntry[] = [];
    const defCol = options.defaultColor ?? '#64748b';
    const nullCol = options.nullColor ?? '#334155';

    if (isNumeric) {
      // Math.min(...vals) 在 10 万+ 元素上会爆栈（参数个数超过引擎上限）
      let min = Infinity;
      let max = -Infinity;
      for (const v of numericValues) {
        if (!Number.isFinite(v.val)) continue;
        if (v.val < min) min = v.val;
        if (v.val > max) max = v.val;
      }
      if (!Number.isFinite(min) || !Number.isFinite(max)) {
        min = 0;
        max = 0;
      }
      const span = max - min || 1;
      // 空 ramp 会让 sampleRamp 拿到空 stops；回到默认色带，不崩
      const ramp = options.ramp?.length ? options.ramp : DEFAULT_RAMP;
      const stops = ramp.map((c) => new THREE.Color(c));
      const count = Number.isFinite(options.stops) ? Math.max(2, Math.floor(options.stops!)) : 5;

      for (let i = 0; i < count; i++) {
        const t0 = i / count;
        const t1 = (i + 1) / count;
        const col = sampleRamp(stops, (t0 + t1) / 2);
        const low = min + t0 * span;
        const high = min + t1 * span;
        legend.push({
          color: `#${col.getHexString()}`,
          label: `${formatNumber(low)} ~ ${formatNumber(high)}`,
          count: 0,
          min: low,
          max: high,
        });
      }

      for (const { smid, val } of numericValues) {
        const t = Math.min(1, Math.max(0, (val - min) / span));
        const idx = Math.min(count - 1, Math.floor(t * count));
        const c = legend[idx].color;
        colors.set(smid, c);
        legend[idx].count++;
      }
    } else {
      const distinct = new Map<string, number>();
      for (const { val } of stringValues) {
        distinct.set(val, (distinct.get(val) ?? 0) + 1);
      }
      const sorted = [...distinct.entries()].sort((a, b) => b[1] - a[1]);
      // 空 colors 会让 palette[i % 0] 取到 undefined，legend 里写进 undefined 颜色
      const palette = Array.isArray(options.colors) && options.colors.length ? options.colors : DEFAULT_PALETTE;
      const mapConfig = !Array.isArray(options.colors) && options.colors ? options.colors : null;

      for (let i = 0; i < sorted.length; i++) {
        const [val, cnt] = sorted[i];
        const c = mapConfig?.[val] ?? palette[i % palette.length];
        legend.push({ color: c, label: val, count: cnt });
      }
      const labelToColor = new Map(legend.map((e) => [e.label, e.color]));
      for (const { smid, val } of stringValues) {
        colors.set(smid, labelToColor.get(val) ?? defCol);
      }
    }

    let missing = 0;
    for (const smid of all) {
      if (!colors.has(smid)) {
        colors.set(smid, nullCol);
        missing++;
      }
    }
    if (missing > 0) {
      legend.push({ color: nullCol, label: '无数据 / 缺失', count: missing });
    }

    this.setThematicColors(colors, options.field);
    return {
      field: options.field,
      type: isNumeric ? 'continuous' : 'discrete',
      matched: all.length - missing,
      missing,
      legend,
    };
  }

  async filterByField(
    options: FieldFilterOptions,
    query: AttributeQuery | null,
    loadedSmids: number[]
  ): Promise<FieldFilterResult> {
    const all = this._resolveFieldTargets(options, query, loadedSmids);
    const mode = options.mode ?? 'keep';
    const onMissing = options.onMissing ?? 'drop';
    const isKeep = mode === 'keep';
    const result: FieldFilterResult = { field: options.field, mode, matched: 0, hidden: [] };

    if (!all.length) {
      this.fieldFilter = null;
      this.markOverridesDirty();
      return result;
    }

    const rows: Map<number, AttributeRow> = await query!.queryBySmids(all);
    const matched = new Set<number>();
    for (const smid of all) {
      const row = rows.get(smid);
      if (!row) {
        // matched 在 keep 模式下是「要保留的」，在 hide/drop 模式下是「要隐藏的」。
        // 所以 onMissing 的含义必须跟着 mode 翻转：keep 模式 onMissing='keep' 才加进
        // matched，hide/drop 模式 onMissing='hide'/'drop' 才加进 matched。
        // 原先无条件 `onMissing === 'keep' → matched.add` 会把缺失单体在 hide 模式下
        // 当成「命中待隐藏」反而全藏起来（或反过来全保留），语义正好反了。
        if (isKeep ? onMissing === 'keep' : onMissing !== 'keep') matched.add(smid);
        continue;
      }
      if (matchFieldValue(row[options.field] ?? null, row, options)) matched.add(smid);
    }
    result.matched = matched.size;
    this.fieldFilter = matched.size || isKeep ? { field: options.field, mode: isKeep ? 'keep' : 'drop', matched } : null;
    result.hidden = all.filter((smid) => (isKeep ? !matched.has(smid) : matched.has(smid)));

    this._notify();
    return result;
  }

  clearFieldFilter(): void {
    if (!this.fieldFilter) return;
    this.fieldFilter = null;
    this._notify(undefined, false);
  }

  async elevateByField(
    options: FieldElevationOptions,
    query: AttributeQuery | null,
    loadedSmids: number[]
  ): Promise<FieldElevationResult> {
    const all = this._resolveFieldTargets(options, query, loadedSmids);
    const empty: FieldElevationResult = {
      field: options.field,
      matched: 0,
      missing: all.length,
      min: 0,
      max: 0,
      appliedMax: 0,
    };
    if (!all.length) {
      this.thematicElevation = new Map();
      this.elevationField = null;
      this.markOverridesDirty();
      return empty;
    }

    const rows: Map<number, AttributeRow> = await query!.queryBySmids(all);
    const numeric = new Map<number, number>();
    for (const smid of all) {
      const value = Number(rows.get(smid)?.[options.field]);
      if (Number.isFinite(value)) numeric.set(smid, value);
    }
    if (numeric.size === 0) {
      this.thematicElevation = new Map();
      this.elevationField = null;
      this.markOverridesDirty();
      this._onStyleChanged();
      this._triggerRepaint();
      return empty;
    }

    // 同样不能用展开：10 万+ SMID 会让 Math.min(...values) 爆栈
    let min = Infinity;
    let max = -Infinity;
    for (const v of numeric.values()) {
      if (!Number.isFinite(v)) continue;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      min = 0;
      max = 0;
    }
    const scale = options.scale ?? 1;
    const offset = options.offset ?? 0;
    const next = new Map<number, number>();
    let appliedMax = 0;
    for (const [smid, value] of numeric) {
      let height = options.map ? options.map(value, { min, max }) : value * scale + offset;
      if (!Number.isFinite(height)) continue;
      if (options.max != null && height > options.max) height = options.max;
      if (height <= 0) continue;
      next.set(smid, height);
      if (height > appliedMax) appliedMax = height;
    }

    this.thematicElevation = next;
    this.elevationField = options.field;
    this.markOverridesDirty();
    this._onStyleChanged();
    this._triggerRepaint();

    return {
      field: options.field,
      matched: next.size,
      missing: all.length - numeric.size,
      min,
      max,
      appliedMax,
    };
  }

  auditBatches(pickables: Iterable<{ datasetId: string; mesh: THREE.Mesh }>): BatchAudit {
    const conflicts: BatchConflict[] = [];
    const involved = new Set<number>();
    let batches = 0;

    for (const p of pickables) {
      const pickInfo = (p.mesh.userData as any).geoRef?.pickInfo;
      if (!pickInfo) continue;
      const byBatch = new Map<number, number[]>();
      for (const [key, entry] of Object.entries(pickInfo)) {
        const bId = pickEntryId(entry as any);
        if (bId < 0) continue;
        const smid = Number(key);
        const list = byBatch.get(bId);
        if (list) list.push(smid);
        else byBatch.set(bId, [smid]);
      }
      batches += byBatch.size;
      for (const [batchId, smids] of byBatch) {
        if (smids.length < 2) continue;
        for (const smid of smids) involved.add(smid);
        conflicts.push({ datasetId: p.datasetId, batchId, smids });
      }
    }

    return { smids: 0, batches, conflicts, conflictingSmids: involved.size };
  }

  private _createBatchTexture(width: number): { data: Float32Array; texture: THREE.DataTexture } {
    const data = new Float32Array(width * 6 * 4);
    const texture = new THREE.DataTexture(data, width, 6, THREE.RGBAFormat, THREE.FloatType);
    texture.minFilter = THREE.NearestFilter;
    texture.magFilter = THREE.NearestFilter;
    return { data, texture };
  }

  private _getPickInfoSummary(pickInfo: Record<string, unknown>) {
    const keys = Object.keys(pickInfo);
    let cached = this._pickInfoCache.get(pickInfo);
    if (!cached || cached.keyCount !== keys.length) {
      let maxBatch = 0;
      const entries: Array<{ smid: number; batchId: number; segments?: Array<{ vertexOffset: number; vertexCount: number }> }> = [];
      const smidToBatch = new Map<number, number>();
      for (let i = 0; i < keys.length; i++) {
        const smidStr = keys[i]!;
        const raw = pickInfo[smidStr];
        const bId = pickEntryId(raw as any);
        if (bId > maxBatch) maxBatch = bId;
        const smid = Number(smidStr);
        entries.push({
          smid,
          batchId: bId,
          segments: (raw as { segments?: Array<{ vertexOffset: number; vertexCount: number }> } | null)?.segments,
        });
        smidToBatch.set(smid, bId);
      }
      const batchOwnerCount = new Int32Array(Math.max(maxBatch + 1, 1));
      for (let i = 0; i < entries.length; i++) {
        const bId = entries[i]!.batchId;
        if (bId >= 0 && bId < batchOwnerCount.length) batchOwnerCount[bId]!++;
      }
      cached = { keyCount: keys.length, maxBatch, entries, smidToBatch, batchOwnerCount };
      this._pickInfoCache.set(pickInfo, cached);
    }
    return cached;
  }

  private _ensureBatchRecord(
    mesh: THREE.Mesh,
    mat: StyledMaterial,
    pickInfo: Record<string, unknown>,
    summary?: ReturnType<FeatureStyleManager['_getPickInfoSummary']>
  ) {
    const { maxBatch } = summary ?? this._getPickInfoSummary(pickInfo);
    const width = Math.max(maxBatch + 1, 1);
    let record = this._meshBatchTextures.get(mesh);
    if (!record || record.width < width) {
      const { data, texture } = this._createBatchTexture(width);
      // 扩容 = 换整张 DataTexture。旧的不能再被任何材质引用，必须显式 dispose ——
      // 否则每次加载一个 batchId 更大的瓦片就漏一张 Float32 纹理（几 MB 起）。
      if (record) {
        record.texture.dispose();
        record.texture2?.dispose();
      }
      record = { texture, data, width, batchFlags: new Uint8Array(width), activeCount: 0, fadeCount: 0, baked: false };
      this._meshBatchTextures.set(mesh, record);
      mat.userData.uBatchTex.value = texture;
      mat.userData.uBatchTexWidth.value = width;
      if (mat.userData.uBatchTex2) mat.userData.uBatchTex2.value = texture;
    }
    return record;
  }

  /** 将单个无共享冲突的 batchId 槽位覆写到 6 行状态纹理（与 `_bakeStylesIntoBuffer` 逐 float 等价） */
  private _writeSingleBatchSlot(
    data: Float32Array,
    w: number,
    bId: number,
    smid: number
  ): number {
    const r0 = bId * 4;
    const r1 = (w + bId) * 4;
    const r2 = (w * 2 + bId) * 4;
    const r3 = (w * 3 + bId) * 4;
    const r4 = (w * 4 + bId) * 4;
    const r5 = (w * 5 + bId) * 4;
    // 复位该槽位默认态
    data[r0] = -1; data[r0 + 1] = -1; data[r0 + 2] = -1; data[r0 + 3] = 0;
    data[r1] = 0;  data[r1 + 1] = 0;  data[r1 + 2] = 0;  data[r1 + 3] = 0;
    data[r2] = 1;  data[r2 + 1] = 0;  data[r2 + 2] = 0;  data[r2 + 3] = 0;
    data[r3] = 0;  data[r3 + 1] = 1;  data[r3 + 2] = 0;  data[r3 + 3] = 0;
    data[r4] = 0;  data[r4 + 1] = 0;  data[r4 + 2] = 1;  data[r4 + 3] = 0;
    data[r5] = -1; data[r5 + 1] = 0;  data[r5 + 2] = 0;  data[r5 + 3] = 0;

    const st = this.featureStyles.get(smid);
    if (st?.hidden || (st?.opacity != null && st.opacity <= 0)) {
      data[r0 + 3] = FEATURE_HIDDEN_SENTINEL;
      return 1;
    }

    let flags = 0;
    const col = st?.color ?? this.thematicColors.get(smid);
    if (col) {
      _scratchColor.set(col);
      data[r0] = _scratchColor.r;
      data[r0 + 1] = _scratchColor.g;
      data[r0 + 2] = _scratchColor.b;
      flags |= 1;
    }
    const elevation = st?.elevation ?? this.thematicElevation.get(smid);
    if (elevation != null) {
      data[r0 + 3] = elevation;
      data[r1 + 2] = elevation;
      flags |= 1;
    }
    if (st?.translation) {
      data[r1] = st.translation[0];
      data[r1 + 1] = st.translation[1];
      data[r1 + 2] = st.translation[2] + (elevation ?? 0);
      flags |= 1;
    }
    if (st?.opacity != null && st.opacity < 1) {
      data[r1 + 3] = st.opacity;
      flags |= 3;
    }
    if (st?.rotation != null) {
      const rotMat = resolveRotationMatrix(st.rotation);
      if (rotMat) {
        const piv = st.pivot ?? [0, 0, 0];
        data[r2] = rotMat[0]; data[r2 + 1] = rotMat[1]; data[r2 + 2] = rotMat[2]; data[r2 + 3] = piv[0];
        data[r3] = rotMat[3]; data[r3 + 1] = rotMat[4]; data[r3 + 2] = rotMat[5]; data[r3 + 3] = piv[1];
        data[r4] = rotMat[6]; data[r4 + 1] = rotMat[7]; data[r4 + 2] = rotMat[8]; data[r4 + 3] = piv[2];
        flags |= 1;
      } else if (st.pivot) {
        data[r2 + 3] = st.pivot[0];
        data[r3 + 3] = st.pivot[1];
        data[r4 + 3] = st.pivot[2];
        flags |= 1;
      }
    } else if (st?.pivot) {
      data[r2 + 3] = st.pivot[0];
      data[r3 + 3] = st.pivot[1];
      data[r4 + 3] = st.pivot[2];
      flags |= 1;
    }
    if (st?.gpuPath) {
      const gp = st.gpuPath;
      data[r5] = gp.pathId;
      data[r5 + 1] = gp.speed ?? 0;
      data[r5 + 2] = gp.phase ?? 0;
      let mode = gp.loop === 'clamp' || gp.loop === false ? 2 : gp.loop === 'pingpong' ? 3 : 1;
      if (gp.autoHeading === false) mode += 3;
      data[r5 + 3] = mode;
      flags |= 1;
    }
    return flags;
  }

  private _bakeStylesIntoBuffer(
    data: Float32Array,
    width: number,
    pickInfo: Record<string, unknown>,
    mesh: THREE.Mesh,
    styleMap: Map<number, FeatureStyle>,
    summary?: ReturnType<FeatureStyleManager['_getPickInfoSummary']>,
    batchFlags?: Uint8Array
  ): { hasActive: boolean; hasFade: boolean; conflicts: number; activeCount: number; fadeCount: number } {
    const w = width;
    // 默认态：全清 0，再填 Row0 RGB=-1、Row2..4 单位矩阵对角=1、Row5 pathId=-1
    data.fill(0);
    batchFlags?.fill(0);
    for (let i = 0; i < w; i++) {
      data[i * 4] = -1;
      data[i * 4 + 1] = -1;
      data[i * 4 + 2] = -1;
      data[(w * 2 + i) * 4] = 1;
      data[(w * 3 + i) * 4 + 1] = 1;
      data[(w * 4 + i) * 4 + 2] = 1;
      data[(w * 5 + i) * 4] = -1;
    }

    type BatchEntry = {
      owners: number;
      hidden?: boolean;
      color?: string;
      elevation?: number;
      translation?: [number, number, number];
      rotation?: RotationMatrix9;
      pivot?: [number, number, number];
      gpuPath?: GPUPathOptions;
      opacity?: number;
    };
    const batches = new Map<number, BatchEntry>();
    const filter = this.filter;
    const ud = mesh.userData as any;
    const { entries } = summary ?? this._getPickInfoSummary(pickInfo);

    // 预建 Set 替代每 SMID 的线性数组扫描（O(M×K) → O(M + K)）
    const includeSet = filter?.include?.length ? new Set(filter.include) : null;
    const excludeSet = filter?.exclude?.length ? new Set(filter.exclude) : null;

    // 当存在 filter.predicate 时，一次性统计每个 SMID 区间对应的三角面数（O(T) 代替 O(M×T)），
    // 保证传递给 predicate 的 attrs.triangles 与逐个 measureSegments 完全一致
    let triCountsByEntry: Int32Array | null = null;
    const hasPredicate = Boolean(filter?.predicate);
    if (hasPredicate && mesh.geometry?.index) {
      const posAttr = mesh.geometry.getAttribute('position');
      if (posAttr && posAttr.count > 0) {
        const vertOwner = new Int32Array(posAttr.count).fill(-1);
        for (let idx = 0; idx < entries.length; idx++) {
          const segs = entries[idx]!.segments;
          if (!segs?.length) continue;
          for (let s = 0; s < segs.length; s++) {
            const seg = segs[s]!;
            const end = Math.min(seg.vertexOffset + seg.vertexCount, posAttr.count);
            vertOwner.fill(idx, seg.vertexOffset, end);
          }
        }
        triCountsByEntry = new Int32Array(entries.length);
        const arr = mesh.geometry.index.array as ArrayLike<number>;
        for (let i = 0; i + 2 < arr.length; i += 3) {
          const o0 = vertOwner[arr[i]!]!;
          if (o0 >= 0 && o0 === vertOwner[arr[i + 1]!] && o0 === vertOwner[arr[i + 2]!]) {
            triCountsByEntry[o0]!++;
          }
        }
      }
    }

    const floorHeight = hasPredicate ? this._getLayerFloorHeight() : 0;

    for (let ei = 0; ei < entries.length; ei++) {
      const { smid, batchId: bId, segments } = entries[ei]!;
      if (bId < 0 || bId >= w) continue;
      let b = batches.get(bId);
      if (!b) batches.set(bId, (b = { owners: 0 }));
      b.owners++;

      let hidden = false;
      if (filter) {
        if (includeSet && !includeSet.has(smid)) hidden = true;
        if (!hidden && excludeSet && excludeSet.has(smid)) hidden = true;
        if (!hidden && filter.predicate) {
          const segs = segments ?? resolveFeature(ud.geoRef, bId).segments;
          const box = measureSegments(mesh.geometry, segs, triCountsByEntry === null);
          if (box && triCountsByEntry !== null) {
            box.triangles = triCountsByEntry[ei]!;
          }
          const attrs = buildAttributes({ smid, box, triangles: 0, floorHeight });
          if (!filter.predicate({ ...attrs, smid })) hidden = true;
        }
      }
      if (!hidden && this.fieldFilter) {
        const inSet = this.fieldFilter.matched.has(smid);
        if (this.fieldFilter.mode === 'keep' ? !inSet : inSet) hidden = true;
      }
      const st = styleMap.get(smid);
      if (hidden || st?.hidden || (st?.opacity != null && st.opacity <= 0)) {
        b.hidden = true;
        continue;
      }

      if (st?.opacity != null && st.opacity < 1 && b.opacity === undefined) b.opacity = st.opacity;
      const col = st?.color ?? this.thematicColors.get(smid);
      if (col && b.color === undefined) b.color = col;
      const elevation = st?.elevation ?? this.thematicElevation.get(smid);
      if (elevation != null && b.elevation === undefined) b.elevation = elevation;
      if (st?.translation && !b.translation) b.translation = st.translation;
      if (st?.rotation != null && !b.rotation) {
        const rotMat = resolveRotationMatrix(st.rotation);
        if (rotMat) b.rotation = rotMat;
      }
      if (st?.pivot && !b.pivot) b.pivot = st.pivot;
      if (st?.gpuPath && !b.gpuPath) b.gpuPath = st.gpuPath;
    }

    let hasActive = false;
    let hasFade = false;
    let activeCount = 0;
    let fadeCount = 0;
    let conflicts = 0;
    const c = _scratchColor;

    for (const [bId, b] of batches) {
      if (b.owners >= 2 && (b.hidden || b.color != null || b.elevation != null || b.rotation != null || b.gpuPath != null)) {
        conflicts++;
      }
      let slotFlags = 0;
      if (b.hidden) {
        // 隐藏哨兵不能是 -1：那一格同时是「单体拔高」，-1 是合法高程
        // （下沉超过 0.5 米的单体以前会整栋消失）。用浮点远端值。
        data[bId * 4 + 3] = FEATURE_HIDDEN_SENTINEL;
        hasActive = true;
        slotFlags = 1;
        if (batchFlags) batchFlags[bId] = slotFlags;
        activeCount++;
        continue;
      }
      if (b.color != null) {
        c.set(b.color);
        data[bId * 4] = c.r;
        data[bId * 4 + 1] = c.g;
        data[bId * 4 + 2] = c.b;
        hasActive = true;
        slotFlags |= 1;
      }
      const r1 = (w + bId) * 4;
      if (b.elevation != null) {
        data[bId * 4 + 3] = b.elevation;
        data[r1 + 2] = b.elevation;
        hasActive = true;
        slotFlags |= 1;
      }
      if (b.translation) {
        data[r1] = b.translation[0];
        data[r1 + 1] = b.translation[1];
        data[r1 + 2] = b.translation[2] + (b.elevation ?? 0);
        hasActive = true;
        slotFlags |= 1;
      }
      if (b.opacity != null) {
        data[r1 + 3] = b.opacity;
        hasActive = true;
        hasFade = true;
        slotFlags |= 3;
      }
      if (b.rotation) {
        const piv = b.pivot ?? [0, 0, 0];
        const r2 = (w * 2 + bId) * 4, r3 = (w * 3 + bId) * 4, r4 = (w * 4 + bId) * 4;
        data[r2] = b.rotation[0]; data[r2 + 1] = b.rotation[1]; data[r2 + 2] = b.rotation[2]; data[r2 + 3] = piv[0];
        data[r3] = b.rotation[3]; data[r3 + 1] = b.rotation[4]; data[r3 + 2] = b.rotation[5]; data[r3 + 3] = piv[1];
        data[r4] = b.rotation[6]; data[r4 + 1] = b.rotation[7]; data[r4 + 2] = b.rotation[8]; data[r4 + 3] = piv[2];
        hasActive = true;
        slotFlags |= 1;
      } else if (b.pivot) {
        data[(w * 2 + bId) * 4 + 3] = b.pivot[0];
        data[(w * 3 + bId) * 4 + 3] = b.pivot[1];
        data[(w * 4 + bId) * 4 + 3] = b.pivot[2];
        hasActive = true;
        slotFlags |= 1;
      }
      if (b.gpuPath) {
        const gp = b.gpuPath;
        const r5 = (w * 5 + bId) * 4;
        data[r5] = gp.pathId;
        data[r5 + 1] = gp.speed ?? 0;
        data[r5 + 2] = gp.phase ?? 0;
        let mode = gp.loop === 'clamp' || gp.loop === false ? 2 : gp.loop === 'pingpong' ? 3 : 1;
        if (gp.autoHeading === false) mode += 3;
        data[r5 + 3] = mode;
        hasActive = true;
        slotFlags |= 1;
      }
      if (slotFlags) {
        if (batchFlags) batchFlags[bId] = slotFlags;
        if (slotFlags & 1) activeCount++;
        if (slotFlags & 2) fadeCount++;
      }
    }

    return { hasActive, hasFade, conflicts, activeCount, fadeCount };
  }

  applyOverridesToMesh(mesh: THREE.Mesh): void {
    const mat = styledMaterialOf(mesh);
    if (!mat) return;

    const ud = mesh.userData as any;
    const pickInfo = ud.geoRef?.pickInfo;

    const hasStyles =
      this.featureStyles.size > 0 || this.thematicColors.size > 0 || this.thematicElevation.size > 0;
    const filter = this.filter;
    const hasFilter =
      this.fieldFilter != null ||
      (filter != null &&
        ((filter.include?.length ?? 0) > 0 ||
          (filter.exclude?.length ?? 0) > 0 ||
          filter.predicate != null));

    // O(1) 增量快路径：无过滤器/交叉淡化且仅变更少量无冲突 SMID 时，直接覆写受影响的 6 个 texel
    const incSmids = this._pendingIncrementalSmids;
    if (incSmids && hasStyles && !hasFilter && !this._crossFading && pickInfo) {
      const record = this._meshBatchTextures.get(mesh);
      const summary = this._pickInfoCache.get(pickInfo);
      if (record?.baked && record.pickInfoRef === pickInfo && record.batchFlags && summary) {
        let canPatch = true;
        let patchedAny = false;
        for (const smid of incSmids) {
          const bId = summary.smidToBatch.get(smid);
          if (bId === undefined) {
            // 若 pickInfo 被原地新增了该键，退回全量重算
            if (smid in pickInfo) {
              canPatch = false;
              break;
            }
            continue;
          }
          if (!(smid in pickInfo) || bId < 0 || bId >= record.width || summary.batchOwnerCount[bId]! !== 1) {
            canPatch = false;
            break;
          }
        }
        if (canPatch) {
          const flags = record.batchFlags;
          let activeCount = record.activeCount ?? 0;
          let fadeCount = record.fadeCount ?? 0;
          for (const smid of incSmids) {
            const bId = summary.smidToBatch.get(smid);
            if (bId === undefined) continue;
            const nextFlags = this._writeSingleBatchSlot(record.data, record.width, bId, smid);
            const prevFlags = flags[bId]!;
            if (prevFlags !== nextFlags) {
              if ((prevFlags & 1) !== (nextFlags & 1)) activeCount += nextFlags & 1 ? 1 : -1;
              if ((prevFlags & 2) !== (nextFlags & 2)) fadeCount += nextFlags & 2 ? 1 : -1;
              flags[bId] = nextFlags;
            }
            patchedAny = true;
          }
          if (patchedAny) {
            record.activeCount = activeCount;
            record.fadeCount = fadeCount;
            const hasFade = fadeCount > 0;
            const fadingTile = (mat.userData.uTileFade?.value ?? 1) < 1;
            if (hasFade && !mat.transparent) mat.transparent = true;
            else if (!hasFade && mat.transparent && !this._baseTransparent(mat) && !fadingTile) {
              restoreBaseBlendState(mat, false);
            }
            record.texture.needsUpdate = true;
            if (mat.userData.uBatchTexActive) {
              mat.userData.uBatchTexActive.value = activeCount > 0 ? 1 : 0;
            }
          }
          return;
        }
      }
    }

    if (!hasStyles && !hasFilter) {
      if (this._crossFading) return;
      const prevRec = this._meshBatchTextures.get(mesh);
      if (prevRec) prevRec.baked = false;
      if (mat.userData.uBatchTexActive) mat.userData.uBatchTexActive.value = 0;
      const fadingTile = (mat.userData.uTileFade?.value ?? 1) < 1;
      if (mat.transparent && !this._baseTransparent(mat) && !fadingTile) restoreBaseBlendState(mat, false);
      return;
    }

    if (!pickInfo) {
      if (this._crossFading) return;
      if (mat.userData.uBatchTexActive) mat.userData.uBatchTexActive.value = 0;
      const fadingTile = (mat.userData.uTileFade?.value ?? 1) < 1;
      if (mat.transparent && !this._baseTransparent(mat) && !fadingTile) restoreBaseBlendState(mat, false);
      return;
    }

    const summary = this._getPickInfoSummary(pickInfo);
    if (summary.keyCount === 0) {
      if (this._crossFading) return;
      const prevRec = this._meshBatchTextures.get(mesh);
      if (prevRec) prevRec.baked = false;
      if (mat.userData.uBatchTexActive) mat.userData.uBatchTexActive.value = 0;
      const fadingTile = (mat.userData.uTileFade?.value ?? 1) < 1;
      if (mat.transparent && !this._baseTransparent(mat) && !fadingTile) restoreBaseBlendState(mat, false);
      return;
    }

    const record = this._ensureBatchRecord(mesh, mat, pickInfo, summary);
    if (!record.batchFlags || record.batchFlags.length < record.width) {
      record.batchFlags = new Uint8Array(record.width);
    }
    const { data, texture } = record;
    const { hasActive, hasFade, conflicts, activeCount, fadeCount } = this._bakeStylesIntoBuffer(
      data,
      record.width,
      pickInfo,
      mesh,
      this.featureStyles,
      summary,
      record.batchFlags
    );
    record.baked = !hasFilter;
    record.pickInfoRef = pickInfo;
    record.activeCount = activeCount;
    record.fadeCount = fadeCount;

    // 有淡化单体时整块材质要开混合才有透明效果；清除后还原为「自身语义 || 全局透明度」。
    // 两种情况不许碰：
    //   1. uTileFade < 1 —— 瓦片正在淡入，blend 由淡入通道独占；微任务冲刷（比如
    //      加载中途调用 setStyle）原本会把 transparent 抢回 false，淡入直接变硬切。
    //   2. crossFade 在途 —— 双纹理流程提交后自己恢复，这里抢先恢复会让目标态提前显形。
    const fadingTile = (mat.userData.uTileFade?.value ?? 1) < 1;
    if (hasFade && !mat.transparent) mat.transparent = true;
    else if (!hasFade && mat.transparent && !this._baseTransparent(mat) && !fadingTile && !this._crossFading) {
      restoreBaseBlendState(mat, false);
    }

    if (conflicts > 0 && !this._batchConflictWarned) {
      this._batchConflictWarned = true;
      console.warn(
        `[s3m] 有 ${conflicts} 个单体状态写不进独立的 batch（多个 SMID 共用同一个 batchId，\n` +
          '  S3M 的单体化粒度只到 batch，无法单独隐藏/改色其中一部分）。\n' +
          '  当前规则：任一 SMID 需要隐藏则整批隐藏，颜色 / 抬高取首个。\n' +
          '  用 layer.auditBatches() 可以列出具体是哪些 SMID 共用了 batchId。'
      );
    }

    texture.needsUpdate = true;
    if (mat.userData.uBatchTexActive) {
      mat.userData.uBatchTexActive.value = hasActive ? 1 : 0;
    }
  }

  /**
   * 准备双纹理交叉淡化：烘焙目标样式到第二纹理 (uBatchTex2)
   */
  prepareCrossFade(targetStyles: Map<number, FeatureStyle>, meshes: Iterable<THREE.Mesh>): void {
    this._crossFading = true;
    for (const mesh of meshes) {
      const mat = styledMaterialOf(mesh);
      if (!mat) continue;
      const ud = mesh.userData as any;
      const pickInfo = ud.geoRef?.pickInfo;
      if (!pickInfo || Object.keys(pickInfo).length === 0) continue;

      const record = this._ensureBatchRecord(mesh, mat, pickInfo);
      if (!record.texture2 || !record.data2 || record.data2.length < record.width * 6 * 4) {
        // 旧的第二张纹理也要回收：每次 crossFade 都新建一张，反复切换会一直堆
        record.texture2?.dispose();
        const { data, texture } = this._createBatchTexture(record.width);
        record.data2 = data;
        record.texture2 = texture;
      }

      // 确保当前纹理包含当前状态
      record.baked = false;
      this._bakeStylesIntoBuffer(record.data, record.width, pickInfo, mesh, this.featureStyles);
      record.texture.needsUpdate = true;

      // 烘焙目标状态到 data2
      const res2 = this._bakeStylesIntoBuffer(record.data2, record.width, pickInfo, mesh, targetStyles);
      record.hasActive2 = res2.hasActive;
      record.hasFade2 = res2.hasFade;
      record.texture2.needsUpdate = true;

      mat.userData.uBatchTex2.value = record.texture2;
      mat.userData.uBatchTexActive.value = 1;
      if (res2.hasFade && !mat.transparent) mat.transparent = true;
    }
  }

  /**
   * 提交双纹理交叉淡化：将 targetStyles 回写到主状态，并将 data2 复制到 data
   */
  commitCrossFade(targetStyles: Map<number, FeatureStyle>, meshes: Iterable<THREE.Mesh>): void {
    this.featureStyles.clear();
    for (const [k, v] of targetStyles) {
      this.featureStyles.set(k, v);
    }
    this._crossFading = false;
    for (const mesh of meshes) {
      const mat = styledMaterialOf(mesh);
      if (!mat) continue;
      const record = this._meshBatchTextures.get(mesh);
      if (!record || !record.data2 || !record.texture2) {
        // 交叉淡化期间新加载进来的网格尚未分配双纹理，提交时直接应用目标样式避免遗漏
        this.applyOverridesToMesh(mesh);
        continue;
      }

      record.data.set(record.data2);
      record.baked = false;
      record.texture.needsUpdate = true;
      mat.userData.uBatchTex2.value = mat.userData.uBatchTex.value;

      // 提交后还原 prepareCrossFade 临时置位的状态：若 prepareCrossFade 已缓存目标态标记，
      // 直接复用避免把刚刚 data.set(data2) 的结果再完整重烘一遍
      const pickInfo = (mesh.userData as any).geoRef?.pickInfo;
      if (pickInfo) {
        let hasActive: boolean;
        let hasFade: boolean;
        if (record.hasActive2 !== undefined && record.hasFade2 !== undefined) {
          hasActive = record.hasActive2;
          hasFade = record.hasFade2;
        } else {
          const res = this._bakeStylesIntoBuffer(record.data, record.width, pickInfo, mesh, this.featureStyles);
          hasActive = res.hasActive;
          hasFade = res.hasFade;
        }
        if (mat.userData.uBatchTexActive) mat.userData.uBatchTexActive.value = hasActive ? 1 : 0;
        const fadingTile = (mat.userData.uTileFade?.value ?? 1) < 1;
        if (!hasFade && mat.transparent && !this._baseTransparent(mat) && !fadingTile) restoreBaseBlendState(mat, false);
      } else if (mat.userData.uBatchTexActive) {
        mat.userData.uBatchTexActive.value = 0;
      }
    }
    this._onStyleChanged();
    this._triggerRepaint();
  }

  /**
   * 取消交叉淡化并恢复单一纹理
   */
  cancelCrossFade(meshes: Iterable<THREE.Mesh>): void {
    this._crossFading = false;
    for (const mesh of meshes) {
      const mat = styledMaterialOf(mesh);
      if (!mat) continue;
      mat.userData.uBatchTex2.value = mat.userData.uBatchTex.value;
      // 取消 = 回到起始态，按当前 featureStyles 重新算 active / transparent
      const record = this._meshBatchTextures.get(mesh);
      const pickInfo = (mesh.userData as any).geoRef?.pickInfo;
      if (record && pickInfo) {
        record.baked = false;
        const { hasActive, hasFade } = this._bakeStylesIntoBuffer(
          record.data,
          record.width,
          pickInfo,
          mesh,
          this.featureStyles
        );
        record.texture.needsUpdate = true;
        if (mat.userData.uBatchTexActive) mat.userData.uBatchTexActive.value = hasActive ? 1 : 0;
        const fadingTile = (mat.userData.uTileFade?.value ?? 1) < 1;
        if (!hasFade && mat.transparent && !this._baseTransparent(mat) && !fadingTile) restoreBaseBlendState(mat, false);
      }
    }
    this._triggerRepaint();
  }

  private _scheduleMark(subset?: Iterable<THREE.Mesh>, allMeshes?: Iterable<THREE.Mesh>): void {
    if (subset) {
      for (const m of subset) this._markedMeshes.add(m);
    } else if (allMeshes) {
      for (const m of allMeshes) this._markedMeshes.add(m);
    } else {
      this._dirtyAll = true;
      this._markedMeshes.clear();
    }
    if (this._flushScheduled) return;
    this._flushScheduled = true;
    queueMicrotask(() => this.flushOverrides());
  }

  markOverridesDirty(subset?: Iterable<THREE.Mesh>, allMeshes?: Iterable<THREE.Mesh>): void {
    this._forceFullRebake = true;
    this._dirtySmids.clear();
    this._scheduleMark(subset, allMeshes);
  }

  disposeMesh(mesh: THREE.Mesh): void {
    this._markedMeshes.delete(mesh);
    const record = this._meshBatchTextures.get(mesh);
    if (record) {
      record.texture.dispose();
      record.texture2?.dispose();
      this._meshBatchTextures.delete(mesh);
    }
  }

  flushOverrides(): void {
    if (!this._flushScheduled && !this._dirtyAll && this._markedMeshes.size === 0) return;
    this._flushScheduled = false;
    const applyFn = this._applyOverrideHook ?? ((m: THREE.Mesh) => this.applyOverridesToMesh(m));
    const useInc = !this._forceFullRebake && this._dirtySmids.size > 0 && this._dirtySmids.size <= 16;
    this._forceFullRebake = false;
    if (useInc) {
      this._flushSmidScratch.clear();
      for (const smid of this._dirtySmids) this._flushSmidScratch.add(smid);
      this._pendingIncrementalSmids = this._flushSmidScratch;
    } else {
      this._pendingIncrementalSmids = null;
    }
    this._dirtySmids.clear();

    try {
      if (this._dirtyAll) {
        this._dirtyAll = false;
        this._markedMeshes.clear();
        const list = this._getAllMeshes ? this._getAllMeshes() : [];
        for (const mesh of list) {
          applyFn(mesh);
        }
        this._triggerRepaint();
        return;
      }
      for (const mesh of this._markedMeshes) {
        applyFn(mesh);
      }
      this._markedMeshes.clear();
      this._triggerRepaint();
    } finally {
      this._pendingIncrementalSmids = null;
    }
  }

  /**
   * 将单体绑定到 GPU 路径动画
   * @param smid 单体 ID
   * @param pathId GPUPathManager 中的路径索引
   * @param options 速度、初始相位、循环模式与自动转向配置
   * @param meshes 可选指定的网格集合，不传则全量生效
   */
  bindGPUPath(
    smid: number,
    pathId: number,
    options: Omit<GPUPathOptions, 'pathId'> = {},
    meshes?: Iterable<THREE.Mesh>
  ): void {
    const cur = this.getFeatureStyle(smid) ?? {};
    this.setFeatureStyle(
      smid,
      {
        ...cur,
        gpuPath: {
          pathId,
          speed: options.speed ?? 0,
          phase: options.phase ?? 0,
          loop: options.loop ?? 'loop',
          autoHeading: options.autoHeading ?? true,
        },
      },
      meshes
    );
  }

  /**
   * 解绑单体的 GPU 路径动画
   */
  unbindGPUPath(smid: number, meshes?: Iterable<THREE.Mesh>): void {
    const cur = this.getFeatureStyle(smid);
    if (!cur || !cur.gpuPath) return;
    const next = { ...cur };
    delete next.gpuPath;
    this.setFeatureStyle(smid, next, meshes);
  }

  /**
   * 直接设置单体在 GPU 路径上的归一化进度（0.0 ~ 1.0）
   * @param smid 单体 ID
   * @param progress 归一化进度 (0~1)
   * @param meshes 可选指定的网格集合
   */
  setGPUPathProgress(smid: number, progress: number, meshes?: Iterable<THREE.Mesh>): void {
    const cur = this.getFeatureStyle(smid);
    if (!cur?.gpuPath) return;
    this.setFeatureStyle(
      smid,
      {
        ...cur,
        gpuPath: {
          ...cur.gpuPath,
          speed: 0,
          phase: Math.min(1.0, Math.max(0.0, progress)),
        },
      },
      meshes
    );
  }
}
