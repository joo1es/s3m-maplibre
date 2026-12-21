/**
 * `S3MTileset` 的公共 API 表面快照 —— 拆分重构的安全网。
 *
 * 背景：`S3MTileset` 要从 1946 行的单体拆成 `tileset/*` 子模块（见 issue #27），
 * 而它的 13 个导出被 `index.ts`、`DatasetManager`、`S3MViewer` 和既有单测直接引用，
 * 公共面一旦被改动，使用方的编译错误会在几百行之外炸开，靠人眼 review diff 抓不住。
 *
 * 这里钉三件事：
 *   1. `prototype` 上的公共方法（含 getter/setter）；
 *   2. 实例上的公共字段；
 *   3. 那些**下划线但被既有单测直接调用**的成员。
 *
 * 第 3 条是白名单而不是全量快照：私有方法本来就该在拆分中搬家，
 * 全量快照会逼着每个私有成员都留在主类上，反而把 facade 撑大。
 *
 * 拆分过程中如果这个测试红了，说明公共面真的变了 —— 不要改快照，改代码。
 *
 * 拆分已结束，之后**只有显式新增公共能力**才允许往清单里加条目（并写进下面的注释）。
 * 0.4.x：`spatialRef` getter —— 暴露 .scp 的 crs / unit，让上层识别非地理坐标系数据。
 * 0.4.x：`waterEffect` getter —— 暴露数据集级水面特效（config 的 `*.water` 附件）解析结果，
 *         `waterEffect: true` 才非 null；用 getter 而不是实例字段，正是为了不动下面的字段快照。
 * 0.4.x：`pendingWork` getter —— 排队 + 在途 + 退避待重试，供宿主判断「还要不要请求下一帧」，
 *         按需渲染的宿主（Mapbox）没有它会在退避期断链；见 `tile-scheduling-keepalive.test.ts`。
 */
import { describe, expect, test } from 'bun:test';
import { S3MTileset } from '../../packages/s3m-three/src/tileset/S3MTileset';

/** 拆分前（0.4.29）的公共方法表，顺序无关 */
const PUBLIC_METHODS = [
  'dispose', 'getExternalAtlas', 'getLeafRecords', 'getLodTransition', 'heightRange', 'init',
  'pendingWork', 'putExternalAtlas', 'putLeafRecords', 'registerTileTextures', 'residentMemory',
  'retryFailed',
  'setLodTransition', 'setMaterialQuality', 'setMaxMemory', 'setMaxTriangles', 'setRenderProfile',
  // setLoadSliceBudget：相机运动时压小加载切片预算（新增能力，不是拆分产物）
  'setLoadSliceBudget',
  // 0.4.x：交互期暂缓提交 —— setCommitGate / heldCommits / flushHeldCommits。
  // 进场景（纹理上传、program 首次编译）不可切分，手势期间先排队、抬手后逐帧放闸；
  // 见 `tile-commit-gate.test.ts` 与 S3MViewer 的 `_flushHeldCommits`。
  'setCommitGate', 'heldCommits', 'flushHeldCommits',
  // 0.4.x：tileTimeoutMs / setTileTimeoutMs / evictAll（单瓦片防半开超时配置与隐藏态主动显存回收）
  'evictAll', 'setTileTimeoutMs', 'tileTimeoutMs',
  'shouldBakeMercator', 'spatialRef', 'update', 'waterEffect',
].sort();

/** 公共实例字段（构造后即可读的那些） */
const PUBLIC_FIELDS = [
  'anchor', 'atlasLod', 'atlasLodCache', 'atlasUpgradeSkipped', 'atlasUpgraded', 'authenticate',
  'config', 'configUrl', 'externalAtlasCache', 'failed', 'fallbackNodes', 'fallbackOffset', 'hardCap',
  'isS3MV1', 'leafRequestCache', 'lodRangeScale', 'lodTransition', 'maxConcurrent', 'maxImageCache',
  'maxMemory', 'maxTiles', 'maxTriangles', 'nodes', 'pending', 'primaryNodes', 'renderOrder', 'rootRadius',
  'rootUrls', 'stats', 'textureCache',
].sort();

/**
 * 下划线成员的白名单：既有单测直接摸的那些。
 * 拆分时它们可以搬到子模块，但主类必须留一个同名转发（值或方法），否则测试立刻炸。
 */
const INTERNAL_USED = [
  '_enqueue', '_evictOne', '_evictTileNode', '_fillExternalAtlases',
  '_load', '_pickVictim', '_residentTriangles', '_trimBudget',
];

function makeTileset(): S3MTileset {
  // 构造期不发请求，只做 options 归一，所以给个假 URL 就够
  return new S3MTileset({ configUrl: 'http://example.com/datas/cfg.scp' });
}

describe('S3MTileset 公共 API 表面', () => {
  test('公共方法表与拆分前一致', () => {
    const actual = Object.getOwnPropertyNames(S3MTileset.prototype)
      .filter((n) => n !== 'constructor' && !n.startsWith('_'))
      .sort();
    expect(actual).toEqual(PUBLIC_METHODS);
  });

  test('公共实例字段与拆分前一致', () => {
    const actual = Object.getOwnPropertyNames(makeTileset())
      .filter((n) => !n.startsWith('_'))
      .sort();
    expect(actual).toEqual(PUBLIC_FIELDS);
  });

  test('被单测依赖的内部成员仍然可达', () => {
    const ts = makeTileset();
    const protoNames = new Set(Object.getOwnPropertyNames(S3MTileset.prototype));
    const missing = INTERNAL_USED.filter((name) => !protoNames.has(name) && !(name in ts));
    expect(missing).toEqual([]);
  });
});
