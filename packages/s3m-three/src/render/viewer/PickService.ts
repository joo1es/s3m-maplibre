/**
 * 拾取：屏幕坐标 → 射线 → 命中单体 / 位置 / 包围盒。
 *
 * 从 `S3MViewer` 整体搬出来的第二大块。它持有**拾取表**（`pickables`）与
 * 2 字节 pickId 池 —— 这两样本来就是一件事：瓦片注册时分配 id 并登记，
 * 淘汰时回收，拾取时按 id 反查。
 *
 * ## pickId 为什么要回收
 *
 * 拾取结果编码在 RG 两个通道里，只有 65535 个槽。倾斜摄影一块瓦片可能几十个网格，
 * 一个数据集上千块瓦片就是几万个 —— 不回收的话瓦片进出几轮就溢出了。
 *
 * ## 泼溅是独立分支
 *
 * 泼溅既没有 `instanceMatrix`，也没有 `geoRef.pickInfo` 里的单体表。走通用路径会在
 * `_instanceFeature()` 拿到 null 直接返回 —— 表现是「点得中但拿不到结果」。
 */
import * as THREE from 'three';
import type { FeatureStyleManager } from '../FeatureStyleManager.js';
import type { Picker } from '../Picker.js';
import {
  buildAttributes,
  buildInstanceLookup,
  measureSegments,
  pickEntryId,
  resolveFeature,
} from '../../core/FeatureInfo.js';
import type { InstanceFeature } from '../../core/FeatureInfo.js';
import { resolveRotationMatrix } from '../FeatureStyleManager.js';
import { splatCenterBounds } from '../SplatMaterial.js';
import { getOrBuildMeshBVH } from '../MeshBVH.js';
import type { GeoPackageEntry, PickSegment, SegmentBox } from '../../core/types.js';
import type { SceneAnchorLike } from '../tilePlacement.js';
import type { MeshUserData, PickResult, PickableRef } from './types.js';

/** 拾取 ID 只有 2 个字节（RG 两个通道），65534 是安全上限 */
export const MAX_PICK_ID = 65534;

export interface PickHost {
  readonly picker: Picker | null;
  readonly camera: THREE.Camera | null;
  readonly scene: THREE.Scene | null;
  readonly canvas: HTMLCanvasElement | null;
  readonly style: { floorHeight: number };
  readonly sceneAnchor: SceneAnchorLike | null;
  readonly datasets: Map<string, { name: string }>;
  readonly featureStyleManager: FeatureStyleManager;
  readonly smidMeshes: Map<number, Set<THREE.Mesh>>;
  lngLatFromWorld(x: number, y: number): [number, number];
  /**
   * 世界坐标 → **规范**场景 ENU（把瓦片级放置的缩放反解掉）。
   *
   * `perTilePlacement` 开启时瓦片几何是绕自身中心缩放 `k` 倍后摆到正确位置的，
   * 命中点的世界坐标因此不再等于「数据本身的 ENU」。拾取要报的是坐标本身，
   * 不能带渲染相对底图的缩放，否则同一个屋顶在 20 km 外会比 1 km 内偏出几米，
   * 量算、贴地、外部标注全都跟着错。
   *
   * 未开启本功能、或网格不在已放置的瓦片里时**原样返回**（默认路径零副作用）。
   */
  toCanonicalScene(p: THREE.Vector3, mesh?: THREE.Object3D | null): THREE.Vector3;
  gpuPathPoseAt(smid: number): { pos: [number, number, number]; yaw: number } | null;
  isFeatureHidden(smid: number | null, batchId: number): boolean;
}

export class PickService {
  /** 拾取表：pickId → 网格 */
  readonly pickables = new Map<number, PickableRef>();
  private _pickSeq = 0;
  private readonly _freePickIds: number[] = [];
  /** 空闲 id 去重集合：重复 release 会让两个网格拿到同一个 id（拾取结果串到别的网格上） */
  private readonly _freePickIdSet = new Set<number>();
  /** 复用射线求交 scratch 对象，避免每次 pick / raycastDistance 重复分配 */
  private readonly _rcScratch = new THREE.Raycaster();
  private readonly _invMatScratch = new THREE.Matrix4();
  private readonly _localRayScratch = new THREE.Ray();
  private readonly _worldSphereScratch = new THREE.Sphere();
  private readonly _vecScratchA = new THREE.Vector3();
  private readonly _vecScratchB = new THREE.Vector3();
  private readonly _vecScratchC = new THREE.Vector3();

  constructor(private readonly host: PickHost) {}

  /** 规范场景 ENU (x, y) → 经纬度 */
  private _enuToLngLat(x: number, y: number): [number, number] {
    const a = this.host.sceneAnchor!;
    const sEast = a.meterInMercatorEast ?? a.meterInMercator;
    const sNorth = a.meterInMercatorNorth ?? a.meterInMercator;
    return this.host.lngLatFromWorld(x * sEast + a.x, -y * sNorth + a.y);
  }

  /** 祖先链全部可见的可拾取网格（排除隐藏层/隐藏瓦片，避免撞到看不见的墙） */
  private _visiblePickableMeshes(): THREE.Mesh[] {
    const out: THREE.Mesh[] = [];
    for (const p of this.pickables.values()) {
      let curr: THREE.Object3D | null = p.mesh;
      let vis = true;
      while (curr) {
        if (!curr.visible) { vis = false; break; }
        curr = curr.parent;
      }
      if (vis) out.push(p.mesh);
    }
    return out;
  }

  /** 先按单体顶点区间测盒，测不出时退回几何整体包围盒 */
  private _measureOrGeoBox(
    geometry: THREE.BufferGeometry | undefined,
    segments: PickSegment[],
    countTriangles = true
  ): SegmentBox | null {
    const box = measureSegments(geometry, segments, countTriangles);
    if (box || !geometry) return box;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const bb = geometry.boundingBox;
    return bb
      ? { minX: bb.min.x, maxX: bb.max.x, minY: bb.min.y, maxY: bb.max.y, minZ: bb.min.z, maxZ: bb.max.z, count: 0, triangles: 0 }
      : null;
  }

  /** 把单体自定义旋转解析成 Matrix3 + pivot（无旋转时返回 null） */
  private _resolveRotation(off: { rotation?: unknown; pivot?: [number, number, number] }): {
    m3: THREE.Matrix3;
    piv: THREE.Vector3;
  } | null {
    if (!off.rotation) return null;
    const r = resolveRotationMatrix(off.rotation as Parameters<typeof resolveRotationMatrix>[0]);
    if (!r) return null;
    return {
      m3: new THREE.Matrix3().set(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8]),
      piv: off.pivot ? new THREE.Vector3(off.pivot[0], off.pivot[1], off.pivot[2]) : new THREE.Vector3(0, 0, 0),
    };
  }

  /** 分配一个 pickId（优先复用回收的） */
  allocPickId(): number {
    const reused = this._freePickIds.pop();
    if (reused !== undefined) {
      this._freePickIdSet.delete(reused);
      return reused;
    }
    if (this._pickSeq > MAX_PICK_ID) {
      for (let id = 0; id <= MAX_PICK_ID; id++) if (!this.pickables.has(id)) return id;
      throw new Error(`[s3m] 可拾取网格超过 ${MAX_PICK_ID + 1} 个，2 字节 ID 编码不够用`);
    }
    return this._pickSeq++;
  }

  releasePickId(id: number): void {
    // 重复释放 / 释放仍在用或越界/未分配的 id 都会让两个网格共用一个 pickId 或编码溢出：
    // 拾取结果里的 objectId 就会指到别的网格上。全部直接忽略。
    if (!Number.isInteger(id) || id < 0 || id >= this._pickSeq || id > MAX_PICK_ID) return;
    if (this.pickables.has(id)) return;
    if (this._freePickIdSet.has(id)) return;
    this._freePickIdSet.add(id);
    this._freePickIds.push(id);
  }

  /** 全部网格（拾取表的另一种视角，供样式 / 统计遍历） */
  meshes(): THREE.Mesh[] {
    const list: THREE.Mesh[] = [];
    for (const p of this.pickables.values()) list.push(p.mesh);
    return list;
  }

  clear(): void {
    this.pickables.clear();
    this._freePickIds.length = 0;
    this._freePickIdSet.clear();
    this._pickSeq = 0;
  }

  /** 获取指定屏幕像素对应的场景射线（用于高精度求交与穿透拾取） */
  getRayAt(x: number, y: number): THREE.Ray | null {
    if (!this.host.camera || !this.host.canvas) return null;
    const canvas = this.host.canvas;
    const w = canvas.clientWidth || canvas.width;
    const h = canvas.clientHeight || canvas.height;
    if (!w || !h) return null;

    const ndcX = (x / w) * 2 - 1;
    const ndcY = -(y / h) * 2 + 1;

    const near = new THREE.Vector3(ndcX, ndcY, -1).unproject(this.host.camera);
    const far = new THREE.Vector3(ndcX, ndcY, 1).unproject(this.host.camera);
    const dir = far.clone().sub(near).normalize();
    return new THREE.Ray(near, dir);
  }

  /** 尝试对普通单材质网格走三角面 BVH 快速求交；不满足条件返回 undefined 让调用方回退原生 Raycaster */
  private _raycastMeshBVH(
    mesh: THREE.Mesh,
    ray: THREE.Ray,
    maxDist: number
  ): { distance: number; point: THREE.Vector3 } | null | undefined {
    if ((mesh as THREE.InstancedMesh).isInstancedMesh) return undefined;
    if ((mesh.userData as MeshUserData).isGaussianSplat) return undefined;
    const mat = mesh.material;
    if (!mat || Array.isArray(mat)) return undefined;
    const bvh = getOrBuildMeshBVH(mesh.geometry);
    if (!bvh) return undefined;

    this._invMatScratch.copy(mesh.matrixWorld).invert();
    this._localRayScratch.copy(ray).applyMatrix4(this._invMatScratch);

    let maxLocalT = Infinity;
    if (Number.isFinite(maxDist)) {
      this._vecScratchA.copy(ray.origin).addScaledVector(ray.direction, maxDist).applyMatrix4(this._invMatScratch);
      maxLocalT = this._vecScratchA.distanceTo(this._localRayScratch.origin);
    }

    const hit = bvh.raycastFirst(
      this._localRayScratch.origin.x,
      this._localRayScratch.origin.y,
      this._localRayScratch.origin.z,
      this._localRayScratch.direction.x,
      this._localRayScratch.direction.y,
      this._localRayScratch.direction.z,
      maxLocalT,
      mat.side
    );
    if (!hit) return null;

    const pt = new THREE.Vector3(hit.x, hit.y, hit.z).applyMatrix4(mesh.matrixWorld);
    const dist = pt.distanceTo(ray.origin);
    if (dist > maxDist) return null;
    return { distance: dist, point: pt };
  }

  intersectMeshAtRay(mesh: THREE.Mesh, ray: THREE.Ray, instanceIndex?: number): THREE.Vector3 | null {
    if (instanceIndex == null) {
      const fast = this._raycastMeshBVH(mesh, ray, Infinity);
      if (fast !== undefined) return fast ? fast.point : null;
    }
    const raycaster = this._rcScratch;
    raycaster.ray.copy(ray);
    raycaster.near = 0;
    raycaster.far = Infinity;
    const hits = raycaster.intersectObject(mesh, false);
    if (!hits.length) return null;
    if (instanceIndex != null) {
      const match = hits.find((h) => h.instanceId === instanceIndex);
      return match ? match.point : hits[0].point;
    }
    return hits[0].point;
  }

  buildPickResult(
    hit: { objectId: number; batchId: number; instanceIndex?: number },
    ref: PickableRef,
    exactPoint?: THREE.Vector3,
    ray?: THREE.Ray
  ): PickResult | null {
    const ud = ref.mesh.userData as MeshUserData;
    // 泼溅走独立分支：它既没有 instanceMatrix，也没有 geoRef.pickInfo 里的单体表，
    // 走下面那段会在 `_instanceFeature()` 拿到 null 直接返回 —— 表现是「点得中但拿不到结果」。
    if (ud.isGaussianSplat) return this.buildSplatPickResult(hit, ref, exactPoint, ray);
    let smid: number | null = null;
    let batchId = hit.batchId;
    let instanceIndex = hit.instanceIndex;
    let geoRef = ud.geoRef;
    let segments: Array<{ vertexOffset: number; vertexCount: number }> = [];

    if (instanceIndex != null) {
      const feature = this.instanceFeature(ref.mesh, geoRef, instanceIndex);
      if (!feature) return null;
      smid = feature.smid;
      batchId = feature.batchId;
    } else {
      geoRef = (ud.geoByBatchId as Map<number, GeoPackageEntry> | undefined)?.get(hit.batchId) ?? ud.geoRef;
      const resolved = resolveFeature(geoRef, hit.batchId);
      smid = resolved.smid;
      segments = resolved.segments;
    }

    if (this.host.isFeatureHidden(smid, batchId)) return null;

    let box: SegmentBox | null = null;
    let totalTriangles = 0;
    /** 多网格单体：逐网格变换到规范 ENU 后的包围盒（局部坐标不能跨网格直接合并） */
    let canon: { minX: number; minY: number; maxX: number; maxY: number } | null = null;

    if (instanceIndex != null) {
      box = this.instanceBox(ref.mesh, instanceIndex);
      totalTriangles = ref.mesh.geometry.index ? Math.round(ref.mesh.geometry.index.count / 3) : 0;
    } else if (smid != null && this.host.smidMeshes.has(smid)) {
      const meshes = this.host.smidMeshes.get(smid)!;
      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      let count = 0;
      let cMinX = Infinity;
      let cMinY = Infinity;
      let cMaxX = -Infinity;
      let cMaxY = -Infinity;
      for (const m of meshes) {
        const mUd = m.userData as MeshUserData;
        const mPick = mUd.geoRef?.pickInfo;
        const entry = (mPick as Record<string | number, unknown> | undefined)?.[smid] ??
          (mPick as Record<string | number, unknown> | undefined)?.[String(smid)];
        const bId = entry ? pickEntryId(entry as any) : -1;
        const mSegs = (entry as any)?.segments ?? (bId >= 0 ? resolveFeature(mUd.geoRef, bId).segments : []);
        const mBox = measureSegments(m.geometry, mSegs);
        if (mBox) {
          if (mBox.minX < minX) minX = mBox.minX;
          if (mBox.minY < minY) minY = mBox.minY;
          if (mBox.minZ < minZ) minZ = mBox.minZ;
          if (mBox.maxX > maxX) maxX = mBox.maxX;
          if (mBox.maxY > maxY) maxY = mBox.maxY;
          if (mBox.maxZ > maxZ) maxZ = mBox.maxZ;
          count += mBox.count;
          totalTriangles += mBox.triangles;
          // 中心点必须用**各自**的 matrixWorld 变换：几块网格的局部坐标原点不同，
          // 先合并再套 ref.mesh 的矩阵会得到完全错位的中心（#36 同类问题）
          if (this.host.sceneAnchor) {
            for (let i = 0; i < 8; i++) {
              const v = new THREE.Vector3(
                i & 1 ? mBox.maxX : mBox.minX,
                i & 2 ? mBox.maxY : mBox.minY,
                i & 4 ? mBox.maxZ : mBox.minZ
              ).applyMatrix4(m.matrixWorld);
              const c = this.host.toCanonicalScene(v, m);
              if (c.x < cMinX) cMinX = c.x;
              if (c.x > cMaxX) cMaxX = c.x;
              if (c.y < cMinY) cMinY = c.y;
              if (c.y > cMaxY) cMaxY = c.y;
            }
          }
        }
      }
      if (count > 0) {
        box = { minX, minY, minZ, maxX, maxY, maxZ, count, triangles: totalTriangles };
      }
      if (cMinX <= cMaxX && cMinY <= cMaxY) {
        canon = { minX: cMinX, minY: cMinY, maxX: cMaxX, maxY: cMaxY };
      }
    }

    if (!box) box = this._measureOrGeoBox(ref.mesh.geometry, segments);
    const geometry = ref.mesh.geometry;
    const triangles = totalTriangles > 0 ? totalTriangles : (geometry.index ? Math.round(geometry.index.count / 3) : 0);
    const attributes = buildAttributes({ smid, box, triangles, floorHeight: this.host.style.floorHeight });

    let centerLngLat: [number, number] | null = null;
    if (canon && this.host.sceneAnchor) {
      centerLngLat = this._enuToLngLat((canon.minX + canon.maxX) / 2, (canon.minY + canon.maxY) / 2);
    } else if (box && this.host.sceneAnchor) {
      const v = new THREE.Vector3((box.minX + box.maxX) / 2, (box.minY + box.maxY) / 2, (box.minZ + box.maxZ) / 2);
      v.applyMatrix4(ref.mesh.matrixWorld);
      const c = this.host.toCanonicalScene(v, ref.mesh);
      centerLngLat = this._enuToLngLat(c.x, c.y);
    }

    // 精确命中点求交计算
    let hitPoint: THREE.Vector3 | null = exactPoint ?? null;
    if (!hitPoint && ray) {
      hitPoint = this.intersectMeshAtRay(ref.mesh, ray, instanceIndex);
    }

    let point: [number, number, number] | null = null;
    let lngLat: [number, number] | null = null;
    let altitude: number | null = null;

    if (hitPoint && this.host.sceneAnchor) {
      const off = smid != null ? this.host.featureStyleManager.getFeatureEffectiveOffset(smid) : {};
      const trans = off.translation;
      const elev = off.elevation;
      const rot = this._resolveRotation(off);

      // 旋转在**局部空间**里绕 pivot 发生（着色器与 getFeatureBounds 都是这个口径）。
      // 命中点是世界坐标，必须先换回局部再转 —— 直接在规范 ENU 里绕 pivot 转，
      // 中心就混用了局部与世界坐标，旋转过的单体会被算到别处去。
      let world = hitPoint;
      if (rot) {
        const inv = ref.mesh.matrixWorld.clone().invert();
        world = hitPoint
          .clone()
          .applyMatrix4(inv)
          .sub(rot.piv)
          .applyMatrix3(rot.m3)
          .add(rot.piv)
          .applyMatrix4(ref.mesh.matrixWorld);
      }

      // 先反解瓦片级放置，再叠单体位移 —— 位移是「米」，必须落在规范 ENU 里
      const finalPos = this.host.toCanonicalScene(world, ref.mesh).clone();

      // translation 与 elevation 是**两个独立**的偏移，同时存在时都要算
      //（原先 `else if` 会把 elevation 整个丢掉）
      if (trans) finalPos.add(new THREE.Vector3(trans[0], trans[1], trans[2]));
      if (elev) finalPos.z += elev;

      point = [finalPos.x, finalPos.y, finalPos.z];
      lngLat = this._enuToLngLat(finalPos.x, finalPos.y);
      altitude = finalPos.z + (this.host.sceneAnchor.altitude ?? 0);
    } else if (centerLngLat && box && this.host.sceneAnchor) {
      lngLat = centerLngLat;
      altitude = (box.minZ + box.maxZ) / 2 + (this.host.sceneAnchor.altitude ?? 0);
    }

    return {
      datasetId: ref.datasetId,
      datasetName: this.host.datasets.get(ref.datasetId)?.name ?? ref.datasetId,
      objectId: hit.objectId,
      batchId,
      instanceIndex,
      skeletonName: ref.skeletonName,
      centerLngLat,
      point,
      lngLat,
      altitude,
      ...attributes,
      mesh: ref.mesh,
    };
  }

  /**
   * 泼溅的拾取结果。
   *
   * 整块泼溅瓦片当一个单体（没有单体级 smid 可报），命中点由 `splatRaycast` 给出 ——
   * 它按每个高斯的 3σ 球求交，比拾取那一趟为了命中率摊开的 4px 方块准得多。
   * 包围盒必须由 `iCenter` 算：geometry 的 position 只是 [-1,1]² 的四边形角点。
   */
  buildSplatPickResult(
    hit: { objectId: number; batchId: number; instanceIndex?: number },
    ref: PickableRef,
    exactPoint?: THREE.Vector3,
    ray?: THREE.Ray
  ): PickResult | null {
    const anchor = this.host.sceneAnchor;
    if (!anchor) return null;
    const mesh = ref.mesh;

    let hitPoint = exactPoint ?? null;
    if (!hitPoint && ray) hitPoint = this.intersectMeshAtRay(mesh, ray);

    const local = splatCenterBounds(mesh.geometry);
    const box: SegmentBox | null = local
      ? {
          minX: local.minX,
          minY: local.minY,
          minZ: local.minZ,
          maxX: local.maxX,
          maxY: local.maxY,
          maxZ: local.maxZ,
          count: local.count,
          triangles: 0,
        }
      : null;

    const attributes = buildAttributes({
      smid: null,
      box,
      triangles: 0,
      floorHeight: this.host.style.floorHeight,
    });

    let point: [number, number, number] | null = null;
    let lngLat: [number, number] | null = null;
    let altitude: number | null = null;
    let centerLngLat: [number, number] | null = null;

    if (hitPoint) {
      const c = this.host.toCanonicalScene(hitPoint, mesh);
      point = [c.x, c.y, c.z];
      lngLat = this._enuToLngLat(c.x, c.y);
      altitude = c.z + (anchor.altitude ?? 0);
      // 泼溅命中的就是一个高斯，没有「单体中心」可言，用命中点当中心
      centerLngLat = lngLat;
    } else if (box) {
      const v = new THREE.Vector3(
        (box.minX + box.maxX) / 2,
        (box.minY + box.maxY) / 2,
        (box.minZ + box.maxZ) / 2
      ).applyMatrix4(mesh.matrixWorld);
      const c = this.host.toCanonicalScene(v, mesh);
      centerLngLat = this._enuToLngLat(c.x, c.y);
      altitude = c.z + (anchor.altitude ?? 0);
    }

    return {
      datasetId: ref.datasetId,
      datasetName: this.host.datasets.get(ref.datasetId)?.name ?? ref.datasetId,
      objectId: hit.objectId,
      batchId: -1,
      instanceIndex: undefined,
      skeletonName: ref.skeletonName,
      centerLngLat,
      point,
      lngLat,
      altitude,
      ...attributes,
      mesh,
    };
  }

  /** 按 canvas 左上角的 CSS 像素坐标拾取。 */
  pick(x: number, y: number): PickResult | null {
    if (!this.host.picker || !this.host.scene || !this.host.camera || !this.host.sceneAnchor) return null;
    const hit = this.host.picker.pick(this.host.scene, this.host.camera, x, y);
    if (!hit) return null;

    const ref = this.pickables.get(hit.objectId);
    if (!ref) return null;

    const ray = this.getRayAt(x, y);
    return this.buildPickResult(hit, ref, undefined, ray ?? undefined);
  }

  /**
   * 拾取指定屏幕像素对应的世界坐标与场景位置。
   * 优先与命中的建筑网格精确求交；未命中建筑时若视线与地表相交则返回地面交点。
   */
  pickPosition(x: number, y: number): { lngLat: [number, number]; altitude: number; point: [number, number, number] } | null {
    if (!this.host.camera || !this.host.sceneAnchor) return null;

    const hit = this.pick(x, y);
    if (hit?.point && hit?.lngLat && hit.altitude != null) {
      return {
        lngLat: hit.lngLat,
        altitude: hit.altitude,
        point: hit.point,
      };
    }

    const ray = this.getRayAt(x, y);
    if (!ray) return null;

    const groundPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
    const target = new THREE.Vector3();
    const intersect = ray.intersectPlane(groundPlane, target);
    if (intersect) {
      return {
        lngLat: this._enuToLngLat(intersect.x, intersect.y),
        altitude: intersect.z + (this.host.sceneAnchor.altitude ?? 0),
        point: [intersect.x, intersect.y, intersect.z],
      };
    }
    return null;
  }

  /**
   * 沿给定射线求**最近**交点距离（通视分析用）。
   *
   * 与 `pick` 不同：不走 GPU、不认批次，只回答「这条线上最先撞到什么」，
   * 所以一次查询的代价是 O(已加载三角面)，几十万面的场景在几十毫秒量级，
   * 适合点击式查询；要逐帧连续更新得换深度图方案（见 `docs/API.md`）。
   *
   * @param origin 起点（场景 ENU 米）
   * @param dir 单位方向
   * @param maxDistance 只关心这个距离内的交点
   */
  raycastDistance(
    origin: readonly [number, number, number],
    dir: readonly [number, number, number],
    maxDistance: number
  ): { distance: number; point: [number, number, number] } | null {
    if (!this.host.scene) return null;
    const meshes = this._visiblePickableMeshes();
    if (!meshes.length) return null;

    const raycaster = this._rcScratch;
    this._vecScratchB.set(origin[0], origin[1], origin[2]);
    this._vecScratchC.set(dir[0], dir[1], dir[2]).normalize();
    raycaster.set(this._vecScratchB, this._vecScratchC);
    raycaster.near = 0;
    raycaster.far = maxDistance;
    const ray = raycaster.ray;
    const ox = ray.origin.x, oy = ray.origin.y, oz = ray.origin.z;
    const dx = ray.direction.x, dy = ray.direction.y, dz = ray.direction.z;

    // 1. 世界包围球粗筛 + 计算射线进入包围球的最近距离 tEnter，过滤掉绝大多数不相关网格
    const candidates: Array<{ mesh: THREE.Mesh; tEnter: number }> = [];
    const worldSphere = this._worldSphereScratch;
    for (let i = 0; i < meshes.length; i++) {
      const mesh = meshes[i]!;
      if ((mesh as THREE.InstancedMesh).isInstancedMesh) {
        candidates.push({ mesh, tEnter: 0 });
        continue;
      }
      const geo = mesh.geometry;
      if (!geo) continue;
      if (geo.boundingSphere === null) geo.computeBoundingSphere();
      const bs = geo.boundingSphere;
      if (!bs) continue;
      worldSphere.copy(bs).applyMatrix4(mesh.matrixWorld);

      const vx = worldSphere.center.x - ox;
      const vy = worldSphere.center.y - oy;
      const vz = worldSphere.center.z - oz;
      const tca = vx * dx + vy * dy + vz * dz;
      const r2 = worldSphere.radius * worldSphere.radius;
      const d2 = vx * vx + vy * vy + vz * vz - tca * tca;
      if (d2 > r2) continue;
      const thc = Math.sqrt(r2 - d2);
      const t1 = tca + thc;
      if (t1 < 0) continue; // 整球在射线后方
      const t0 = tca - thc;
      const tEnter = t0 > 0 ? t0 : 0;
      if (tEnter > maxDistance) continue;
      candidates.push({ mesh, tEnter });
    }

    if (candidates.length === 0) return null;

    // 2. 按进入距离由近到远排序：一旦命中并收紧 bestDist，后续 tEnter > bestDist 的网格全部早停跳过
    if (candidates.length > 1) {
      candidates.sort((a, b) => a.tEnter - b.tEnter);
    }

    let bestDist = maxDistance;
    let bestPoint: [number, number, number] | null = null;

    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i]!;
      if (cand.tEnter > bestDist) break;

      const fast = this._raycastMeshBVH(cand.mesh, ray, bestDist);
      if (fast !== undefined) {
        if (fast && fast.distance < bestDist) {
          bestDist = fast.distance;
          bestPoint = [fast.point.x, fast.point.y, fast.point.z];
        }
        continue;
      }

      raycaster.far = bestDist;
      const hits = raycaster.intersectObject(cand.mesh, false);
      if (hits.length > 0 && hits[0]!.distance < bestDist) {
        const h = hits[0]!;
        bestDist = h.distance;
        bestPoint = [h.point.x, h.point.y, h.point.z];
      }
    }

    if (!bestPoint) return null;
    return { distance: bestDist, point: bestPoint };
  }

  /**
   * 沿视线方向穿透拾取多个单体，按由近至远排序返回。
   */
  drillPick(x: number, y: number, limit = 10): PickResult[] {
    if (!this.host.sceneAnchor || !this.host.camera) return [];
    const ray = this.getRayAt(x, y);
    if (!ray) return [];

    const meshes = this._visiblePickableMeshes();
    if (!meshes.length) return [];

    const raycaster = this._rcScratch;
    raycaster.ray.copy(ray);
    raycaster.near = 0;
    raycaster.far = Infinity;

    const ox = ray.origin.x, oy = ray.origin.y, oz = ray.origin.z;
    const dx = ray.direction.x, dy = ray.direction.y, dz = ray.direction.z;
    const worldSphere = this._worldSphereScratch;
    const hits: THREE.Intersection[] = [];
    const bvhHits: Array<{ distance: number; faceIndex: number; x: number; y: number; z: number }> = [];

    for (let i = 0; i < meshes.length; i++) {
      const mesh = meshes[i]!;
      const ud = mesh.userData as MeshUserData;
      const isInstanced = (mesh as THREE.InstancedMesh).isInstancedMesh === true;
      const isSplat = ud.isGaussianSplat === true;

      // 普通静态网格先做世界包围球粗筛，过滤掉射线不经过的绝大多数瓦片
      if (!isInstanced && !isSplat) {
        const geo = mesh.geometry;
        if (!geo) continue;
        if (geo.boundingSphere === null) geo.computeBoundingSphere();
        const bs = geo.boundingSphere;
        if (bs) {
          worldSphere.copy(bs).applyMatrix4(mesh.matrixWorld);
          const vx = worldSphere.center.x - ox;
          const vy = worldSphere.center.y - oy;
          const vz = worldSphere.center.z - oz;
          const tca = vx * dx + vy * dy + vz * dz;
          const r2 = worldSphere.radius * worldSphere.radius;
          const d2 = vx * vx + vy * vy + vz * vz - tca * tca;
          if (d2 > r2) continue;
          const thc = Math.sqrt(r2 - d2);
          if (tca + thc < 0) continue;
        }

        const mat = mesh.material;
        if (mesh.raycast === THREE.Mesh.prototype.raycast && mat && !Array.isArray(mat)) {
          const bvh = getOrBuildMeshBVH(geo);
          if (bvh) {
            this._invMatScratch.copy(mesh.matrixWorld).invert();
            this._localRayScratch.copy(ray).applyMatrix4(this._invMatScratch);
            bvhHits.length = 0;
            bvh.raycastAll(
              this._localRayScratch.origin.x,
              this._localRayScratch.origin.y,
              this._localRayScratch.origin.z,
              this._localRayScratch.direction.x,
              this._localRayScratch.direction.y,
              this._localRayScratch.direction.z,
              Infinity,
              mat.side,
              bvhHits
            );
            for (let k = 0; k < bvhHits.length; k++) {
              const h = bvhHits[k]!;
              const pt = new THREE.Vector3(h.x, h.y, h.z).applyMatrix4(mesh.matrixWorld);
              hits.push({
                distance: pt.distanceTo(ray.origin),
                point: pt,
                object: mesh,
                faceIndex: h.faceIndex,
              } as THREE.Intersection);
            }
            continue;
          }
        }
      }

      raycaster.intersectObject(mesh, false, hits);
    }

    if (!hits.length) return [];
    if (hits.length > 1) hits.sort((a, b) => a.distance - b.distance);

    const results: PickResult[] = [];
    const seenSmids = new Set<number>();
    const seenBatches = new Set<string>();

    for (const hit of hits) {
      if (results.length >= limit) break;
      const mesh = hit.object as THREE.Mesh;
      const ud = mesh.userData as MeshUserData & { pickId?: number };
      if (ud.pickId == null) continue;
      const ref = this.pickables.get(ud.pickId);
      if (!ref) continue;

      // 泼溅没有单体表，`instanceFeature()` 必然返回 null —— 原先在这里 `continue`，
      // 等于把**全部**泼溅命中都丢了（穿透拾取永远看不到泼溅瓦片）。
      if (ud.isGaussianSplat) {
        const splatKey = `splat:${ud.pickId}`;
        if (seenBatches.has(splatKey)) continue;
        seenBatches.add(splatKey);
        const splatRes = this.buildSplatPickResult(
          { objectId: ud.pickId, batchId: -1 },
          ref,
          hit.point
        );
        if (splatRes) results.push(splatRes);
        continue;
      }

      let smid: number | null = null;
      let batchId = -1;
      let instanceIndex = hit.instanceId;

      if (instanceIndex != null) {
        const feature = this.instanceFeature(mesh, ud.geoRef, instanceIndex);
        if (!feature) continue;
        smid = feature.smid;
        batchId = feature.batchId;
      } else if (hit.faceIndex != null) {
        const batchAttr = mesh.geometry.attributes.aBatchId;
        if (batchAttr) {
          const idx = mesh.geometry.index ? mesh.geometry.index.getX(hit.faceIndex * 3) : hit.faceIndex * 3;
          batchId = Math.round(batchAttr.getX(idx));
          const geoRef = (ud.geoByBatchId as Map<number, GeoPackageEntry> | undefined)?.get(batchId) ?? ud.geoRef;
          const resolved = resolveFeature(geoRef, batchId);
          smid = resolved.smid;
        }
      }

      if (smid != null) {
        if (seenSmids.has(smid)) continue;
        seenSmids.add(smid);
      } else {
        const key = `${ud.pickId}:${batchId}:${instanceIndex ?? -1}`;
        if (seenBatches.has(key)) continue;
        seenBatches.add(key);
      }

      if (this.host.isFeatureHidden(smid, batchId)) continue;

      const pickHit = {
        objectId: ud.pickId,
        batchId,
        instanceIndex,
      };
      const res = this.buildPickResult(pickHit, ref, hit.point);
      if (res) results.push(res);
    }

    return results;
  }

  /**
   * 获取指定 SMID 单体的经纬度包围盒 [[minLng, minLat], [maxLng, maxLat]]。
   * 若模型尚未加载到场景中或无此单体则返回 null。
   */
  getFeatureBounds(smid: number): [[number, number], [number, number]] | null {
    if (!this.host.sceneAnchor) return null;
    let minLng = Infinity;
    let maxLng = -Infinity;
    let minLat = Infinity;
    let maxLat = -Infinity;
    let found = false;

    // 优先走 O(1) 的 smidMeshes 倒排索引；仅在未建索引（如单测直写 pickables）或负 smid 时回退全表扫描
    let candidates: Iterable<THREE.Mesh>;
    if (this.host.smidMeshes.size > 0 && Number.isFinite(smid) && smid >= 0) {
      const indexed = this.host.smidMeshes.get(smid);
      if (!indexed || indexed.size === 0) return null;
      candidates = indexed;
    } else {
      const list: THREE.Mesh[] = [];
      for (const ref of this.pickables.values()) list.push(ref.mesh);
      candidates = list;
    }

    const off = smid != null ? this.host.featureStyleManager.getFeatureEffectiveOffset(smid) : {};
    const trans = off.translation;
    const elev = off.elevation;
    const rot = this._resolveRotation(off);

    // GPU 路径：位移发生在顶点着色器里，包围盒要按同一套公式在 CPU 复算，
    // 否则「运动中的车」的包围盒会停在路径原点（相机 fitBounds / 属性过滤都会错）。
    const gpuPose = smid != null ? this.host.gpuPathPoseAt(smid) : null;
    let headM3: THREE.Matrix3 | null = null;
    if (gpuPose && gpuPose.yaw !== 0) {
      const c = Math.cos(gpuPose.yaw);
      const s = Math.sin(gpuPose.yaw);
      // 与着色器的 mat3( c, s, 0, -s, c, 0, 0, 0, 1 ) 等价：GLSL 是列优先，
      // three 的 Matrix3.set 是行优先，所以这里写成 (c, -s; s, c) 才是同一个矩阵。
      headM3 = new THREE.Matrix3().set(c, -s, 0, s, c, 0, 0, 0, 1);
    }

    const corner = new THREE.Vector3();
    const zeroPiv = new THREE.Vector3(0, 0, 0);

    for (const mesh of candidates) {
      const ud = mesh.userData as MeshUserData;
      const geoRef = ud.geoRef;
      const pickInfo = geoRef?.pickInfo;
      if (!pickInfo) continue;

      let box: SegmentBox | null = null;
      if ((mesh as THREE.InstancedMesh).isInstancedMesh) {
        const infoMap = pickInfo as Record<string | number, { instanceIds?: number[] } | undefined>;
        const entry = infoMap[smid] ?? infoMap[String(smid)];
        if (entry?.instanceIds?.length) {
          box = this.instanceBox(mesh, entry.instanceIds[0]!);
        } else {
          let lookup = ud.instanceLookup as Map<number, InstanceFeature> | undefined;
          if (!lookup) {
            lookup = buildInstanceLookup(pickInfo);
            ud.instanceLookup = lookup;
          }
          for (const [instIdx, feat] of lookup) {
            if (feat.smid === smid) {
              box = this.instanceBox(mesh, instIdx);
              break;
            }
          }
        }
      } else {
        const infoMap = pickInfo as Record<string | number, { segments?: PickSegment[]; batchId?: number; instanceBatchId?: number } | undefined>;
        const entry = infoMap[smid] ?? infoMap[String(smid)];
        if (entry) {
          const segs = entry.segments ?? resolveFeature(geoRef, pickEntryId(entry)).segments;
          // 仅需包围盒，不需要三角面数：跳过 Uint8Array 分配与全量索引扫描
          box = this._measureOrGeoBox(mesh.geometry, segs, false);
        }
      }

      if (box) {
        found = true;
        const headPiv = rot?.piv ?? zeroPiv;
        for (let i = 0; i < 8; i++) {
          corner.set(
            i & 1 ? box.maxX : box.minX,
            i & 2 ? box.maxY : box.minY,
            i & 4 ? box.maxZ : box.minZ
          );
          if (rot) corner.sub(rot.piv).applyMatrix3(rot.m3).add(rot.piv);
          if (headM3) corner.sub(headPiv).applyMatrix3(headM3).add(headPiv);
          if (trans) {
            corner.x += trans[0];
            corner.y += trans[1];
            corner.z += trans[2];
          }
          if (elev) corner.z += elev;
          if (gpuPose) {
            corner.x += gpuPose.pos[0];
            corner.y += gpuPose.pos[1];
            corner.z += gpuPose.pos[2];
          }

          corner.applyMatrix4(mesh.matrixWorld);
          const canon = this.host.toCanonicalScene(corner, mesh);
          const [lng, lat] = this._enuToLngLat(canon.x, canon.y);
          if (lng < minLng) minLng = lng;
          if (lng > maxLng) maxLng = lng;
          if (lat < minLat) minLat = lat;
          if (lat > maxLat) maxLat = lat;
        }
      }
    }

    if (!found) return null;
    return [
      [minLng, minLat],
      [maxLng, maxLat],
    ];
  }

  /** 实例序号 → 所属单体（按网格缓存反查表，实例多的数据不用每次重建） */
  instanceFeature(
    mesh: THREE.Mesh,
    geoRef: GeoPackageEntry | undefined,
    instanceIndex: number
  ): InstanceFeature | null {
    const ud = mesh.userData as MeshUserData & { instanceLookup?: Map<number, InstanceFeature> };
    if (!ud.instanceLookup) ud.instanceLookup = buildInstanceLookup(geoRef?.pickInfo);
    return ud.instanceLookup.get(instanceIndex) ?? null;
  }

  /** 实例化几何的单体包围盒：base mesh 的包围盒套上该实例的矩阵 */
  instanceBox(mesh: THREE.Mesh, instanceIndex: number): SegmentBox | null {
    const im = mesh as THREE.InstancedMesh;
    if (!im.isInstancedMesh) return null;
    const geometry = mesh.geometry;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const bb = geometry.boundingBox;
    if (!bb) return null;
    const m = new THREE.Matrix4();
    im.getMatrixAt(instanceIndex, m);
    const box = bb.clone().applyMatrix4(m);
    return {
      minX: box.min.x,
      minY: box.min.y,
      minZ: box.min.z,
      maxX: box.max.x,
      maxY: box.max.y,
      maxZ: box.max.z,
      count: geometry.getAttribute('position')?.count ?? 0,
      triangles: geometry.index ? Math.round(geometry.index.count / 3) : 0,
    };
  }
}
