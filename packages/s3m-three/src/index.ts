/**
 * s3m-three 公共出口 —— SuperMap S3M 的 three.js 渲染内核（宿主无关）
 *
 * 分层：
 *   core    —— 纯解析，无 three 依赖，可在 Node 里跑
 *   tileset —— 瓦片树 + LOD + 加载调度
 *   render  —— three 场景管理（S3MViewer）、几何/材质/拾取/棱线/单体样式
 *
 * 大多数使用者只需要 `S3MViewer`；MapLibre / Mapbox 宿主请改用 s3m-maplibre 包的 S3MLayer。
 */

// —— 解析层（Node 可用，不依赖 three / WebGL）
export {
  parseS3MB,
  S3MFormatError,
  S3M_VERSION,
  VertexTag,
  VertexTagV3,
  setDracoDecoderLoader,
  setCrunchDecoderLoader,
  setZstdDecompressor,
} from './core/S3MBParser.js';
export { parseS3M1, isS3M1Buffer } from './core/S3M1Parser.js';
export { parseSPZ, isSPZBuffer } from './core/SPZParser.js';
export { decompressLZ4Frame } from './core/Decompress.js';
export { decodeETC1, decodeETC2RGB, decodeETC2RGBA } from './core/ETCTextureDecode.js';
export { decodePVRTC4bpp, decodePVRTC2bpp } from './core/PVRTCTextureDecode.js';
export { parseKTX2Container, decodeKTX2, setKTX2TranscoderLoader, isKTX2Bytes } from './core/KTX2Decode.js';
export type { KTX2Container, KTX2LevelEntry, KTX2DecodedResult, KTX2TranscoderFn } from './core/KTX2Decode.js';
export { setASTCDecoder } from './core/TextureDecode.js';
export type { ASTCDecoderFn } from './core/TextureDecode.js';
export { evaluateSHColor, shCoeffCountForDegree } from './core/GaussianSplat.js';
export { triangulatePrimitive } from './core/TileGeometry.js';
export {
  projectToLonLat,
  isSupportedProjectedEpsg,
  registerCrsConverter,
} from './core/CrsProjection.js';
export type { CrsConverterFn } from './core/CrsProjection.js';
export type { ParseOptions, InflateFn, DecompressFn } from './core/S3MBParser.js';
export { BinaryReader } from './core/BinaryReader.js';
export { planDegradations } from './core/degradations.js';
export type { DegradationKind, UnsupportedPolicy, DegradationPlan } from './core/degradations.js';
export { resolveFeature, measureSegments, buildAttributes, DEFAULT_FLOOR_HEIGHT } from './core/FeatureInfo.js';
export { AttributeQuery } from './core/AttributeQuery.js';
export type {
  AttributeQueryOptions,
  AttributeField,
  AttributeRow,
} from './core/AttributeQuery.js';
export type { AuthRequestKind, AuthRequestContext, AuthResolvedRequest, AuthenticateFn } from './core/AuthFetch.js';
export { resolveAuthRequest, authFetch } from './core/AuthFetch.js';

// —— 公共类型
export type {
  Vec3,
  BoundingBox,
  AttrDType,
  VertexAttribute,
  IndexPackage,
  VertexPackage,
  PickSegment,
  PickEntry,
  GeoPackageEntry,
  Geode,
  PageLOD,
  GroupNode,
  S3MTexture,
  ParsedTile,
  Anchor,
  Stats,
  FeatureAttributes,
  SegmentBox,
  StyleUniforms,
} from './core/types.js';

// —— 地理坐标适配（宿主无关接口 + 墨卡托兜底）
export {
  WGS84_A,
  WGS84_B,
  WGS84_F,
  WGS84_E2,
  EARTH_RADIUS,
  MERCATOR_R,
  primeVerticalRadius,
  meridianRadius,
  mercatorUnitPerMeterUp,
  enuToLngLat,
  lngLatToEnu,
  mercatorFromLngLat,
  lngLatFromMercator,
  worldFromLngLat,
  lngLatFromWorld,
} from './render/GeoAdapter.js';
export type { GeoAdapter, WorldCoordinateResult } from './render/GeoAdapter.js';

// —— 瓦片层
export {
  S3MTileset,
  parseConfigText,
  classifyDatasetKind,
  readSpatialReference,
  applyAnchorOverride,
  usableGeoBounds,
} from './tileset/S3MTileset.js';
export { parseWaterEffect, DEFAULT_WATER_EFFECT } from './tileset/water.js';
export type { WaterEffect } from './tileset/water.js';
export { readWaterAttachFile, reprojectConfigToGeographic } from './tileset/config.js';
export { createAnimatedWaterMaterial } from './render/WaterMaterial.js';
export { S3MAnimationPlayer } from './render/S3MAnimationPlayer.js';
export type {
  TileNode,
  BuildTileFn,
  S3MTilesetOptions,
  DatasetKind,
  TileVisibilityTest,
  GeoBounds,
  AnchorOverride,
  SpatialReference,
} from './tileset/S3MTileset.js';

// —— 渲染层
export { perfSnapshot, resetPerf } from './core/perf.js';
export type { PerfSnapshot } from './core/perf.js';
export { S3MViewer } from './render/S3MViewer.js';
export type {
  AdaptiveInteractionOptions,
  CpuGuardDiagnostics,
  DatasetDiagnostics,
  InteractionKind,
  S3MViewerOptions,
  ViewerDiagnostics,
  PickResult,
  IdleInteractPolicy,
  WaitForIdleOptions,
  WaitForIdleResult,
  WaitForIdleStatus,
} from './render/S3MViewer.js';
export { HostRenderer } from './render/HostRenderer.js';
export type { HostRendererOptions, HostFrame } from './render/HostRenderer.js';
export {
  DEFAULT_STYLE,
  STYLE,
  STYLE_LABELS,
  SELECT_MODE,
  SELECT_MODE_LABELS,
} from './render/StyleMaterial.js';
export type { S3MStyle } from './render/StyleMaterial.js';
export {
  GroundManager,
  DatasetManager,
  FeatureStyleManager,
} from './render/S3MViewer.js';
export {
  resolveRotationMatrix,
  extractEulerAngles,
} from './render/FeatureStyleManager.js';
export type { RotationMatrix9, GPUPathOptions } from './render/FeatureStyleManager.js';
export { GPUPathManager, SAMPLES_PER_PATH } from './render/GPUPathManager.js';
export type { GPUPathInfo } from './render/GPUPathManager.js';
export {
  IndexedDBTileCache,
  normalizeCacheKey,
  resolveTileCache,
  selectEmergencyEvictionKeys,
  selectEvictionKeys,
  DEFAULT_CACHE_DB_NAME,
  DEFAULT_CACHE_MAX_BYTES,
  DEFAULT_CACHE_VERSION,
  DEFAULT_STRIP_QUERY_PARAMS,
} from './core/TileCache.js';
export type {
  EvictionCandidate,
  IndexedDBTileCacheOptions,
  TileCache,
  TileCacheOption,
  TileCacheStats,
  TileCacheTier,
} from './core/TileCache.js';
export { GlobalConcurrencyPool } from './tileset/concurrency.js';
export type { ConcurrencyPool } from './tileset/concurrency.js';
export type {
  DatasetAlignment,
  S3MDatasetOptions,
  S3MDatasetEntry,
  FeatureStyle,
  ColorByFieldOptions,
  ThematicLegendEntry,
  ThematicResult,
  BatchConflict,
  BatchAudit,
  FieldFilterOptions,
  FieldFilterResult,
  FieldElevationOptions,
  FieldElevationResult,
  S3MFilter,
  GroundMode,
  GroundOptions,
  LightOptions,
  PathFollowOptions,
  DepthMode,
} from './render/S3MViewer.js';

export { normalizeDepthMode } from './render/S3MViewer.js';
export { LIGHT_PRESETS, DEFAULT_LIGHT_PRESET, SUPERMAP_LIGHT_PRESET, resolveLightingPreset } from './render/lightingPreset.js';
export type { LightingPreset, PresetLightIntensities } from './render/lightingPreset.js';

export { buildTileObjects, setSplatViewport } from './render/GeometryBuilder.js';
export type { BuildTileOptions, BuildTileResult, TileBuildStats } from './render/GeometryBuilder.js';

export { createTexture, PixelFormat, setMaxAnisotropy, setMaxTextureSize, setSrgbTextureDecode, setCompressedTexturesSupported, setAstcTexturesSupported, syncRendererTextureCapabilities } from './render/TextureFactory.js';
export type { TextureCapabilityRenderer, SyncTextureCapabilitiesOptions, SyncedTextureCapabilities } from './render/TextureFactory.js';
export { setColorPipeline, getColorPipeline } from './render/StyleMaterial.js';
export type { ColorPipeline } from './render/StyleMaterial.js';
export type { DecodedTexture } from './render/TextureFactory.js';

export { resolveTextureKind, dxtPixelFormatOf, TextureCompress } from './core/TextureFormat.js';
export type { TextureKind } from './core/TextureFormat.js';

export {
  createSharedUniforms,
  createStyledMaterial,
  createOutlineMaterial,
} from './render/StyleMaterial.js';
export type { StyleMode, SelectMode, StyledMaterial, StyledMaterialOptions, OutlineMaterial, MaterialQuality } from './render/StyleMaterial.js';
export type { EdgeStyle, EdgesOption, EdgeModes, OutlineStyleUniforms } from './render/StyleMaterial.js';
export { resolveEdgeModes, sameEdgeModes } from './render/StyleMaterial.js';
export { setMaterialQuality, getMaterialQuality } from './render/StyleMaterial.js';

export { Picker } from './render/Picker.js';
export { GpuEdgePass } from './render/GpuEdgePass.js';
export { MotionBlurPass, normalizeMotionBlur, autoMotionBlurDamp } from './render/MotionBlurPass.js';
export type { MotionBlurOptions, MotionBlurConfig, MotionBlurParams } from './render/MotionBlurPass.js';
export type { ViewerPresenter, PresenterContext } from './render/PresenterTarget.js';

/* 三维空间分析内核：纯数学，不依赖 WebGL，可单独用于服务端 / Worker */
export * from './analysis/index.js';
export { captureSkylineDepth, captureRadialCube, buildCubeCameras, CUBE_FACES } from './render/analysis/DepthPass.js';
export type { DepthCaptureContext, SkylineCapture } from './render/analysis/DepthPass.js';
export type { GpuEdgeParams } from './render/GpuEdgePass.js';
export type { PickHit } from './render/Picker.js';

export { Animator, Path, easing, cubicBezier, steps, EASING_NAMES, MOTION_PRESETS } from './anim/index.js';
export type {
  Channel,
  SpringSpec,
  TransitionOptions,
  TimelineStepBase,
  TimelineTweenStep,
  TimelineCallStep,
  TimelineStep,
  TimelineHandle,
  PathOptions,
  PathSmoothOptions,
  EasingFn,
  EasingName,
  MotionPresetName,
} from './anim/index.js';

export {
  buildOrthoMVP,
  buildBlendedMVP,
  buildNearScaledMVP,
  extractProjectionMatrix,
  extractNearFar,
  extractFovRadians,
} from './render/OrthoProjection.js';
export type { ProjectionMode, OrthoInput, OrthoParams, OrthoMVP } from './render/OrthoProjection.js';

export {
  createThickLineMaterial,
  createLineSharedUniforms,
  buildThickLineGeometry,
  buildFeatureEdgeSegments,
} from './render/EdgeLines.js';
export type { ThickLineMaterial, LineSharedUniforms, EdgeVertexRange } from './render/EdgeLines.js';

// —— 三维覆盖物底座（不预设图元形态：飞线 / 光柱 / 罩子 / glb 都走 overlay.add）
export { OverlayLayer, enuDelta } from './render/overlay/OverlayLayer.js';
export type { OverlayHost, OverlayAnchorLike } from './render/overlay/OverlayLayer.js';
export type {
  OverlaySpec,
  OverlayHandle,
  OverlayFrame,
  OverlayAnchor,
  OverlayBuilder,
  OverlayDepth,
} from './render/overlay/types.js';

export { S3MViewer as default } from './render/S3MViewer.js';
