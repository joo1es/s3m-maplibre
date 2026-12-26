/**
 * 单元测试：
 *   1. S3M 3.0 完整 PBR 材质（PBRPass / pbrMetallicRoughness / pbrSpecularGlossiness / normalMap / emissiveMap / aoMap / 非图集多纹理）
 *   2. 切线流（TANGENT）与第二顶点色（secondColor）解析及几何透传
 *   3. S3MB v3 PageLOD 节点动画与骨骼蒙皮动画（SkinnedJoint_0 / SkinnedWeight_0 + S3MAnimationPlayer）
 */
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { parseS3MB } from '../../packages/s3m-three/src/core/S3MBParser';
import { assembleTileGeometry } from '../../packages/s3m-three/src/core/TileGeometry';
import { buildTileObjects } from '../../packages/s3m-three/src/render/GeometryBuilder';
import { S3MAnimationPlayer } from '../../packages/s3m-three/src/render/S3MAnimationPlayer';
import { PixelFormat } from '../../packages/s3m-three/src/core/TextureFormat';

class BinWriter {
  private chunks: Uint8Array[] = [];
  private len = 0;
  private push(b: Uint8Array) { this.chunks.push(b); this.len += b.byteLength; }
  u8(v: number) { this.push(new Uint8Array([v & 0xff])); }
  u16(v: number) { const b = new ArrayBuffer(2); new DataView(b).setUint16(0, v, true); this.push(new Uint8Array(b)); }
  u32(v: number) { const b = new ArrayBuffer(4); new DataView(b).setUint32(0, v >>> 0, true); this.push(new Uint8Array(b)); }
  f32(v: number) { const b = new ArrayBuffer(4); new DataView(b).setFloat32(0, v, true); this.push(new Uint8Array(b)); }
  f64(v: number) { const b = new ArrayBuffer(8); new DataView(b).setFloat64(0, v, true); this.push(new Uint8Array(b)); }
  bytes(b: Uint8Array) { this.push(b); }
  str(s: string) { const e = new TextEncoder().encode(s); this.u32(e.byteLength); this.push(e); }
  align4() { const m = this.len % 4; if (m !== 0) this.push(new Uint8Array(4 - m)); }
  toUint8Array(): Uint8Array {
    const out = new Uint8Array(this.len);
    let o = 0;
    for (const c of this.chunks) { out.set(c, o); o += c.byteLength; }
    return out;
  }
}

/** 构造一份带切线、可选蒙皮属性、PBR 材质与 PageLOD 动画的 v3 S3MB */
function buildPbrAndAnimS3MB(opts: {
  materials: unknown;
  animations?: unknown;
  withSkin?: boolean;
}): ArrayBuffer {
  const body = new BinWriter();
  body.u32(0); // fileOptions

  // 1) GroupNode
  const gn = new BinWriter();
  gn.u32(1);
  gn.f32(100); gn.u16(1);
  gn.f64(0); gn.f64(0); gn.f64(0); gn.f64(10);
  for (let i = 0; i < 12; i++) gn.f64(i >= 3 ? 1 : 0); // OBB
  gn.str('');
  gn.u32(1);
  const id = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (const v of id) gn.f64(v);
  gn.u32(1); gn.str('pbr_skel');
  gn.str(opts.animations ? JSON.stringify(opts.animations) : '');
  gn.align4();
  const gnBytes = gn.toUint8Array();
  body.u32(gnBytes.byteLength);
  body.bytes(gnBytes);

  // 2) Skeleton
  const skEntry = new BinWriter();
  skEntry.str('pbr_skel');
  skEntry.align4();
  skEntry.u32(0); // STANDARD

  const vp = new BinWriter();
  // 3 vertices
  vp.u32(3); vp.u16(3); vp.u16(12);
  for (const v of [0, 0, 0, 1, 0, 0, 0, 1, 0]) vp.f32(v);
  // normals
  vp.u32(3); vp.u16(3); vp.u16(12);
  for (let i = 0; i < 3; i++) { vp.f32(0); vp.f32(0); vp.f32(1); }
  // colors (none)
  vp.u32(0);
  // texcoords: uv0 + uv1
  vp.u16(2); vp.u16(0);
  for (let t = 0; t < 2; t++) {
    vp.u32(3); vp.u16(2); vp.u16(8);
    for (const u of [0, 0, 1, 0, 0, 1]) vp.f32(u);
  }
  // instances (0)
  vp.u16(0); vp.u16(0);

  // Vertex attribute extensions: optional skin joints & weights
  if (opts.withSkin) {
    vp.u32(2); // 2 ext attrs
    // slot 0: SkinnedJoint_0 (AT_16BIT = 3, dim = 4)
    vp.u32(3); vp.u16(4); vp.u16(3);
    for (let i = 0; i < 3; i++) { vp.u16(0); vp.u16(1); vp.u16(0); vp.u16(0); }
    // slot 1: SkinnedWeight_0 (AT_FLOAT = 1, dim = 4)
    vp.u32(3); vp.u16(4); vp.u16(1);
    for (let i = 0; i < 3; i++) { vp.f32(0.75); vp.f32(0.25); vp.f32(0); vp.f32(0); }
    vp.str(JSON.stringify({ SkinnedJoint_0: 0, SkinnedWeight_0: 1 }));
  } else {
    vp.u32(0);
    vp.str('');
  }
  vp.align4();

  // Tangent: 3 × vec4 (1, 0, 0, 1)
  vp.u32(3); vp.u16(4); vp.u16(16);
  for (let i = 0; i < 3; i++) { vp.f32(1); vp.f32(0); vp.f32(0); vp.f32(1); }

  const vpBytes = vp.toUint8Array();
  skEntry.u32(vpBytes.byteLength);
  skEntry.bytes(vpBytes);

  // IndexPackage
  skEntry.u32(1);
  const ip = new BinWriter();
  ip.u32(3); ip.u8(0); ip.u8(1); ip.u8(4); ip.u8(0);
  ip.u16(0); ip.u16(1); ip.u16(2); ip.u16(0);
  ip.u32(1); ip.str('pbrMat');
  ip.align4();
  const ipBytes = ip.toUint8Array();
  skEntry.u32(ipBytes.byteLength);
  skEntry.bytes(ipBytes);

  // OBB (96B)
  for (let i = 0; i < 12; i++) skEntry.f64(i >= 3 ? 1 : 0);

  const skEntryBytes = skEntry.toUint8Array();
  const skSec = new BinWriter();
  skSec.u32(1);
  skSec.u32(skEntryBytes.byteLength);
  skSec.bytes(skEntryBytes);
  const skSecBytes = skSec.toUint8Array();
  body.u32(skSecBytes.byteLength);
  body.bytes(skSecBytes);

  // 3) Textures: 4 tiny 2×2 RGBA textures (base, mr, normal, emissive)
  const texSec = new BinWriter();
  texSec.u32(4);
  const texDefs: Array<[string, [number, number, number, number]]> = [
    ['texBase', [200, 100, 50, 255]],
    ['texMR', [128, 192, 64, 255]],
    ['texNormal', [128, 128, 255, 255]],
    ['texEmissive', [255, 200, 0, 255]],
  ];
  for (const [code, px] of texDefs) {
    texSec.str(code);
    texSec.align4();
    texSec.u32(0); // level
    texSec.u32(2); // w
    texSec.u32(2); // h
    texSec.u32(0); // compressType
    texSec.u32(16); // size
    texSec.u32(PixelFormat.RGBA);
    const data = new Uint8Array(16);
    for (let i = 0; i < 4; i++) data.set(px, i * 4);
    texSec.bytes(data);
  }
  const texBytes = texSec.toUint8Array();
  body.u32(texBytes.byteLength);
  body.bytes(texBytes);

  // 4) Materials
  body.str(JSON.stringify(opts.materials));
  // 5) Extensions
  body.str('');

  const raw = body.toUint8Array();
  const file = new BinWriter();
  file.f32(3.0);
  file.u32(0);
  file.u32(raw.byteLength);
  file.u32(raw.byteLength);
  file.bytes(raw);
  const out = file.toUint8Array();
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
}

describe('S3M 3.0 PBR 材质与切线属性', () => {
  test('解析切线属性并透传至 BufferGeometry，且正确构建 S3M 3.0 PBRPass 材质贴图与因子', async () => {
    const materials = {
      materials: [
        {
          name: 'pbrMat',
          type: 'PBR',
          pass: {
            baseColor: { x: 0.8, y: 0.6, z: 0.4, w: 1.0 },
            baseColorTextureIndex: 0,
            metallicFactor: 0.7,
            roughnessFactor: 0.35,
            metallicRoughnessTextureIndex: 1,
            normalTextureIndex: 2,
            normalTextureScale: 1.5,
            occlusionTextureIndex: 1,
            occlusionTextureStrength: 0.8,
            emissiveFactor: { x: 0.2, y: 0.3, z: 0.4 },
            emissiveTextureIndex: 3,
            textureStates: [
              { textureName: 'texBase' },
              { textureName: 'texMR' },
              { textureName: 'texNormal' },
              { textureName: 'texEmissive' },
            ],
          },
        },
      ],
    };

    const buf = buildPbrAndAnimS3MB({ materials });
    const tile = await parseS3MB(buf);
    expect(tile.bytesRead).toBe(tile.bytesTotal);

    const vp = tile.geoPackage['pbr_skel']!.vertexPackage;
    expect(vp.vertexAttributes.some((a) => a.semantic === 'tangent')).toBe(true);

    const asm = assembleTileGeometry(tile, { batching: false });
    expect(asm.primitives[0]!.attributes.tangent).toBeDefined();
    expect(asm.primitives[0]!.attributes.tangent!.components).toBe(4);

    const built = await buildTileObjects(tile, { batching: false });
    const mesh = built.objects[0] as THREE.Mesh;
    expect(mesh.geometry.getAttribute('tangent')).toBeDefined();

    const mat = mesh.material as THREE.MeshStandardMaterial;
    expect(mat.metalness).toBeCloseTo(0.7, 3);
    expect(mat.roughness).toBeCloseTo(0.35, 3);
    expect(mat.color.r).toBeCloseTo(0.8, 3);
    expect(mat.map).not.toBeNull();
    expect(mat.metalnessMap).not.toBeNull();
    expect(mat.roughnessMap).not.toBeNull();
    expect(mat.normalMap).not.toBeNull();
    expect(mat.normalScale.x).toBeCloseTo(1.5, 3);
    expect(mat.aoMap).not.toBeNull();
    expect(mat.aoMapIntensity).toBeCloseTo(0.8, 3);
    expect(mat.emissiveMap).not.toBeNull();
    expect(mat.emissive.r).toBeCloseTo(0.2, 3);
    expect(mat.emissive.b).toBeCloseTo(0.4, 3);
  });

  test('兼容 pbrSpecularGlossiness 材质并正确映射到 Standard PBR 参数', async () => {
    const materials = {
      materials: [
        {
          material: {
            id: 'pbrMat',
            pbrSpecularGlossiness: {
              diffuseFactor: { r: 0.5, g: 0.6, b: 0.7, a: 1.0 },
              specularFactor: { r: 0.8, g: 0.8, b: 0.8 },
              glossinessFactor: 0.8,
            },
          },
        },
      ],
    };
    const tile = await parseS3MB(buildPbrAndAnimS3MB({ materials }));
    const built = await buildTileObjects(tile, { batching: false });
    const mat = (built.objects[0] as THREE.Mesh).material as THREE.MeshStandardMaterial;
    expect(mat.color.r).toBeCloseTo(0.5, 3);
    expect(mat.roughness).toBeCloseTo(0.2, 2); // 1 - glossiness(0.8) = 0.2
    expect(mat.metalness).toBeGreaterThan(0.5);
  });
});

describe('S3MB v3 PageLOD 节点与骨骼关键帧动画', () => {
  test('解析 PageLOD animations JSON 并通过 S3MAnimationPlayer 驱动平移/旋转/缩放关键帧', async () => {
    const animations = {
      nodes: [{ nodeName: 'root', patchIndex: 0, childNodeIndexes: [] }],
      skins: [],
      animationContents: [
        {
          animationName: 'move_and_scale',
          timePosition: 0,
          timeLength: 2.0,
          startTime: 0,
          endTime: 2.0,
          keyframeAnimations: [
            {
              patchIndex: 0,
              path: 'translation',
              framePositions: [0.0, 2.0],
              transformations: [
                { x: 0, y: 0, z: 0 },
                { x: 10, y: 20, z: 30 },
              ],
            },
            {
              patchIndex: 0,
              path: 'scale',
              framePositions: [0.0, 2.0],
              transformations: [
                { x: 1, y: 1, z: 1 },
                { x: 3, y: 3, z: 3 },
              ],
            },
            {
              patchIndex: 0,
              path: 'rotation',
              framePositions: [0.0, 2.0],
              transformations: [
                { x: 0, y: 0, z: 0, w: 1 },
                { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 }, // 90 deg around Z
              ],
            },
          ],
        },
      ],
    };

    const materials = { materials: [{ material: { id: 'pbrMat', diffuse: { r: 1, g: 1, b: 1, a: 1 } } }] };
    const tile = await parseS3MB(buildPbrAndAnimS3MB({ materials, animations }));
    expect(tile.groupNode.pageLods[0]!.animations).toBeDefined();

    const built = await buildTileObjects(tile, { batching: false });
    const player = built.group.userData.animationPlayer as S3MAnimationPlayer | undefined;
    expect(player).toBeInstanceOf(S3MAnimationPlayer);

    // t = 1.0s → 50% 插值：pos=(5,10,15), scale=(2,2,2), rot=45° around Z
    player!.evaluate(1.0);
    const mesh = built.objects[0] as THREE.Mesh;
    expect(mesh.position.x).toBeCloseTo(5, 3);
    expect(mesh.position.y).toBeCloseTo(10, 3);
    expect(mesh.position.z).toBeCloseTo(15, 3);
    expect(mesh.scale.x).toBeCloseTo(2, 3);
    expect(mesh.quaternion.z).toBeCloseTo(Math.sin(Math.PI / 8), 3);
  });

  test('带 SkinnedJoint_0 / SkinnedWeight_0 和 AnimationSkin 的骨架生成 SkinnedMesh 并绑定 Skeleton', async () => {
    const animations = {
      nodes: [
        { nodeName: 'meshNode', skinIndex: 0, patchIndex: 0, childNodeIndexes: [] },
        { nodeName: 'bone0', childNodeIndexes: [2] },
        { nodeName: 'bone1', childNodeIndexes: [] },
      ],
      skins: [
        {
          skinName: 'skin0',
          jointNodeIndexes: [1, 2],
          inverseBindMatrices: [
            [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
            [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          ],
        },
      ],
      animationContents: [
        {
          animationName: 'bone_move',
          timePosition: 0,
          timeLength: 1.0,
          startTime: 0,
          endTime: 1.0,
          keyframeAnimations: [
            {
              nodeIndex: 2,
              path: 'translation',
              framePositions: [0.0, 1.0],
              transformations: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 5, z: 0 }],
            },
          ],
        },
      ],
    };
    const materials = { materials: [{ material: { id: 'pbrMat', diffuse: { r: 1, g: 1, b: 1, a: 1 } } }] };
    const tile = await parseS3MB(buildPbrAndAnimS3MB({ materials, animations, withSkin: true }));
    const built = await buildTileObjects(tile, { batching: false });
    const mesh = built.objects[0] as THREE.SkinnedMesh;
    expect(mesh).toBeInstanceOf(THREE.SkinnedMesh);
    expect(mesh.skeleton.bones.length).toBe(2);
    expect(mesh.geometry.getAttribute('skinIndex')).toBeDefined();
    expect(mesh.geometry.getAttribute('skinWeight')).toBeDefined();

    const player = built.group.userData.animationPlayer as S3MAnimationPlayer;
    player.evaluate(0.5);
    expect(mesh.skeleton.bones[1]!.position.y).toBeCloseTo(2.5, 3);
  });

  test('GLSL 实机回归守卫：S3M_PLAIN_SEC 必声明 uSecMap，SplatMaterial GLSL1 不出现 transpose()', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const styledSrc = readFileSync(
      fileURLToPath(new URL('../../packages/s3m-three/src/render/material/styledMaterial.ts', import.meta.url)),
      'utf8'
    );
    expect(styledSrc).toContain('#if defined(S3M_ATLAS_SEC) || defined(S3M_PLAIN_SEC)');
    expect(styledSrc).toContain('uniform sampler2D uSecMap;');
    // 严禁在 S3M_PLAIN_SEC 分支用 UV0（vMapUv）采样烘焙图 uSecMap，必须用第二套 UV（vSecUv）
    expect(styledSrc).toContain('diffuseColor *= texture2D( uSecMap, vSecUv );');
    expect(styledSrc).not.toContain('texture2D( uSecMap, vMapUv )');
    // 无 envMap 时 PBR 金属程序化 IBL 兜底必须严格限定在 STANDARD && !USE_ENVMAP 且锚点存在
    expect(styledSrc).toContain('#if defined( STANDARD ) && !defined( USE_ENVMAP )');
    expect(THREE.ShaderLib.standard.fragmentShader).toContain('#include <lights_fragment_end>');

    const splatSrc = readFileSync(
      fileURLToPath(new URL('../../packages/s3m-three/src/render/SplatMaterial.ts', import.meta.url)),
      'utf8'
    );
    const splatCodeOnly = splatSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(splatCodeOnly).not.toMatch(/\btranspose\s*\(/);
  });
});
