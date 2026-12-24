/**
 * 辅助场景通道（GPU 法线描边 / 天际线深度 / 可视域径向距离）的状态同步与粗筛执行器。
 *
 * 解决 `scene.overrideMaterial` 的三个盲区：
 * 1. 感知单体级 GPU 状态（`uBatchTex` 隐藏/平移/拔高/旋转、`uPathTex` 路径动画、
 *    `uSelElevation` 选中拔高、`aMercatorOffset` 烘焙墨卡托、`InstancedMesh` 实例化矩阵），
 *    避免已隐藏的单体仍画出幽灵 GPU 描边或在可视域/天际线中产生虚假遮挡；
 * 2. 自动跳过辅助装饰图元（等宽棱线 / 外扩轮廓壳 / 数据自带线段）以及 3DGS 的 `[-1,1]²`
 *    假四边形基底（其几何顶点在原点，被普通材质覆盖渲染会在原点生成 2m 伪墙面）；
 * 3. 支持按球体范围（如可视域 `origin ± maxDist`）对静态远端网格做空间粗筛。
 *
 * 性能快路径：当场上可见网格均无激活的顶点级状态或实例化时，直接走零材质切换的
 * `scene.overrideMaterial = baseMaterial`，开销与原实现完全一致。
 */
import * as THREE from 'three';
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
} from '../StyleMaterial.js';
import { GPUPathManager } from '../GPUPathManager.js';
import type { Vec3 } from '../../analysis/measure.js';

export type AuxPassMode = 'normal' | 'depth' | 'radial';

export interface AuxPassOptions {
  mode: AuxPassMode;
  /** radial 模式下的观察点与最大分析半径（同时驱动空间粗筛与距离归一化） */
  radial?: {
    origin: Vec3;
    maxDist: number;
  };
}

interface AuxMeshUserData {
  isThickEdge?: boolean;
  isEdgeHull?: boolean;
  isSelectionEdge?: boolean;
  isEdgeLines?: boolean;
  isGaussianSplat?: boolean;
  sphereTrusted?: boolean;
  [key: string]: unknown;
}

const AUX_VERT_COMMON = /* glsl */ `
  #include <clipping_planes_pars_vertex>

  attribute float aBatchId;
  #ifdef USE_INSTANCING
    attribute float aInstanceBatchId;
  #endif
  ${GLSL_BAKED_MERCATOR_PARS}
  ${GLSL_BATCH_VERTEX_SUPPORT}
  ${glslSelectionUniforms('uSelElevation')}
`;

function buildAuxVertexShader(mode: AuxPassMode): string {
  const varyingDecl =
    mode === 'normal'
      ? 'varying vec3 vViewNormal;'
      : mode === 'depth'
        ? 'varying vec2 vHighPrecisionZW;'
        : 'varying vec3 vWorld;';

  const onHidden =
    mode === 'normal'
      ? 'gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 ); vViewNormal = vec3( 0.0, 0.0, 1.0 ); return;'
      : mode === 'depth'
        ? 'gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 ); vHighPrecisionZW = vec2( 2.0, 1.0 ); return;'
        : 'gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 ); vWorld = vec3( 0.0 ); return;';

  const tail =
    mode === 'normal'
      ? /* glsl */ `
    vec3 objNormal = rot * normal;
    #ifdef USE_INSTANCING
      mat3 instMat3 = mat3( instanceMatrix );
      objNormal = instMat3 * objNormal;
      vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4( p, 1.0 );
    #else
      vec4 mvPosition = modelViewMatrix * vec4( p, 1.0 );
    #endif
    vViewNormal = normalize( normalMatrix * objNormal );
    #include <clipping_planes_vertex>
    gl_Position = projectionMatrix * mvPosition;
`
      : mode === 'depth'
        ? /* glsl */ `
    #ifdef USE_INSTANCING
      vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4( p, 1.0 );
    #else
      vec4 mvPosition = modelViewMatrix * vec4( p, 1.0 );
    #endif
    #include <clipping_planes_vertex>
    gl_Position = projectionMatrix * mvPosition;
    vHighPrecisionZW = gl_Position.zw;
`
        : /* glsl */ `
    #ifdef USE_INSTANCING
      vec4 localPos = instanceMatrix * vec4( p, 1.0 );
    #else
      vec4 localPos = vec4( p, 1.0 );
    #endif
    vec4 world = modelMatrix * localPos;
    vWorld = world.xyz;
    vec4 mvPosition = viewMatrix * world;
    #include <clipping_planes_vertex>
    gl_Position = projectionMatrix * mvPosition;
`;

  return /* glsl */ `
  ${AUX_VERT_COMMON}
  ${varyingDecl}

  void main() {
    float s3mBatch;
    #ifdef USE_INSTANCING
      s3mBatch = aInstanceBatchId;
    #else
      s3mBatch = aBatchId;
    #endif

    vec3 p = position;
    ${glslBakedMercatorPos('p')}
    mat3 rot = mat3( 1.0 );
    vec3 pivot = vec3( 0.0 );
    vec3 offset = vec3( 0.0 );
    ${glslBatchPathTransform({
      batchVar: 's3mBatch',
      row0Fn: 's3mSampleBatchRow0',
      rotVar: 'rot',
      pivotVar: 'pivot',
      offsetVar: 'offset',
      onHidden,
      headingMat3: 'mat3( c, s, 0.0, -s, c, 0.0, 0.0, 0.0, 1.0 )',
    })}

    p = rot * ( p - pivot ) + pivot + offset;
    float sel = ${glslSelectionFactor('s3mBatch')};
    p.z += sel * uSelElevation;
    ${tail}
  }
`;
}

function buildAuxFragmentShader(mode: AuxPassMode): string {
  if (mode === 'normal') {
    return /* glsl */ `
      #include <clipping_planes_pars_fragment>
      varying vec3 vViewNormal;
      void main() {
        #include <clipping_planes_fragment>
        float faceDirection = gl_FrontFacing ? 1.0 : -1.0;
        vec3 n = normalize( vViewNormal ) * faceDirection;
        gl_FragColor = vec4( n * 0.5 + 0.5, 1.0 );
      }
    `;
  }
  if (mode === 'depth') {
    return /* glsl */ `
      #include <common>
      #include <packing>
      #include <clipping_planes_pars_fragment>
      varying vec2 vHighPrecisionZW;
      void main() {
        #include <clipping_planes_fragment>
        float fragCoordZ = 0.5 * vHighPrecisionZW[0] / vHighPrecisionZW[1] + 0.5;
        gl_FragColor = packDepthToRGBA( fragCoordZ );
      }
    `;
  }
  return /* glsl */ `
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
  `;
}

const VERT_CACHE: Record<AuxPassMode, string> = {
  normal: buildAuxVertexShader('normal'),
  depth: buildAuxVertexShader('depth'),
  radial: buildAuxVertexShader('radial'),
};

const FRAG_CACHE: Record<AuxPassMode, string> = {
  normal: buildAuxFragmentShader('normal'),
  depth: buildAuxFragmentShader('depth'),
  radial: buildAuxFragmentShader('radial'),
};

type AuxMatSlot = Partial<Record<AuxPassMode, THREE.ShaderMaterial>>;
const _auxMatCache = new WeakMap<THREE.Mesh, AuxMatSlot>();
const _disposeHooked = new WeakMap<THREE.BufferGeometry, Set<THREE.Mesh>>();

function createAuxMaterial(mode: AuxPassMode): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTilePivot: { value: new THREE.Vector3(0, 0, 0) },
      uInvTileScale: { value: new THREE.Vector3(1, 1, 1) },
      uOrigin: { value: new THREE.Vector3(0, 0, 0) },
      uMaxDist: { value: 1 },
      ...createBatchPathUniforms(),
      ...createSelectionUniforms(),
      uSelElevation: { value: 0 },
    },
    clipping: true,
    vertexShader: VERT_CACHE[mode],
    fragmentShader: FRAG_CACHE[mode],
    side: THREE.DoubleSide,
    depthTest: true,
    depthWrite: true,
    toneMapped: false,
  });
}

function getOrCreateAuxMaterial(mesh: THREE.Mesh, mode: AuxPassMode): THREE.ShaderMaterial {
  let slot = _auxMatCache.get(mesh);
  if (!slot) {
    slot = {};
    _auxMatCache.set(mesh, slot);
  }
  let mat = slot[mode];
  if (!mat) {
    mat = createAuxMaterial(mode);
    slot[mode] = mat;
    const geo = mesh.geometry;
    if (geo) {
      let owners = _disposeHooked.get(geo);
      if (!owners) {
        owners = new Set<THREE.Mesh>();
        _disposeHooked.set(geo, owners);
        geo.addEventListener('dispose', () => {
          const list = _disposeHooked.get(geo);
          if (!list) return;
          for (const m of list) {
            const s = _auxMatCache.get(m);
            if (!s) continue;
            s.normal?.dispose();
            s.depth?.dispose();
            s.radial?.dispose();
            _auxMatCache.delete(m);
          }
          list.clear();
        });
      }
      owners.add(mesh);
    }
  }
  return mat;
}

/** 该对象是否为不应进入法线/深度/遮挡渲染的辅助装饰或 3DGS 原点假四边形 */
function shouldExcludeFromAuxPass(obj: THREE.Object3D): boolean {
  if ((obj as THREE.Points).isPoints || (obj as THREE.Line).isLine) return true;
  const ud = obj.userData as AuxMeshUserData | undefined;
  if (!ud) return false;
  return (
    ud.isGaussianSplat === true ||
    ud.isThickEdge === true ||
    ud.isEdgeHull === true ||
    ud.isSelectionEdge === true ||
    ud.isEdgeLines === true
  );
}

/**
 * 该网格是否具有运行期顶点位移/隐藏/烘焙墨卡托/实例化状态，无法由静态 overrideMaterial 正确表达。
 *
 * 注意：`MeshNormalMaterial`（normal）与 `MeshDepthMaterial`（depth）原生支持 `InstancedMesh`
 * 的 `instanceMatrix`；只有自定义的 `radial` 距离着色器未启用 `USE_INSTANCING`，才需要把
 * 无单体状态的静态 `InstancedMesh` 切进 stateful 路径。这样含静态实例化的场景也能保留
 * `scene.overrideMaterial` 零材质切换快路径。
 */
function needsStatefulMaterial(mesh: THREE.Mesh, mode: AuxPassMode): boolean {
  if (mode === 'radial' && (mesh as THREE.InstancedMesh).isInstancedMesh) return true;
  const raw = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
  const su = (raw as (THREE.Material & { userData?: Record<string, THREE.IUniform> }) | undefined)?.userData;
  if (mesh.geometry?.getAttribute('aMercatorOffset') && su?.uTilePivot && su?.uInvTileScale) return true;
  if (((su?.uBatchTexActive?.value as number) ?? 0) > 0) return true;
  if (((su?.uPathTexActive?.value as number) ?? 0) > 0) return true;
  const selElev = (su?.uSelElevation?.value as number) ?? 0;
  if (selElev !== 0) {
    const selBatch = (su?.uSelBatch?.value as number) ?? -1;
    const selWhole = (su?.uSelWhole?.value as number) ?? 0;
    if (selBatch >= 0 || selWhole > 0) return true;
  }
  return false;
}

function syncAuxUniforms(
  pm: THREE.ShaderMaterial,
  mesh: THREE.Mesh,
  prev: THREE.Material | THREE.Material[],
  radial?: { origin: Vec3; maxDist: number }
): void {
  const src = (Array.isArray(prev) ? prev[0] : prev) as THREE.Material & {
    userData?: Record<string, THREE.IUniform>;
    uniforms?: Record<string, THREE.IUniform>;
    side?: THREE.Side;
  };
  if (src && typeof src.side === 'number' && pm.side !== src.side) {
    pm.side = src.side;
  }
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
  if (radial) {
    (pm.uniforms.uOrigin.value as THREE.Vector3).set(radial.origin[0], radial.origin[1], radial.origin[2]);
    pm.uniforms.uMaxDist.value = radial.maxDist;
  }
}

const _cullCenter = new THREE.Vector3();
// 非重入帧复用暂存数组，避免每帧 GPU 描边 / 深度通道分配 4 个数组及数百个二元组
const _scratchHidden: THREE.Object3D[] = [];
const _scratchStatic: THREE.Mesh[] = [];
const _scratchStateful: THREE.Mesh[] = [];
const _scratchSwappedMeshes: THREE.Mesh[] = [];
const _scratchSwappedMats: Array<THREE.Material | THREE.Material[]> = [];
let _auxPassDepth = 0;

/**
 * 在准备好的场景材质与可见性过滤下执行渲染回调 `fn`，退出时（含异常）无损恢复场景原貌。
 */
export function runWithAuxSceneMaterials<T>(
  scene: THREE.Scene,
  baseMaterial: THREE.Material,
  options: AuxPassOptions,
  fn: () => T
): T {
  const prevOverride = scene.overrideMaterial;
  const reuse = _auxPassDepth === 0;
  _auxPassDepth++;
  const hidden = reuse ? _scratchHidden : [];
  const staticMeshes = reuse ? _scratchStatic : [];
  const statefulMeshes = reuse ? _scratchStateful : [];
  const swappedMeshes = reuse ? _scratchSwappedMeshes : [];
  const swappedMats = reuse ? _scratchSwappedMats : [];

  const mode = options.mode;
  const radial = options.radial;
  try {
    if (typeof scene.traverseVisible === 'function') {
      scene.traverseVisible((o) => {
        if (shouldExcludeFromAuxPass(o)) {
          hidden.push(o);
          return;
        }
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;

        const stateful = needsStatefulMaterial(mesh, mode);
        if (radial && !stateful) {
          const ud = mesh.userData as AuxMeshUserData | undefined;
          const sphere = mesh.geometry?.boundingSphere;
          if (ud?.sphereTrusted === true && sphere && Number.isFinite(sphere.radius) && sphere.radius >= 0) {
            _cullCenter.copy(sphere.center).applyMatrix4(mesh.matrixWorld);
            const worldR = sphere.radius * mesh.matrixWorld.getMaxScaleOnAxis();
            const dx = _cullCenter.x - radial.origin[0];
            const dy = _cullCenter.y - radial.origin[1];
            const dz = _cullCenter.z - radial.origin[2];
            const limit = radial.maxDist + worldR;
            if (dx * dx + dy * dy + dz * dz > limit * limit) {
              hidden.push(mesh);
              return;
            }
          }
        }

        if (stateful) statefulMeshes.push(mesh);
        else staticMeshes.push(mesh);
      });
    }

    for (let i = 0; i < hidden.length; i++) hidden[i]!.visible = false;

    if (statefulMeshes.length === 0) {
      scene.overrideMaterial = baseMaterial;
    } else {
      scene.overrideMaterial = null;
      for (let i = 0; i < staticMeshes.length; i++) {
        const m = staticMeshes[i]!;
        swappedMeshes.push(m);
        swappedMats.push(m.material);
        m.material = baseMaterial;
      }
      for (let i = 0; i < statefulMeshes.length; i++) {
        const m = statefulMeshes[i]!;
        const prev = m.material;
        const pm = getOrCreateAuxMaterial(m, mode);
        syncAuxUniforms(pm, m, prev, radial);
        swappedMeshes.push(m);
        swappedMats.push(prev);
        m.material = pm;
      }
    }
    return fn();
  } finally {
    for (let i = 0; i < swappedMeshes.length; i++) {
      swappedMeshes[i]!.material = swappedMats[i]!;
    }
    for (let i = 0; i < hidden.length; i++) hidden[i]!.visible = true;
    scene.overrideMaterial = prevOverride;
    if (reuse) {
      hidden.length = 0;
      staticMeshes.length = 0;
      statefulMeshes.length = 0;
      swappedMeshes.length = 0;
      swappedMats.length = 0;
    }
    _auxPassDepth--;
  }
}
