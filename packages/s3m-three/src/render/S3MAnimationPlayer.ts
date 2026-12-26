/**
 * S3MB v3 节点关键帧动画与骨骼蒙皮动画播放器
 *
 * 对齐 SuperMap S3M 3.0 规范（Specification/S3MB/S3MB.md「动画对象」）：
 *   - `nodes`: `AnimationNode[]`（`nodeName`, `skinIndex`, `patchIndex`, `childNodeIndexes`）
 *   - `skins`: `AnimationSkin[]`（`skinName`, `jointNodeIndexes`, `inverseBindMatrices`）
 *   - `animationContents`: `AnimationContent[]`（`timeLength`, `startTime`, `endTime`, `keyframeAnimations`）
 *   - `keyframeAnimations`: 支持 `translation` / `scale`（线性插值）与 `rotation`（四元数 SLERP），
 *     同时兼容 `patchIndex`（按 Geode 序号寻址）与 `nodeIndex`（按节点树寻址）。
 */
import * as THREE from 'three';
import type {
  S3MAnimationContent,
  S3MAnimationData,
  S3MKeyframeAnimation,
} from '../core/types.js';

function readVec3(v: unknown, fallback: [number, number, number]): [number, number, number] {
  if (Array.isArray(v) && v.length >= 3) {
    return [Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0];
  }
  if (v && typeof v === 'object') {
    const o = v as { x?: number; y?: number; z?: number };
    return [
      Number.isFinite(o.x) ? o.x! : fallback[0],
      Number.isFinite(o.y) ? o.y! : fallback[1],
      Number.isFinite(o.z) ? o.z! : fallback[2],
    ];
  }
  return fallback;
}

function readQuat(v: unknown): [number, number, number, number] {
  if (Array.isArray(v) && v.length >= 4) {
    return [Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0, Number(v[3]) ?? 1];
  }
  if (v && typeof v === 'object') {
    const o = v as { x?: number; y?: number; z?: number; w?: number };
    return [
      Number.isFinite(o.x) ? o.x! : 0,
      Number.isFinite(o.y) ? o.y! : 0,
      Number.isFinite(o.z) ? o.z! : 0,
      Number.isFinite(o.w) ? o.w! : 1,
    ];
  }
  return [0, 0, 0, 1];
}

/** 在有序时间戳数组中找到 t 所处区间 [i0, i1] 及插值权重 alpha ∈ [0, 1] */
function locateFrame(times: readonly number[], t: number): { i0: number; i1: number; alpha: number } {
  const n = times.length;
  if (n <= 1 || t <= times[0]!) return { i0: 0, i1: 0, alpha: 0 };
  if (t >= times[n - 1]!) return { i0: n - 1, i1: n - 1, alpha: 0 };
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! <= t) lo = mid;
    else hi = mid;
  }
  const span = times[hi]! - times[lo]!;
  const alpha = span > 1e-9 ? (t - times[lo]!) / span : 0;
  return { i0: lo, i1: hi, alpha: Math.max(0, Math.min(1, alpha)) };
}

const _qA = new THREE.Quaternion();
const _qB = new THREE.Quaternion();
const _qOut = new THREE.Quaternion();

export class S3MAnimationPlayer {
  readonly data: S3MAnimationData;
  readonly bones: THREE.Bone[] = [];
  readonly skeletons: THREE.Skeleton[] = [];
  private readonly _patchTargets = new Map<number, THREE.Object3D[]>();
  private readonly _nodeTargets = new Map<number, THREE.Object3D>();
  private readonly _contents: S3MAnimationContent[];
  private readonly _duration: number;

  playing = true;
  loop = true;
  speed = 1;
  time = 0;

  constructor(
    data: S3MAnimationData,
    objects: readonly THREE.Object3D[],
    rootGroup?: THREE.Group
  ) {
    this.data = data;
    this._contents = Array.isArray(data.animationContents) ? data.animationContents : [];

    // 1) 索引 patchIndex → 对应的渲染 Object3D（可能有多个 indexPackage）
    for (const obj of objects) {
      const pi = (obj.userData as { patchIndex?: number }).patchIndex;
      if (typeof pi === 'number' && pi >= 0) {
        let list = this._patchTargets.get(pi);
        if (!list) {
          list = [];
          this._patchTargets.set(pi, list);
        }
        list.push(obj);
      }
    }

    // 2) 建立骨骼/节点层次结构（仅当存在 nodes 或 skins 时）
    const nodes = Array.isArray(data.nodes) ? data.nodes : [];
    const skins = Array.isArray(data.skins) ? data.skins : [];

    // 为所有关节节点创建 THREE.Bone，非关节但绑定了 patchIndex 的节点指向其首个 Object3D
    const jointSet = new Set<number>();
    for (const sk of skins) {
      for (const ji of sk.jointNodeIndexes ?? []) jointSet.add(ji);
    }

    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      if (jointSet.has(i)) {
        const bone = new THREE.Bone();
        bone.name = node.nodeName ?? `bone_${i}`;
        this.bones.push(bone);
        this._nodeTargets.set(i, bone);
      } else if (typeof node.patchIndex === 'number' && this._patchTargets.has(node.patchIndex)) {
        this._nodeTargets.set(i, this._patchTargets.get(node.patchIndex)![0]!);
      } else {
        const dummy = new THREE.Object3D();
        dummy.name = node.nodeName ?? `node_${i}`;
        this._nodeTargets.set(i, dummy);
      }
    }

    // 连接父子关系
    const hasParent = new Set<number>();
    for (let i = 0; i < nodes.length; i++) {
      const parentObj = this._nodeTargets.get(i);
      if (!parentObj) continue;
      for (const childIdx of nodes[i]!.childNodeIndexes ?? []) {
        const childObj = this._nodeTargets.get(childIdx);
        if (childObj && childObj !== parentObj) {
          parentObj.add(childObj);
          hasParent.add(childIdx);
        }
      }
    }
    if (rootGroup) {
      for (const ji of jointSet) {
        if (!hasParent.has(ji)) {
          const rootBone = this._nodeTargets.get(ji);
          if (rootBone && !rootBone.parent) rootGroup.add(rootBone);
        }
      }
    }

    // 3) 组装 Skeleton 并绑定到对应 SkinnedMesh
    for (let si = 0; si < skins.length; si++) {
      const skin = skins[si]!;
      const skinBones: THREE.Bone[] = [];
      for (const ji of skin.jointNodeIndexes ?? []) {
        const obj = this._nodeTargets.get(ji);
        if (obj instanceof THREE.Bone) skinBones.push(obj);
      }
      const invMats: THREE.Matrix4[] = [];
      for (let k = 0; k < skinBones.length; k++) {
        const rawMat = skin.inverseBindMatrices?.[k];
        const m = new THREE.Matrix4();
        if (Array.isArray(rawMat) && rawMat.length === 16) m.fromArray(rawMat);
        invMats.push(m);
      }
      const skeleton = new THREE.Skeleton(skinBones, invMats);
      this.skeletons.push(skeleton);

      // 将使用了该 skinIndex 的 SkinnedMesh 绑定到此 skeleton
      for (const node of nodes) {
        if (node.skinIndex !== si || typeof node.patchIndex !== 'number') continue;
        for (const obj of this._patchTargets.get(node.patchIndex) ?? []) {
          if (obj instanceof THREE.SkinnedMesh) {
            obj.bind(skeleton);
          }
        }
      }
    }

    // 4) 计算总时长
    let maxDur = 0;
    for (const c of this._contents) {
      const len = Number.isFinite(c.timeLength) && c.timeLength > 0 ? c.timeLength : (c.endTime ?? 0);
      if (len > maxDur) maxDur = len;
    }
    this._duration = maxDur;
  }

  get duration(): number {
    return this._duration;
  }

  /** 按步长推进时间并应用关键帧 */
  update(dtSeconds: number): boolean {
    if (!this.playing || this._contents.length === 0) return false;
    this.time += dtSeconds * this.speed;
    let finished = false;
    if (this._duration > 0) {
      if (this.loop) {
        this.time = ((this.time % this._duration) + this._duration) % this._duration;
      } else if (this.speed >= 0 && this.time >= this._duration) {
        this.time = this._duration;
        finished = true;
      } else if (this.speed < 0 && this.time <= 0) {
        this.time = 0;
        finished = true;
      }
    }
    this.evaluate(this.time);
    if (finished) this.playing = false;
    return true;
  }

  /** 在指定时间戳（秒）处采样并应用全部关键帧轨道 */
  evaluate(timeSeconds: number): void {
    this.time = timeSeconds;
    for (const content of this._contents) {
      const start = content.startTime ?? 0;
      const end = content.endTime ?? content.timeLength;
      let t = timeSeconds;
      if (this.loop && content.timeLength > 0) {
        t = ((t % content.timeLength) + content.timeLength) % content.timeLength;
      }
      if (end > start && (t < start || t > end)) continue;

      for (const kf of content.keyframeAnimations ?? []) {
        this._applyKeyframe(kf, t);
      }
    }

    // 同步骨骼矩阵
    for (const sk of this.skeletons) {
      for (const b of sk.bones) b.updateMatrixWorld(true);
      sk.update();
    }
  }

  private _resolveTargets(kf: S3MKeyframeAnimation): THREE.Object3D[] {
    if (typeof kf.nodeIndex === 'number' && this._nodeTargets.has(kf.nodeIndex)) {
      return [this._nodeTargets.get(kf.nodeIndex)!];
    }
    if (typeof kf.patchIndex === 'number' && this._patchTargets.has(kf.patchIndex)) {
      return this._patchTargets.get(kf.patchIndex)!;
    }
    return [];
  }

  private _applyKeyframe(kf: S3MKeyframeAnimation, t: number): void {
    const times = kf.framePositions;
    const vals = kf.transformations;
    if (!Array.isArray(times) || !Array.isArray(vals) || times.length === 0 || vals.length === 0) return;

    const targets = this._resolveTargets(kf);
    if (targets.length === 0) return;

    const { i0, i1, alpha } = locateFrame(times, t);
    const v0 = vals[Math.min(i0, vals.length - 1)];
    const v1 = vals[Math.min(i1, vals.length - 1)];

    if (kf.path === 'translation') {
      const a = readVec3(v0, [0, 0, 0]);
      const b = readVec3(v1, a);
      const x = a[0] + (b[0] - a[0]) * alpha;
      const y = a[1] + (b[1] - a[1]) * alpha;
      const z = a[2] + (b[2] - a[2]) * alpha;
      for (const obj of targets) {
        obj.position.set(x, y, z);
        obj.updateMatrix();
      }
    } else if (kf.path === 'scale') {
      const a = readVec3(v0, [1, 1, 1]);
      const b = readVec3(v1, a);
      const x = a[0] + (b[0] - a[0]) * alpha;
      const y = a[1] + (b[1] - a[1]) * alpha;
      const z = a[2] + (b[2] - a[2]) * alpha;
      for (const obj of targets) {
        obj.scale.set(x, y, z);
        obj.updateMatrix();
      }
    } else if (kf.path === 'rotation') {
      const a = readQuat(v0);
      const b = readQuat(v1);
      _qA.set(a[0], a[1], a[2], a[3]).normalize();
      _qB.set(b[0], b[1], b[2], b[3]).normalize();
      _qOut.copy(_qA).slerp(_qB, alpha);
      for (const obj of targets) {
        obj.quaternion.copy(_qOut);
        obj.updateMatrix();
      }
    }
  }
}
