/**
 * S3M 主着色材质（MeshStandardMaterial / MeshLambertMaterial + 声明式 onBeforeCompile 注入）
 */
import * as THREE from 'three';
import {
  getColorPipeline,
  getMaterialQuality,
  normalizeMaterialQuality,
  type MaterialQuality,
  type StyledMaterial,
  type StyledMaterialOptions,
} from './types.js';
import {
  DUMMY_BATCH_TEX,
  FEATURE_HIDDEN_TEST,
  GLSL_BATCH_PATH_UNIFORMS,
  GLSL_BATCH_ROW_SAMPLERS,
  GLSL_SAMPLE_BATCH,
  GLSL_SELECTION_UNIFORMS,
  createSelectionUniforms,
  glslBatchPathTransform,
  glslSelectionFactor,
  glslSelectionUniforms,
} from './sharedUniforms.js';
import { applyShaderPatches, type ShaderPatch } from './shaderPatch.js';

const VERT_PARS = /* glsl */ `
  #ifdef S3M_BAKED_MERCATOR
    attribute vec3 aMercatorOffset;
    uniform vec3 uTilePivot;
    uniform vec3 uInvTileScale;
  #endif
  attribute float aBatchId;
  // vec4：alpha 是「材质不透明、顶点半透明」这类数据的唯一透明度来源（官方 baseColorWithAlpha = vColor）
  attribute vec4 aColor;
  #if defined(S3M_ATLAS_SEC) || defined(S3M_PLAIN_SEC)
    attribute vec2 aSecUv;
    varying vec2 vSecUv;
  #endif
  #ifdef S3M_ATLAS
    attribute vec4 aAtlasRect;
    #ifdef S3M_ATLAS_SEC
      attribute vec4 aAtlasRect1;
      varying vec4 vSecRect;
    #endif
    varying vec4 vAtlasRect;
  #endif
  // 实例化几何没有逐顶点 batchId：顶点是 base mesh 的，单体粒度落在实例上
  #ifdef USE_INSTANCING
    attribute float aInstanceBatchId;
  #endif
  // uv 第三分量：官方 aTextureCoordMatrix，决定该顶点采不采样纹理 / 用图集哪一块。
  // 解码必须在**顶点着色器**做：z 的量级是 65536~327680，片元里若落到 mediump（fp16
  // 上限 65504）会直接溢出成 inf，官方也是在 VS 解完再用 varying 传。
  #ifdef S3M_TEXCOORD_Z
    attribute float aTexCoordZ;
    varying vec4 vTexMatrix;          // x=xTran  y=yTran  z=scale  w=log2(scale*texWidth)
    varying float vTexCoordTransform; // 原始 z，-90000 以下表示不采样
    uniform vec2 uAtlasDim;           // 与片元共用：纹理像素尺寸
  #endif
  #ifdef S3M_SEC_TEXCOORD_Z
    attribute float aSecTexCoordZ;
    varying vec4 vSecTexMatrix;
    uniform vec2 uAtlasDim1;
  #endif
  ${glslSelectionUniforms('uSelElevation')}
  ${GLSL_BATCH_PATH_UNIFORMS}
  varying float vBatchId;
  varying vec4 vVertColor;
  varying float vWorldZ;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;
  // 视图空间位置：平面着色用它算屏幕导数法线，符号与 three 的 vViewPosition 一致
  varying vec3 vS3MViewPos;

  // 跨 chunk 共享的顶点姿态变量（在 beginnormal_vertex 建立，begin_vertex / worldpos 使用）
  vec3 s3mCustomOffset;
  mat3 s3mRot;
  vec3 s3mPivot;

  /** 当前图元所属单体的控制位：实例化取实例属性，其余取逐顶点属性 */
  float s3mBatchRaw() {
    #ifdef USE_INSTANCING
      return aInstanceBatchId;
    #else
      return aBatchId;
    #endif
  }

  ${GLSL_SAMPLE_BATCH}
  ${GLSL_BATCH_ROW_SAMPLERS}
`;

const VERT_SETUP = /* glsl */ `
  s3mCustomOffset = vec3( 0.0 );
  s3mRot = mat3( 1.0 );
  s3mPivot = vec3( 0.0 );
  float s3mBatchSetup = s3mBatchRaw();
  // GLSL mat3 列优先：(c, s) 为第 0 列即绕 Z 转 +yaw（模型 +X 对齐路径切线）
  ${glslBatchPathTransform({
    batchVar: 's3mBatchSetup',
    row0Fn: 's3mSampleBatchRow0',
    row1Fn: 's3mSampleBatchRow1',
    headingMat3: 'mat3( c, s, 0.0, -s, c, 0.0, 0.0, 0.0, 1.0 )',
  })}
  objectNormal = normalize( s3mRot * objectNormal );
`;

const VERT_ELEVATION = /* glsl */ `
  #ifdef S3M_BAKED_MERCATOR
    transformed = uTilePivot + vec3(
      aMercatorOffset.x * uInvTileScale.x,
      -aMercatorOffset.y * uInvTileScale.y,
      aMercatorOffset.z * uInvTileScale.z
    );
  #endif
  float s3mBatchElev = s3mBatchRaw();
  if ( uBatchTexActive > 0 && s3mBatchElev >= 0.0 ) {
    float s3mU = ( s3mBatchElev + 0.5 ) / uBatchTexWidth;
    vec4 bState = s3mSampleBatchRow0( uBatchTex, uBatchTex2, vec2( s3mU, 0.08333333 ), uBatchMix );
    if ( bState.a < ${FEATURE_HIDDEN_TEST} ) {
      transformed = vec3( 0.0 );
    }
  }

  float s3mSelElev = ${glslSelectionFactor('s3mBatchElev')};
  // 刚体旋转以 s3mPivot 为中心，再叠加自定义平移与选中拔高
  transformed = s3mRot * ( transformed - s3mPivot ) + s3mPivot + s3mCustomOffset;
  transformed.z += s3mSelElev * uSelElevation;
`;

const VERT_WORLD = /* glsl */ `
  vec4 s3mWorld = vec4( transformed, 1.0 );
  #ifdef USE_INSTANCING
    s3mWorld = instanceMatrix * s3mWorld;
  #endif
  s3mWorld = modelMatrix * s3mWorld;
  vWorldZ = s3mWorld.z;
  vWorldPos = s3mWorld.xyz;
  vBatchId = s3mBatchRaw();
  vVertColor = aColor;
  #ifdef S3M_TEXCOORD_Z
    // 官方 S3MTilesVS.js:192-198（getTextureMatrixFromZValue）+ bundle getTextureColor
    // 的三档哨兵，档位编码在 vTexMatrix.z 的符号上：
    //   -2 → 白（z < -99900 档：官方 texCoordZ < -99900 返回 vec4(1.0)，平涂顶点色面）
    //   -1 → 平铺（-99900 ≤ z < -9000：uv 原样采样）
    //   >0 → 图集子区域公式
    vTexCoordTransform = aTexCoordZ;
    vTexMatrix = vec4( 0.0, 0.0, 1.0, 0.0 );
    if ( vTexCoordTransform < -99900.0 ) {
      vTexMatrix.z = -2.0;
    } else if ( vTexCoordTransform < -9000.0 ) {
      vTexMatrix.z = -1.0;
    } else {
      float s3mNz = floor( vTexCoordTransform );
      if ( s3mNz > 0.0 ) {
        float nDel8 = floor( s3mNz / 256.0 );
        float nDel16 = floor( nDel8 / 256.0 );
        float nDel20 = floor( nDel16 / 16.0 );
        vTexMatrix.x = nDel8 - nDel16 * 256.0;
        vTexMatrix.y = s3mNz - nDel8 * 256.0;
        vTexMatrix.z = 1.0 / pow( 2.0, nDel16 - nDel20 * 16.0 );
      }
    }
    vTexMatrix.w = vTexMatrix.z > 0.0 ? log2( uAtlasDim.x * vTexMatrix.z ) : 0.0;
  #endif
  #ifdef S3M_SEC_TEXCOORD_Z
    vSecTexMatrix = vec4( 0.0, 0.0, 1.0, 0.0 );
    if ( aSecTexCoordZ < -99900.0 ) {
      vSecTexMatrix.z = -2.0;
    } else if ( aSecTexCoordZ < -9000.0 ) {
      vSecTexMatrix.z = -1.0;
    } else {
      float s3mNz1 = floor( aSecTexCoordZ );
      if ( s3mNz1 > 0.0 ) {
        float nDel8_1 = floor( s3mNz1 / 256.0 );
        float nDel16_1 = floor( nDel8_1 / 256.0 );
        float nDel20_1 = floor( nDel16_1 / 16.0 );
        vSecTexMatrix.x = nDel8_1 - nDel16_1 * 256.0;
        vSecTexMatrix.y = s3mNz1 - nDel8_1 * 256.0;
        vSecTexMatrix.z = 1.0 / pow( 2.0, nDel16_1 - nDel20_1 * 16.0 );
      }
    }
    vSecTexMatrix.w = vSecTexMatrix.z > 0.0 ? log2( uAtlasDim1.x * vSecTexMatrix.z ) : 0.0;
  #endif

  #if defined(S3M_ATLAS_SEC) || defined(S3M_PLAIN_SEC)
    vSecUv = aSecUv;
  #endif
  #ifdef S3M_ATLAS
    vAtlasRect = aAtlasRect;
    #ifdef S3M_ATLAS_SEC
      vSecRect = aAtlasRect1;
    #endif
  #endif

  #ifdef USE_INSTANCING
    mat3 s3mNormMat = mat3( modelMatrix ) * mat3( instanceMatrix );
  #else
    mat3 s3mNormMat = mat3( modelMatrix );
  #endif
  vWorldNormal = normalize( s3mNormMat * ( s3mRot * normal ) );
  // 视图空间位置直接拷 three 的 vViewPosition（此处已在 project_vertex 之后，
  // 含实例化 / 形变的最终值）：平面着色的导数法线与 FLAT_SHADED 分支逐点一致
  vS3MViewPos = vViewPosition;
`;

const FRAG_PARS = /* glsl */ `
  // 纹理像素尺寸：图集分支用它把 rect 换算成像素宽，uv-z 分支用它算 uv 周期。
  // 两个分支都需要，所以无条件声明（值恒为 map 的实际像素尺寸）。
  uniform vec2 uAtlasDim;

  /**
   * 官方 CalculateMipLevel（vec2 版），逐字照抄 iClient3D 12.1.1。
   * 用**未 fract** 的 uv 求屏幕空间导数 —— 先 fract 再求导会在平铺接缝处炸出
   * 一个巨大导数，GPU 直接把整块砖采成最糊的 mip，表现为每块砖边缘一条暗线。
   */
  void s3mMipLevel( vec2 uv, vec2 texSize, float maxMip, out float mip ) {
    // 导数是 vec2：x/y 分量必须各自乘对应的 texSize.x / texSize.y。
    // 原来用标量 texSize.x / texSize.y 分别乘整个 uv，非方形图集
    // 会把两个方向都按同一个尺度算，导数偏斜 → LOD 选错，远处整片糊或闪烁。
    vec2 dx = dFdx( uv * texSize );
    vec2 dy = dFdy( uv * texSize );
    float dotX = dot( dx, dx );
    float dotY = dot( dy, dy );
    float dMax = max( dotX, dotY );
    float dMin = min( dotX, dotY );
    float off = clamp( ( dMax - dMin ) / max( dMax + dMin, 1e-8 ), 0.0, 1.0 );
    float d = dMax * ( 1.0 - off ) + dMin * off;
    mip = clamp( 0.5 * log2( max( d, 1e-8 ) ), 0.0, maxMip - 1.62 );
  }

  #ifdef S3M_TEXCOORD_Z
    // 矩阵在顶点着色器解好（vTexMatrix），这里只做 mip 收缩 + 采样。
    varying vec4 vTexMatrix;
  #endif
  #ifdef S3M_SEC_TEXCOORD_Z
    varying vec4 vSecTexMatrix;
    uniform vec2 uAtlasDim1;
  #endif
  #if defined(S3M_TEXCOORD_Z) || defined(S3M_SEC_TEXCOORD_Z)

    /**
     * 官方 S3MTilesFS.js 的 getTextureColor → getTexColorForS3M → calculateTexCoord
     * 逐行移植，数学等价物见 core/TexCoordZ.ts（单测钉住两边一致）：
     *
     *   vTexMatrix.z < 0        → 不采样，返回白（官方 if ( vTexMatrix.z < 0.0 )）
     *   fTile = scale * texWidth
     *   inner = 2^mip / fTile;  f = clamp( fract(uv), inner, 1 - inner )
     *   out   = ( f + T ) * scale
     *
     * ★ 采样必须用**显式 LOD**（官方 textureLod / texture2DLodEXT）。
     *   交给硬件自动求导时，导数从 (fract(uv)+T)*scale 上取，而 fract 每个周期
     *   都有一次跳变，接缝像素的导数会炸掉 → GPU 采到最糊的 mip，画面上每隔一个
     *   周期就出现一条暗带 / 摩尔纹。近处周期密，这些带子最明显。
     */
    vec4 s3mTexCoordZUnit( vec2 uv, vec4 m, sampler2D tex, float texWidth ) {
      // 官方 bundle getTextureColor 三档语义（逐行核对 SuperMap3D.js）：
      //   texCoordZ < -99900 → vec4(1.0) 纯白，不采样（平涂顶点色面，如 SMID 3464）
      //   texCoordZ < -9000  → uv 原样平铺（自动 mip 平均成贴图色）
      //   其余               → 图集子区域公式
      // 之前误读成「-99999 也平铺」，3464 的米制 uv 就把整张纹理平铺上百次 = 「uv 整图」。
      // 单出口结构：ANGLE 把返回值翻译成 out 参数，函数内提前 return
      // 会让 D3D 编译器报 X4000「use of potentially uninitialized variable」。
      vec4 s3mResult;
      if ( m.z < -1.5 ) {
        s3mResult = vec4( 1.0 );
      } else if ( m.z < 0.0 ) {
        s3mResult = texture2D( tex, uv );
      } else {
        float fTile = max( m.z * texWidth, 1.0 );
        float mip = 0.0;
        s3mMipLevel( uv, vec2( fTile ), m.w, mip );

        vec2 f = fract( uv );
        float inner = pow( 2.0, mip ) / fTile;
        f = clamp( f, vec2( inner ), vec2( 1.0 - inner ) );
        vec2 c = ( f + m.xy ) * m.z;

        #if __VERSION__ >= 300
          s3mResult = textureLod( tex, c, mip );
        #else
          s3mResult = texture2D( tex, c );
        #endif
      }
      return s3mResult;
    }
  #endif
  #if defined(S3M_ATLAS_SEC) || defined(S3M_PLAIN_SEC)
    uniform sampler2D uSecMap;
    varying vec2 vSecUv;
  #endif
  #ifdef S3M_ATLAS
    varying vec4 vAtlasRect;
    #ifdef S3M_ATLAS_SEC
      uniform vec2 uAtlasDim1;
      varying vec4 vSecRect;
    #endif

    /**
     * 按指定 mip 档采样子区域（官方 czm_getTexColorForS3M 的内层循环体）。
     *
     * ★ 子区域 rect 的**右 1/3 不是贴图内容，是内联 mip 金字塔**：
     *   mip0 只占左 2/3，右 1/3 从上往下依次堆 1/2、1/4、1/8 缩略图，总高恰好 = rect 高。
     *   官方那句 width *= 2.0/3.0 就是为这个，不是「经验收缩系数」。
     *   数值实证：14 个块 691 条子纹理里 96.7% 满足「右侧 1/3 ≈ 左 2/3 的 1/2 下采样」
     *   （平均误差 6.8 vs 27.3）。
     *   所以 mip > 0 时采样点必须右移到 x + 2/3·w，并下移到 (2^(m-1)-1)/2^(m-1)。
     */
    vec4 s3mAtlasLod( vec2 uv, vec2 translate, vec2 scale, vec2 texSize, sampler2D tex, float mip ) {
      vec2 t = translate;
      if ( mip > 0.0 ) {
        t.x = translate.x + scale.x;
        float temp = pow( 2.0, mip - 1.0 );
        t.y = translate.y + scale.y * ( temp - 1.0 ) / temp;
      }
      float inv = 1.0 / pow( 2.0, mip );
      vec2 o = fract( uv );
      // 半纹素内缩，避免双线性把邻格内容混进来
      vec2 guard = vec2( pow( 2.0, mip ) / texSize.x, pow( 2.0, mip ) / texSize.y );
      o = clamp( o, guard, vec2( 1.0 ) - guard );
      return texture2D( tex, o * inv * scale + t );
    }

    /**
     * 图集采样入口：层级由 ceil/floor 两档各采一次再平均（官方同样做法），
     * 因为内联金字塔只有 2 的整数次幂，中间档必须靠混合。
     */
    vec4 s3mAtlasUnit( vec2 uv, vec4 rect, vec2 atlasDim, sampler2D tex ) {
      // 退化矩形 = 官方 batchId < 0：该纹理单元不参与合成（单出口，同 X4000 规避）
      vec4 s3mResult;
      if ( rect.z <= 0.0 || rect.w <= 0.0 ) {
        s3mResult = vec4( 1.0 );
      } else {
        vec2 dimPx = vec2( rect.z * atlasDim.x, rect.w * atlasDim.y );
        vec2 texSize = vec2( dimPx.x * ( 2.0 / 3.0 ), dimPx.y );
        float maxMip = log2( max( min( texSize.x, texSize.y ), 1.0 ) );
        vec2 scale = texSize / atlasDim;
        float mip = 0.0;
        s3mMipLevel( uv, texSize, maxMip, mip );
        vec4 hi = s3mAtlasLod( uv, rect.xy, scale, texSize, tex, ceil( mip ) );
        vec4 lo = s3mAtlasLod( uv, rect.xy, scale, texSize, tex, floor( mip ) );
        s3mResult = hi * 0.5 + lo * 0.5;
      }
      return s3mResult;
    }
  #endif
  uniform int uMode;
  uniform vec3 uColorA;
  uniform vec3 uColorB;
  uniform vec3 uColorC;
  uniform vec3 uSelColor;
  uniform int uSelMode;
  uniform float uSelOpacity;
  uniform float uSelEmissive;
  uniform float uDimFactor;
  uniform sampler2D uBatchTex;
  uniform sampler2D uBatchTex2;
  uniform float uBatchMix;
  uniform float uBatchTexWidth;
  uniform int uBatchTexActive;
  uniform float uFilterMinZ;
  uniform float uFilterMaxZ;
  uniform int uFilterHeightActive;
  uniform float uTime;
  uniform float uHeightMin;
  uniform float uHeightMax;
  uniform float uFloorHeight;
  uniform float uDim;
  uniform float uSelMix;
  ${GLSL_SELECTION_UNIFORMS}
  uniform float uRoofThreshold;
  uniform float uTexMix;
  uniform float uAmbientGain;
  uniform float uMetalness;
  uniform float uRoughness;
  uniform float uOpacity;
  uniform float uTileFade;
  uniform float uFade;
  varying float vBatchId;
  varying vec4 vVertColor;
  varying float vWorldZ;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;
  varying vec3 vS3MViewPos;
  uniform float uFlatShading;
  ${GLSL_BATCH_ROW_SAMPLERS}

  float s3mHash( float p ) {
    p = fract( p * 0.1031 );
    p *= p + 33.33;
    p *= p + p;
    return fract( p );
  }

  /**
   * 取整后的 batchId。
   *
   * vBatchId 是 varying：GPU 按像素做透视校正插值，即便一个三角形三个顶点的
   * aBatchId 完全相等，三次乘加各自的舍入误差也不会正好抵消，结果会带
   * 1e-7 量级的相对误差，而且逐像素不同（不同 GPU / 驱动还不一样）。
   *
   * 这个误差本身无害，但后面的哈希是混沌放大器：p → fract(p*0.1031) →
   * p*(p+33.33) → p*2p，每一级都把误差放大几十倍，三级下来 1e-7 就能放大到 O(1)。
   * 实测 batchId≈4.2 万时，1e-7 的抖动会让哈希输出在 0.20~0.78 之间乱跳，
   * 直接表现为整屏彩色噪点。所以凡是要「按 id 取值」的地方都必须先取整。
   */
  float s3mBatchId() {
    return floor( vBatchId + 0.5 );
  }

  vec3 s3mHsv( float h, float s, float v ) {
    vec3 k = vec3( 1.0, 2.0 / 3.0, 1.0 / 3.0 );
    vec3 p = abs( fract( vec3( h ) + k.xyz ) * 6.0 - vec3( 3.0 ) );
    return v * mix( vec3( 1.0 ), clamp( p - vec3( 1.0 ), 0.0, 1.0 ), s );
  }

  /**
   * 标准 4×4 Bayer 屏幕空间抖动阈值，返回值严格落在 (0, 1) 的 16 个中点（0.5/16..15.5/16）。
   * 纯浮点运算，WebGL1 / WebGL2 通用，不依赖位运算或纹理采样。
   */
  float s3mBayer4( vec2 fragCoord ) {
    vec2 c = floor( mod( fragCoord, 4.0 ) );
    float x0 = mod( c.x, 2.0 );
    float y0 = mod( c.y, 2.0 );
    float x1 = floor( c.x * 0.5 );
    float y1 = floor( c.y * 0.5 );
    float b0 = ( y0 < 0.5 ) ? ( x0 * 2.0 ) : ( 3.0 - x0 * 2.0 );
    float b1 = ( y1 < 0.5 ) ? ( x1 * 2.0 ) : ( 3.0 - x1 * 2.0 );
    return ( b0 * 4.0 + b1 + 0.5 ) / 16.0;
  }
`;

const FRAG_COLOR = /* glsl */ `
  float s3mH = clamp( ( vWorldZ - uHeightMin ) / max( uHeightMax - uHeightMin, 0.001 ), 0.0, 1.0 );
  vec3 s3mBase = diffuseColor.rgb;   // 已含 diffuse × map
  // 瓦片 LOD 过渡：Bayer 4×4 屏幕空间抖动交叉淡入/淡出（全程留在不透明通道，无露底变白与透明排序闪烁）。
  //   uTileFade == 1.0          → 正常满显示（快路径，零开销）
  //   0.0 <= uTileFade < 1.0    → 子瓦淡入：bayer > uTileFade 时 discard
  //   uTileFade < 0.0           → 父瓦互补淡出（编码为 -(1.0 + progress)）：bayer <= progress 时 discard
  if ( uTileFade < 0.999 ) {
    float s3mDither = s3mBayer4( gl_FragCoord.xy );
    if ( uTileFade < 0.0 ) {
      if ( s3mDither <= ( -uTileFade - 1.0 ) ) discard;
    } else {
      if ( s3mDither > uTileFade ) discard;
    }
  }
  // 图层整体透明度（共享 uniform）；瓦片过渡已由上面 Bayer 抖动完成，不再进透明混合
  diffuseColor.a *= uOpacity;
  // 顶点色 alpha：官方 outColor = baseColorWithAlpha * uDiffuseColor，alpha 走的就是这条路。
  // 实测 3D-BIMbuilding-2 / SMID 4421 的材质无纹理、diffuse.a = 1，透明度只存在于
  // 顶点色 alpha（u8 63/255 ≈ 0.247）。不乘进来，这一片就是实心色。
  diffuseColor.a *= vVertColor.a;
  // 所有按单体取值（配色 / 状态纹理 / 选中判定）都走取整后的 id，避免插值噪声
  float s3mBid = s3mBatchId();

  // 法线：优先使用顶点插值法线；若退化或为平面着色，使用屏幕导数精确计算真实几何法线
  vec3 s3mNorm = length( vWorldNormal ) > 0.1 ? normalize( vWorldNormal ) : normalize( cross( dFdx( vWorldPos ), dFdy( vWorldPos ) ) );

  if ( uMode == 0 || uMode == 2 ) {
    // 白膜 / 单色：丢掉贴图，只留光照
    diffuseColor.rgb = uColorA;
  } else if ( uMode == 1 ) {
    // 原色：贴图 × 顶点色
    diffuseColor.rgb = s3mBase * vVertColor.rgb;
  } else if ( uMode == 3 ) {
    // 按高度连续渐变
    diffuseColor.rgb = mix( uColorA, uColorB, s3mH );
  } else if ( uMode == 4 ) {
    // 按楼层：先算楼层数再归一化，形成分层色带
    float floors = floor( ( vWorldZ - uHeightMin ) / max( uFloorHeight, 0.5 ) );
    float total = max( floor( ( uHeightMax - uHeightMin ) / max( uFloorHeight, 0.5 ) ), 1.0 );
    diffuseColor.rgb = mix( uColorA, uColorB, floors / total );
  } else if ( uMode == 5 ) {
    // 按单体：同一个 batchId 同色，相邻单体色相拉开（必须用取整后的 id，见 s3mBatchId）
    diffuseColor.rgb = s3mHsv( s3mHash( s3mBid * 7.31 + 1.0 ), 0.52, 0.95 );
  } else if ( uMode == 6 ) {
    // 动态扫描：底色按高度渐变，一条亮带自下而上循环
    float scan = fract( uTime * 0.18 );
    float glow = smoothstep( 0.10, 0.0, abs( s3mH - scan ) );
    diffuseColor.rgb = mix( uColorA, uColorB, s3mH ) + uColorC * glow * 1.2;
  } else {
    // 模式 7（顶/侧分色）与模式 8（顶面分色 + 侧面高度渐变）：局部 ENU 以 Z 朝天
    float th = uRoofThreshold > 0.0 ? uRoofThreshold : 0.65;
    float isRoof = smoothstep( th - 0.08, th + 0.08, abs( s3mNorm.z ) );
    vec3 sideCol = ( uMode == 7 ) ? uColorB : mix( uColorB, uColorC, s3mH );
    diffuseColor.rgb = mix( sideCol, uColorA, isRoof );
  }

  // 叠加在原色贴图上：保留窗框、玻璃幕墙、材质纹理与顶点色
  if ( uMode != 1 && uTexMix > 0.001 ) {
    vec3 origTex = s3mBase * vVertColor.rgb;
    vec3 overlay = origTex * diffuseColor.rgb * 1.35;
    diffuseColor.rgb = mix( diffuseColor.rgb, overlay, uTexMix );
  }

  // 1. 高度范围过滤
  if ( uFilterHeightActive > 0 ) {
    if ( vWorldZ < uFilterMinZ || vWorldZ > uFilterMaxZ ) discard;
  }

  // 2. 单体状态过滤（隐藏）与单体独立改色
  bool hasCustomColor = false;
  if ( uBatchTexActive > 0 && s3mBid >= 0.0 ) {
    // 用取整后的 id 采样：否则逐像素的插值误差会让纹素在边界上来回跳，同样出彩色噪点
    float s3mU = ( s3mBid + 0.5 ) / uBatchTexWidth;
    vec4 bState = s3mSampleBatchRow0( uBatchTex, uBatchTex2, vec2( s3mU, 0.08333333 ), uBatchMix );
    if ( bState.a < ${FEATURE_HIDDEN_TEST} ) {
      discard; // 属于被过滤隐藏的单体
    }
    if ( bState.r >= 0.0 ) {
      // 单体独立自定义颜色
      diffuseColor.rgb = bState.rgb;
      hasCustomColor = true;
    }
    // 单体独立透明度（状态纹理第 2 行 alpha，0 = 无覆盖）。
    // 与全局 uOpacity（diffuseColor.a 初值）和图集贴图自带 alpha 逐级叠乘
    vec4 bOffset = s3mSampleBatchRow1( uBatchTex, uBatchTex2, vec2( s3mU, 0.25 ), uBatchMix );
    if ( bOffset.a > 0.0 ) {
      diffuseColor.a *= bOffset.a;
    }
  }

  // 3. 选中单体高亮 + 其余压暗
  float s3mSel = ${glslSelectionFactor('s3mBid')};
  if ( s3mSel > 0.5 && uSelMix > 0.001 ) {
    if ( hasCustomColor ) {
      // 若当前建筑已有用户固定的独立颜色，选中时保留该颜色，仅做轻微高亮叠色提示
      if ( uSelMode == 0 || uSelMode == 1 ) {
        diffuseColor.rgb = mix( diffuseColor.rgb, uSelColor, uSelOpacity * 0.35 );
      }
    } else {
      if ( uSelMode == 0 ) {
        // 纯色覆盖（经典纯高亮色）
        diffuseColor.rgb = uSelColor;
      } else if ( uSelMode == 1 ) {
        // 叠加原图（半透明混色，保留纹理贴图）
        diffuseColor.rgb = mix( diffuseColor.rgb, uSelColor, uSelOpacity );
      } else if ( uSelMode == 2 ) {
        // 叠乘模式（明暗对比强）
        diffuseColor.rgb = mix( diffuseColor.rgb, diffuseColor.rgb * uSelColor * 1.5, uSelOpacity );
      }
    }
    // uSelMode == 3 为 glowOnly，保持 diffuseColor.rgb 不变
  } else {
    diffuseColor.rgb *= mix( 1.0, uDimFactor, uDim );
  }

  // 压暗乘子放在最后：mode 分支会整体覆写 diffuseColor.rgb，
  // 放在前面会被覆盖掉。setMode 的 fade-through 就靠它。
  diffuseColor.rgb *= uFade;
`;

/**
 * direct 管线（lightingPreset: 'supermap' 完整版）的着色器片段。
 *
 * 官方整条管线（S3MTilesFS.js）：贴图字节值不解码 → sRGB 数值空间直乘
 * Lambert（Sun 0.8 / Ambient 0.7，无高光无 tonemap）→ 直出。
 * 我们保留 three 的 sRGB 输出 OETF（不动共享 renderer，底图不受影响），
 * 在片元末尾把颜色先压回 linear，OETF 再把它还原成官方直乘的原始数值。
 */
const FRAG_DIRECT_PARS = /* glsl */ `
  #ifdef S3M_DIRECT_COLOR
    uniform vec3 uSunDirection;

    // 精确 sRGB EOTF 逆（与 renderer 输出端的 OETF 互逆），不是 pow 2.2 近似
    vec3 s3mSRGBToLinear( vec3 c ) {
      return mix( c / 12.92, pow( ( c + 0.055 ) / 1.055, vec3( 2.4 ) ), step( vec3( 0.04045 ), c ) );
    }
  #endif
`;

const FRAG_DIRECT_MAIN = /* glsl */ `
  #ifdef S3M_DIRECT_COLOR
    // 官方 S3MTilesFS.js:255-263：uDiffuseColor.rgb * (SunLightColor * NdotL + AmbientLightColor)
    // Sun=0.8、Ambient=0.7；uAmbientColor 数据里恒为 (1,1,1)，并入常数
    float s3mNL = max( dot( s3mNorm, normalize( uSunDirection ) ), 0.0 );
    vec3 s3mDirectOut = diffuseColor.rgb * ( 0.8 * s3mNL + vec3( 0.7 ) );
    s3mDirectOut = s3mSRGBToLinear( max( s3mDirectOut, vec3( 0.0 ) ) );
    outgoingLight = s3mDirectOut;
  #endif
`;

const FRAG_EMISSIVE = /* glsl */ `
  float s3mSelE = ${glslSelectionFactor('s3mBatchId()')};
  // glowOnly 模式下表面不自发光，只保留描边边框；其他模式下适度发光
  if ( uSelMode != 3 ) {
    totalEmissiveRadiance += uSelColor * s3mSelE * uSelMix * ( uSelEmissive * 0.4 );
  }
  // 直通自发光微调 / 环境光底色提升：补偿背光阴影面（尤其 TOP_SIDE 立面），避免光照阴影面过暗
  if ( uAmbientGain > 0.001 ) {
    totalEmissiveRadiance += diffuseColor.rgb * uAmbientGain;
  }
`;

const FRAG_BAKE = /* glsl */ `
  #ifdef S3M_ATLAS_SEC
    // 官方 getTextureColorForS3M = firstColor(base) * secColor(bake)，
    // 两套独立的 rect / 尺寸（实测 base 11 条、bake 1 条，条数并不相同）
    diffuseColor *= s3mAtlasUnit( vSecUv, vSecRect, uAtlasDim1, uSecMap );
  #elif defined(S3M_PLAIN_SEC)
    #ifdef USE_MAP
      #ifdef S3M_SEC_TEXCOORD_Z
        diffuseColor *= s3mTexCoordZUnit( vSecUv, vSecTexMatrix, uSecMap, uAtlasDim1.x );
      #else
        diffuseColor *= texture2D( uSecMap, vSecUv );
      #endif
    #endif
  #endif
`;

const FRAG_ATLAS_MAP = /* glsl */ `
        #ifdef USE_MAP
          vec4 sampledDiffuseColor = s3mAtlasUnit( vMapUv, vAtlasRect, uAtlasDim, map );
          diffuseColor *= sampledDiffuseColor;
        #endif
      `;

const FRAG_TEXCOORD_Z_MAP = /* glsl */ `
        #ifdef USE_MAP
          diffuseColor *= s3mTexCoordZUnit( vMapUv, vTexMatrix, map, uAtlasDim.x );
        #endif
      `;

/**
 * 片元法线覆盖：平面着色时用屏幕导数算真实几何法线。
 *
 * 注入在 `<normal_fragment_begin>` 之后——此时 three 已按平滑路径算好 `normal`
 * （来自插值 vNormal）；uFlatShading > 0.5 时用视图空间位置的导数叉积覆盖它，
 * 数学上与 three 的 FLAT_SHADED 分支逐点一致（vS3MViewPos 符号对齐 vViewPosition）。
 * 因为是运行期分支而非编译期 define，切 shading 不再触发重编译。
 */
const FRAG_NORMAL = /* glsl */ `
  if ( uFlatShading > 0.5 ) {
    vec3 s3mFlatN = normalize( cross( dFdx( vS3MViewPos ), dFdy( vS3MViewPos ) ) );
    // three 的 define 是 DOUBLE_SIDED / FLIP_SIDED，没有 USE_ 前缀 —— 写错等于
    // 分支永远不生效，双面材质的平面着色法线不翻面，背面光照整体反相。
    #ifdef DOUBLE_SIDED
      s3mFlatN = s3mFlatN * ( float( gl_FrontFacing ) * 2.0 - 1.0 );
    #endif
    #ifdef FLIP_SIDED
      s3mFlatN = - s3mFlatN;
    #endif
    normal = s3mFlatN;
  }
`;

/**
 * 金属度 / 粗糙度覆盖。
 *
 * 注入点必须是 `#include <metalnessmap_fragment>` 之后 —— 两个 chunk 各自
 * `float roughnessFactor = roughness;` / `float metalnessFactor = metalness;`，
 * 之前引用会「变量未声明」，之后就落在 `lights_physical_fragment` 之前，
 * 改完立刻参与 GGX 计算。
 *
 * 用共享 uniform 而不是改 `material.metalness`：材质是一 mesh 一份，逐 mesh 改是
 * O(meshes)；uniform 改一次全场景生效，也能走样式动画插值。
 *
 * 注意：`lambert` 光照模型里没有这两个 include，注入是 no-op，金属度自然无效。
 */
const FRAG_SURFACE = /* glsl */ `
  if ( uMetalness >= 0.0 ) metalnessFactor = clamp( uMetalness, 0.0, 1.0 );
  if ( uRoughness >= 0.0 ) roughnessFactor = clamp( uRoughness, 0.04, 1.0 );
`;

/**
 * 无环境贴图时的 PBR 金属程序化半球 IBL 兜底。
 *
 * S3M PBR 金属材质（如 3D-PowerPlant-2 储罐、3D-BianDianZhan3 拉丝铝，metallicFactor=1）
 * 在默认无 envMap 时漫反射被 (1-metalness) 清零、又无 IBL 补能，会整片死黑；
 * 仅在 #if defined(STANDARD) && !defined(USE_ENVMAP) 且 metalnessFactor > 0.01 时生效，
 * 非金属模型零影响，用户调用 setEnvironment() 后自动退场。
 */
const FRAG_METAL_IBL = /* glsl */ `
  #if defined( STANDARD ) && !defined( USE_ENVMAP )
    if ( metalnessFactor > 0.01 ) {
      vec3 s3mRefl = reflect( -geometryViewDir, geometryNormal );
      float s3mSkyMix = clamp( s3mRefl.y * 0.5 + 0.5, 0.0, 1.0 );
      vec3 s3mHemiEnv = mix( vec3( 0.42, 0.44, 0.48 ), vec3( 0.92, 0.96, 1.0 ), s3mSkyMix );
      s3mHemiEnv = mix( s3mHemiEnv, vec3( 0.68 ), material.roughness * 0.65 );
      float s3mNdotV = clamp( dot( geometryNormal, geometryViewDir ), 0.0, 1.0 );
      vec3 s3mFresnel = material.specularColor + ( vec3( 1.0 ) - material.specularColor ) * pow( 1.0 - s3mNdotV, 5.0 ) * ( 1.0 - material.roughness * 0.7 );
      reflectedLight.indirectSpecular += s3mHemiEnv * s3mFresnel * metalnessFactor;
    }
  #endif
`;

/** 根据材质宏开关构造主材质的声明式着色器补丁列表 */
export function buildStyledShaderPatches(opts: {
  atlas: boolean;
  texCoordZ: boolean;
  secMap: boolean;
  direct: boolean;
}): ShaderPatch[] {
  const patches: ShaderPatch[] = [
    { stage: 'vertex', hook: '#include <common>', mode: 'after', code: VERT_PARS },
    { stage: 'vertex', hook: '#include <beginnormal_vertex>', mode: 'after', code: VERT_SETUP },
    { stage: 'vertex', hook: '#include <begin_vertex>', mode: 'after', code: VERT_ELEVATION },
    // `VERT_WORLD` 只写自己的 varying，**不能**顺手把 three 的 `worldpos_vertex` 删掉：
    // 那个 include 才会声明 `worldPosition`，而 `#include <shadowmap_vertex>` /
    // `#include <envmap_vertex>` 都在读它。替换掉就等于把变量声明一起删了 ——
    // 一旦启用阴影或 `setEnvironment()`（USE_ENVMAP），GLSL 直接编译失败、整层黑屏。
    { stage: 'vertex', hook: '#include <worldpos_vertex>', mode: 'before', code: VERT_WORLD },

    {
      stage: 'fragment',
      hook: '#include <common>',
      mode: 'after',
      code: `${FRAG_PARS}${opts.direct ? FRAG_DIRECT_PARS : ''}`,
    },
    { stage: 'fragment', hook: '#include <color_fragment>', mode: 'after', code: FRAG_COLOR },
    { stage: 'fragment', hook: '#include <emissivemap_fragment>', mode: 'after', code: FRAG_EMISSIVE },
  ];

  if (opts.direct) {
    // s3mNorm（FRAG_COLOR 里定义）之后、three 组装 outgoingLight 之前整体接管：
    // PBR 的 specular / 环境项全被丢弃 —— 官方模型里 totalSpecularLight 恒为 0
    patches.push({ stage: 'fragment', hook: '#include <opaque_fragment>', mode: 'before', code: FRAG_DIRECT_MAIN });
  }

  if (opts.atlas) {
    // onBeforeCompile 收到的还是未展开的 `#include <map_fragment>`，不是 include 里的
    // `texture2D( map, vMapUv )`。只替换后者会静默 no-op，最终仍按整张图集普通采样。
    patches.push({
      stage: 'fragment',
      hook: '#include <map_fragment>',
      mode: 'replace',
      code: `${FRAG_ATLAS_MAP}${opts.secMap ? `\n${FRAG_BAKE}` : ''}`,
    });
  } else if (opts.texCoordZ) {
    // 普通 S3M + uv 第三分量：逐顶点决定「用不用贴图 / 用哪块子区域」。
    // 官方就是这个分支让 BIM 的墙体保持纯色（custom0 = -99999 的顶点直接返回白），
    // 而我们过去一律整张平铺，才会出现「一个面重复铺满整张 uv 贴片」。
    // 同时携带第二张烘焙阴影图（secMap）时必须接上 FRAG_BAKE，否则 S3M 3.0 双纹理烘焙阴影丢失。
    patches.push({
      stage: 'fragment',
      hook: '#include <map_fragment>',
      mode: 'replace',
      code: `${FRAG_TEXCOORD_Z_MAP}${opts.secMap ? `\n${FRAG_BAKE}` : ''}`,
    });
  } else if (opts.secMap) {
    patches.push({ stage: 'fragment', hook: '#include <map_fragment>', mode: 'after', code: FRAG_BAKE });
  }

  // 平面 / 平滑着色：运行期分支（见 FRAG_NORMAL），不再依赖 flatShading define
  patches.push({ stage: 'fragment', hook: '#include <normal_fragment_begin>', mode: 'after', code: FRAG_NORMAL });

  // 金属度 / 粗糙度覆盖：紧跟在 metalnessmap_fragment 之后
  // （lambert 模板里没有这个 include，optional 允许跳过，符合预期）
  patches.push({
    stage: 'fragment',
    hook: '#include <metalnessmap_fragment>',
    mode: 'after',
    code: FRAG_SURFACE,
    optional: true,
  });

  // 无 envMap 时给高金属度 PBR 补程序化半球间接反射（仅 STANDARD 且 !USE_ENVMAP 生效）
  patches.push({
    stage: 'fragment',
    hook: '#include <lights_fragment_end>',
    mode: 'after',
    code: FRAG_METAL_IBL,
    optional: true,
  });

  return patches;
}

export function createStyledMaterial(opts: StyledMaterialOptions): StyledMaterial {
  const uniforms = opts.uniforms;
  // 档位解析：显式传参 > 模块级默认。图层级隔离就靠这一行 —— 各图层把自己的
  // 档位透传进来，不再共享同一份模块级状态。
  const quality: MaterialQuality = normalizeMaterialQuality(opts.materialQuality) ?? getMaterialQuality();
  // 两种光照模型共用的参数。注入的 chunk 只动 diffuseColor / normal / transformed，
  // 在 Standard 与 Lambert 的 shader 里都存在同名 include，所以模板不用分支。
  const baseParams = {
    color: opts.color ?? new THREE.Color(0xffffff),
    map: opts.map ?? null,
    side: opts.side ?? THREE.DoubleSide,
    transparent: !!opts.transparent,
    opacity: opts.opacity ?? 1,
    depthWrite: opts.transparent ? false : true,
    // 白模 / OSGB 的法线多是共享顶点平均出来的，平滑插值会让墙面出现斑驳。
    // 平面 / 平滑不再走 three 的 flatShading define（那是编译期变体，切换必重编译），
    // 改由共享 uniform uFlatShading 在片元里二选一：材质恒为平滑，program 因此稳定。
    flatShading: false,
    // 顶点色、贴图全部在自定义 chunk 里处理，不让 three 插手
    vertexColors: false,
    alphaTest: opts.alphaTest ?? 0,
  };
  const mat = (
    quality === 'lambert'
      ? new THREE.MeshLambertMaterial({
          ...baseParams,
          ...(opts.emissive ? { emissive: opts.emissive } : {}),
          ...(opts.emissiveMap ? { emissiveMap: opts.emissiveMap } : {}),
          ...(opts.aoMap ? { aoMap: opts.aoMap, aoMapIntensity: opts.aoMapIntensity ?? 1 } : {}),
        })
      : new THREE.MeshStandardMaterial({
          ...baseParams,
          roughness: opts.roughness ?? 0.95,
          metalness: opts.metalness ?? 0,
          ...(opts.metalnessMap ? { metalnessMap: opts.metalnessMap } : {}),
          ...(opts.roughnessMap ? { roughnessMap: opts.roughnessMap } : {}),
          ...(opts.normalMap ? { normalMap: opts.normalMap, normalScale: opts.normalScale ?? new THREE.Vector2(1, 1) } : {}),
          ...(opts.aoMap ? { aoMap: opts.aoMap, aoMapIntensity: opts.aoMapIntensity ?? 1 } : {}),
          ...(opts.emissive ? { emissive: opts.emissive } : {}),
          ...(opts.emissiveMap ? { emissiveMap: opts.emissiveMap } : {}),
        })
  ) as StyledMaterial;

  // 选中单体编号（uSelBatch 默认 -1）与整块选中标志（uSelWhole 默认 0）：每个 Mesh 独立
  const { uSelBatch, uSelWhole } = createSelectionUniforms();
  // shading 开关：跟随共享 uniforms（改一次全场景生效）；测试里可能不传
  // uniforms，这里兜底一份独立对象，与旧代码容忍 uniforms === undefined 的口径一致。
  // 兼容旧参数：显式传 flatShading: false（旧语义 = smooth）映射为初始值 0
  const uFlatShading = uniforms?.uFlatShading ?? { value: opts.flatShading === false ? 0 : 1 };
  const uBatchTex = opts.batchUniforms?.uBatchTex ?? { value: DUMMY_BATCH_TEX };
  const uBatchTex2 = opts.batchUniforms?.uBatchTex2 ?? { value: DUMMY_BATCH_TEX };
  const uBatchTexWidth = opts.batchUniforms?.uBatchTexWidth ?? { value: 1.0 };
  const uBatchTexActive = opts.batchUniforms?.uBatchTexActive ?? { value: 0 };
  /** 单块瓦片的淡入系数：逐材质独享（每块网格一份材质），默认 1 = 完全显示 */
  const uTileFade = { value: 1 };

  // 图集材质：只有几何确实带了 aAtlasRect 才开这个宏，否则缺属性会采到 (0,0) 的默认值
  const atlas = !!opts.atlas && !!opts.map;
  // uv 第三分量：同样要求几何真的带 aTexCoordZ，且没有贴图时没有意义。
  // atlas 优先——S3MBLOCK 图集的 aAtlasRect 已经表达了子区域，两者不会同时出现。
  const texCoordZ = !atlas && !!opts.texCoordZ && !!opts.map;
  const secMap = opts.secMap ?? null;
  const secTexCoordZ = !atlas && !!opts.secTexCoordZ && !!secMap;
  const direct = (opts.colorPipeline ?? getColorPipeline()) === 'direct';
  const bakeMercator = !!opts.bakeMercator;
  const defs: Record<string, string> = {};
  if (atlas) defs.S3M_ATLAS = '';
  if (texCoordZ) defs.S3M_TEXCOORD_Z = '';
  if (secMap && atlas) defs.S3M_ATLAS_SEC = '';
  if (secMap && !atlas) defs.S3M_PLAIN_SEC = '';
  if (secTexCoordZ) defs.S3M_SEC_TEXCOORD_Z = '';
  if (direct) defs.S3M_DIRECT_COLOR = '';
  if (bakeMercator) defs.S3M_BAKED_MERCATOR = '';
  if (Object.keys(defs).length > 0) mat.defines = { ...(mat.defines as Record<string, string>), ...defs };
  // 官方 uTextureDim = (base宽, base高, bake宽, bake高)，取实际绑定纹理的像素尺寸
  const uAtlasDim = { value: new THREE.Vector2(opts.map?.image?.width || 1, opts.map?.image?.height || 1) };
  const uAtlasDim1 = { value: new THREE.Vector2(secMap?.image?.width || 1, secMap?.image?.height || 1) };

  const uTilePivot = { value: opts.tilePivot ? opts.tilePivot.clone() : new THREE.Vector3(0, 0, 0) };
  const uInvTileScale = { value: opts.invTileScale ? opts.invTileScale.clone() : new THREE.Vector3(1, 1, 1) };
  const patches = buildStyledShaderPatches({ atlas, texCoordZ, secMap: !!secMap, direct });

  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms, {
      uTilePivot,
      uInvTileScale,
      uSelBatch,
      uSelWhole,
      uFlatShading,
      uBatchTex,
      uBatchTex2,
      uBatchTexWidth,
      uBatchTexActive,
      uTileFade,
      uSecMap: { value: secMap },
      // direct 管线需要主光方向；没接共享 uniforms 时（单测/独立构建）给个默认值保证能编译
      ...(direct ? { uSunDirection: uniforms?.uSunDirection ?? { value: new THREE.Vector3(0.5, 0.5, 0.7071).normalize() } } : {}),
      uAtlasDim,
      uAtlasDim1,
    });

    applyShaderPatches(shader, patches);
  };

  // 不同材质共用同一段注入代码，必须让 three 认为它们的 program 可复用；
  // 但图集 / 烘焙两套宏会改注入结果，必须进 cacheKey，否则会复用错 program。
  mat.customProgramCacheKey = () =>
    `s3m-styled${atlas ? '-atlas' : ''}${texCoordZ ? '-texz' : ''}${secMap ? (atlas ? '-bake' : '-sec') : ''}${secTexCoordZ ? '-sectexz' : ''}${direct ? '-direct' : ''}`;

  Object.assign(mat.userData, {
    uSelBatch,
    uSelWhole,
    // 拾取材质挂共享 uniform 引用而不是拷数值，主材质更新后拾取自动跟上
    uSelElevation: uniforms?.uSelElevation,
    uBatchMix: uniforms?.uBatchMix,
    uPathTex: uniforms?.uPathTex,
    uPathCount: uniforms?.uPathCount,
    uPathTime: uniforms?.uPathTime,
    uPathTexActive: uniforms?.uPathTexActive,
    uBatchTex,
    uBatchTex2,
    uBatchTexWidth,
    uBatchTexActive,
    uTileFade,
    uFlatShading,
    uTilePivot,
    uInvTileScale,
    s3mOpts: opts,
    s3mQuality: quality,
    isStyled: true,
  });
  return mat;
}

/**
 * 恢复材质的「基础」混合状态（淡入结束 / 清除单体淡化 / 全局透明度滑回 1 时调用）。
 *
 * 材质的最终透明 = **自身语义透明**（alphaMode blend / 顶点色 alpha < 1 / 水面，
 * 创建时算好记在 `userData.s3mOpts.transparent`）|| 图层全局半透明。
 *
 * 以前各处恢复逻辑只看图层透明度（`transparent && !layerTransparent → false`），
 * 会把自身就是透明的材质（如 3D-BIMbuilding-2 的 SMID 4421）误关成不透明——
 * 症状是「刚进场景没透明度，切换材质质感重建后又有了」。
 *
 * depthWrite 跟随：自身 blend 材质保持创建时的 false；临时透明（淡入 / 全局淡出）
 * 则尊重调用方的 keepDepthWrite（默认 true，保持深度写入防漏背面）。
 */
export function restoreBaseBlendState(
  mat: THREE.Material,
  layerTransparent: boolean,
  keepDepthWrite = true
): void {
  const opts = (mat as StyledMaterial).userData?.s3mOpts as StyledMaterialOptions | undefined;
  const baseTransparent = opts?.transparent === true;
  mat.transparent = baseTransparent || layerTransparent;
  mat.depthWrite = baseTransparent ? false : mat.transparent ? keepDepthWrite : true;
}
