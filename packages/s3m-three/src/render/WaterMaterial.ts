/**
 * 内置动态水面着色器（opt-in，消费 `*.water` 解析结果 `WaterEffect`）
 *
 * 使用程序化双层滚动波纹法线扰动 + 菲涅尔反射混合 + 太阳镜面高光，
 * 零外部贴图依赖，与 S3M 的 `uTime` / `uOpacity` / `clippingPlanes` 全链路协同。
 * 默认关闭（由 `BuildTileOptions.waterAnimation: true` 显式开启，遵守不变式 ①）。
 */
import * as THREE from 'three';
import type { WaterEffect } from '../tileset/water.js';
import type { StyleUniforms } from '../core/types.js';

export function createAnimatedWaterMaterial(
  water: WaterEffect,
  uniforms: StyleUniforms
): THREE.ShaderMaterial {
  const wc = water.waterColour;
  const tc = water.tintColour;
  const opacity = Math.min(1, Math.max(0, wc[3]));
  const transparent = opacity < 0.999;

  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: uniforms.uTime,
      uOpacity: uniforms.uOpacity ?? { value: 1 },
      uTileFade: { value: 1 },
      uWaterColor: { value: new THREE.Vector3(wc[0], wc[1], wc[2]).multiplyScalar(water.waterBrightness) },
      uTintColor: { value: new THREE.Vector3(tc[0], tc[1], tc[2]) },
      uWaterAlpha: { value: opacity },
      uFresnelPower: { value: water.fresnelPower },
      uFresnelRange: { value: new THREE.Vector2(water.minFresnel, water.maxFresnel) },
      uNoiseParams: { value: new THREE.Vector4(water.scale, water.noiseScale, water.scroll, water.noise) },
      uBumpSpeed: { value: new THREE.Vector2(water.bumpSpeed[0], water.bumpSpeed[1]) },
      uSunDirection: uniforms.uSunDirection ?? { value: new THREE.Vector3(0.5, 0.5, 0.7071).normalize() },
    },
    clipping: true,
    transparent,
    depthTest: true,
    depthWrite: !transparent,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      #include <clipping_planes_pars_vertex>
      varying vec3 vLocalPos;
      varying vec3 vViewDir;

      void main() {
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        #include <clipping_planes_vertex>
        vLocalPos = position;
        vViewDir = normalize(-mvPosition.xyz);
        gl_Position = projectionMatrix * mvPosition;
      }
    `,
    fragmentShader: /* glsl */ `
      #include <clipping_planes_pars_fragment>

      uniform float uTime;
      uniform float uOpacity;
      uniform float uTileFade;
      uniform vec3 uWaterColor;
      uniform vec3 uTintColor;
      uniform float uWaterAlpha;
      uniform float uFresnelPower;
      uniform vec2 uFresnelRange;
      uniform vec4 uNoiseParams; // (scale, noiseScale, scroll, noise)
      uniform vec2 uBumpSpeed;
      uniform vec3 uSunDirection;

      varying vec3 vLocalPos;
      varying vec3 vViewDir;

      // 程序化多波叠加高度场，用于实时求水面微法线
      float waveHeight(vec2 p, float t) {
        vec2 p1 = p * 0.12 + uBumpSpeed * (0.04 * t * uNoiseParams.z);
        vec2 p2 = p * 0.27 - uBumpSpeed.yx * (0.06 * t * uNoiseParams.z);
        float w1 = sin(p1.x * 1.7 + sin(p1.y * 1.3 + t * 0.8)) * 0.5;
        float w2 = cos(p2.y * 2.1 + cos(p2.x * 1.9 - t * 1.1)) * 0.35;
        float w3 = sin((p1.x + p2.y) * 3.3 + t * 1.5) * 0.15;
        return (w1 + w2 + w3) * uNoiseParams.w;
      }

      void main() {
        #include <clipping_planes_fragment>

        float tileScale = max(1.0, uNoiseParams.x) * 0.05;
        vec2 p = vLocalPos.xy * tileScale;
        float eps = 0.08;
        float h0 = waveHeight(p, uTime);
        float hx = waveHeight(p + vec2(eps, 0.0), uTime);
        float hy = waveHeight(p + vec2(0.0, eps), uTime);

        float strength = clamp(uNoiseParams.y * 4.0, 0.02, 0.6);
        vec3 n = normalize(vec3((h0 - hx) * strength / eps, (h0 - hy) * strength / eps, 1.0));
        vec3 v = normalize(vViewDir);
        float ndotv = clamp(abs(dot(n, v)), 0.0, 1.0);

        float fresnel = mix(uFresnelRange.x, uFresnelRange.y, pow(1.0 - ndotv, max(0.2, uFresnelPower)));
        vec3 skyColor = clamp(uWaterColor * 1.45 + uTintColor + vec3(0.18, 0.25, 0.32), 0.0, 1.0);
        vec3 baseColor = mix(uWaterColor + uTintColor * 0.3, skyColor, fresnel);

        vec3 l = normalize(uSunDirection);
        vec3 h = normalize(l + v);
        float spec = pow(max(dot(n, h), 0.0), 48.0) * 0.45;

        vec3 finalRgb = clamp(baseColor + vec3(spec), 0.0, 1.0);
        float alpha = clamp(uWaterAlpha * uOpacity * uTileFade, 0.0, 1.0);
        gl_FragColor = vec4(finalRgb, alpha);
      }
    `,
  });

  mat.userData.s3mWater = true;
  mat.userData.isAnimatedWater = true;
  mat.userData.s3mOpts = { transparent };
  mat.userData.uTileFade = mat.uniforms.uTileFade;
  return mat;
}
