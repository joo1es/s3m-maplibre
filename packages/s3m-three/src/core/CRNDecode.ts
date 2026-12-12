/**
 * CRN（crunch）纹理 → DXT 块数据
 *
 * S3M 的 `pixelFormat` 26 / 27 都是 CRN 容器（`CRN_DXT5` / `STANDARD_CRN`）：
 * 里面不再是裸 DXT 块，而是 crunch 自己的一套熵编码，必须先转码回 DXT 才能上传。
 * iServer 在「纹理压缩 = CRN_DXT5」时会把整包纹理都压成这个格式，所以这不是边角情况。
 *
 * 官方 SDK 走的是同一套 wasm（见 src/vendor/crunch_decoder.module.js），
 * 这里只做一件事：把 S3M 的裸块交给 wasm，拿回 DXT 字节，再交回现有的 DXT 解码链路。
 */
import type { CrunchModule } from '../vendor/crunch_decoder.module.js';
import { describeImageSize, isSaneImageSize } from './imageLimits.js';

export interface CRNResult {
  width: number;
  height: number;
  /** CRN 里打包的 mip 层数（我们只取第 0 层，其余交给 three 生成） */
  levels: number;
  /** 1 / 3 / 5 */
  dxtFormat: 1 | 3 | 5;
  /** 第 0 层的 DXT 块数据 */
  data: Uint8Array;
}

let modulePromise: Promise<CrunchModule> | null = null;
let customCrunchLoader: (() => Promise<CrunchModule>) | null = null;

/**
 * 注入外部 Crunch (CRN) 解码器加载函数；传 `null` 恢复默认的内联按需加载。
 */
export function setCrunchDecoderLoader(loader: (() => Promise<CrunchModule>) | null): void {
  customCrunchLoader = loader;
  modulePromise = null;
}

/**
 * wasm 是否真的可用。
 *
 * 注意：胶水在实例化开始前就把 `Module.asm` 赋成了空对象，所以「asm 存在」不等于
 * 「就绪」——必须看导出表里有没有东西，否则 `_malloc` 会在内部对一个 undefined 调 apply。
 */
function isReady(m: CrunchModule): boolean {
  return !!m.asm && Object.keys(m.asm).length > 0;
}

/** wasm 只在真的遇到 CRN 纹理时才加载（内联在 vendor 里，不发额外请求） */
async function getCrunch(): Promise<CrunchModule> {
  if (!modulePromise) {
    modulePromise = (async () => {
      if (customCrunchLoader) return customCrunchLoader();
      const mod = await import('../vendor/crunch_decoder.module.js');
      const m = mod.default;
      if (!isReady(m)) {
        await new Promise<void>((resolve, reject) => {
          // `onRuntimeInitialized` 是**一次性**回调：wasm 实例化失败时它永远不会被调用，
          // 旧实现只靠 8ms 轮询兜底，于是这条链会每 8ms 醒一次、永远不结束
          // （既不 resolve 也不 reject —— 拿不到模块的所有 CRN 纹理请求全部挂死，
          // 定时器还在持续空转）。给一个上限，超时就 reject。
          const deadline = Date.now() + 15000;
          let timer: ReturnType<typeof setTimeout> | null = null;
          const settle = (fn: () => void): void => {
            if (timer !== null) clearTimeout(timer);
            timer = null;
            m.onRuntimeInitialized = undefined as unknown as () => void;
            fn();
          };
          m.onRuntimeInitialized = () => settle(resolve);
          const tick = (): void => {
            if (isReady(m)) return settle(resolve);
            if (Date.now() > deadline) {
              return settle(() => reject(new Error('[s3m] crunch wasm 初始化超时（15s）')));
            }
            timer = setTimeout(tick, 8);
          };
          tick();
        });
      }
      return m;
    })().catch((e) => {
      // 失败不缓存：否则同一个 rejected Promise 会被后续每张 CRN 纹理复用，
      // 一次加载抖动之后整层永久失败，只能刷新页面。
      modulePromise = null;
      throw e;
    });
  }
  return modulePromise;
}

/** CRN 文件头魔数 'Hx'；S3M 的纹理裸块没有容器头，但 crunch 负载自己保留了这两个字节 */
const CRN_MAGIC = [0x48, 0x78] as const;

function hasMagic(src: Uint8Array): boolean {
  return src.length >= 2 && src[0] === CRN_MAGIC[0] && src[1] === CRN_MAGIC[1];
}

/**
 * 解一个 CRN 块。失败时抛错（调用方负责降级成「无贴图」）。
 *
 * `expected` 是纹理声明里的宽高（调用方一定知道）。头里的宽高是从 wasm 堆里读的，
 * 坏数据 + 堆残留会让它「看起来合理」，所以**优先用它做精确校验**；
 * 不给 expected 时只做一条很松的兜底（见下），不拿压缩率当判据——
 * CRN 实测能压到 0.1 字节/像素（78434 字节 / 792×860），紧的界会误杀合法数据。
 */
export async function transcodeCRN(
  src: Uint8Array,
  expected?: { width: number; height: number }
): Promise<CRNResult> {
  const srcSize = src.byteLength;
  if (!srcSize) throw new Error('[s3m] CRN 数据为空');
  // 先验魔数：压缩方式标成 CRN 但数据其实不是（见过 DXT 被误标）时，
  // crunch 会拿垃圾头解出一个尺寸「看着合理」的块，越早拦越好；也省掉一次 wasm 加载
  if (!hasMagic(src)) throw new Error('[s3m] 数据没有 CRN 头（Hx），不是 crunch 负载');
  // 魔数只是头两个字节。crunch 读尺寸/格式时还会往后读几十字节的容器头，
  // 缓冲区短于这个长度时读到的是**上一次分配遗留的堆内容** —— 结果取决于
  // 之前解过什么（同一个坏输入，冷启动时被拒、热身后却「解」出一个合理尺寸）。
  // 这里用容器头的最小长度兜死，保证判定与堆状态无关。
  const CRN_MIN_HEADER = 32;
  if (srcSize < CRN_MIN_HEADER) {
    throw new Error(`[s3m] CRN 数据过短（${srcSize} 字节），不是完整的 crunch 容器`);
  }

  const crunch = await getCrunch();

  const srcPtr = crunch._malloc(srcSize);
  if (!srcPtr) throw new Error('[s3m] crunch 分配源数据失败');
  try {
    // 注意：malloc 可能触发堆扩容，HEAPU8 会换成新视图，所以每次都重新取
    crunch.HEAPU8.set(src, srcPtr);

    const fmt = crunch._crn_get_dxt_format(srcPtr, srcSize);
    const dxtFormat = fmt === 0 ? 1 : fmt === 1 ? 3 : fmt === 2 ? 5 : 0;
    if (!dxtFormat) throw new Error(`[s3m] 不是可识别的 CRN 数据（dxtFormat=${fmt}）`);

    const width = crunch._crn_get_width(srcPtr, srcSize);
    const height = crunch._crn_get_height(srcPtr, srcSize);
    const levels = crunch._crn_get_levels(srcPtr, srcSize);
    if (!(width > 0) || !(height > 0)) {
      throw new Error(`[s3m] CRN 尺寸异常：${width}×${height}`);
    }
    // 头里的宽高同样要过 sane 检查：`_crn_get_width` 读的是数据里的字段，
    // 错位时能读出 4e9，`dstSize` 跟着变成几十 GB —— `_malloc` 失败还算幸运，
    // 但更常见的是直接把这个数字交给下游 `new Uint8Array(w*h*4)`。
    if (!isSaneImageSize(width, height)) {
      throw new Error(`[s3m] CRN 尺寸超出上限：${describeImageSize(width, height)}`);
    }
    if (expected && (width !== expected.width || height !== expected.height)) {
      throw new Error(
        `[s3m] CRN 尺寸与声明不符：头 ${width}×${height} / 声明 ${expected.width}×${expected.height}`
      );
    }
    // 没有声明尺寸时只挡「一眼假」的：CRN 实测约 0.1 字节/像素，留到 1/256 字节/像素
    // 仍然宽松，但足以把 64 字节的垃圾头（会读出几百×几百）挡掉。
    if (!expected && srcSize * 256 < width * height) {
      throw new Error(`[s3m] CRN 头与数据长度不匹配：${width}×${height} / ${srcSize} 字节`);
    }

    // 只解第 0 层：DXT1 每 4×4 块 8 字节，DXT3/5 是 16 字节
    const blockSize = dxtFormat === 1 ? 8 : 16;
    // 块数要**向上取整**：DXT 的最后一列/行块会被补齐到 4×4，宽高不是 4 的倍数时
    // `width >> 2` 会少算一块 —— 输出缓冲比 crunch 实际写入的少，堆越界。
    const dstSize = Math.max(1, (width + 3) >> 2) * Math.max(1, (height + 3) >> 2) * blockSize;
    const dstPtr = crunch._malloc(dstSize);
    if (!dstPtr) throw new Error('[s3m] crunch 分配输出缓冲失败');
    try {
      crunch._crn_decompress(srcPtr, srcSize, dstPtr, dstSize, 0, 1);
      const data = new Uint8Array(crunch.HEAPU8.subarray(dstPtr, dstPtr + dstSize));
      return { width, height, levels, dxtFormat: dxtFormat as 1 | 3 | 5, data };
    } finally {
      crunch._free(dstPtr);
    }
  } finally {
    crunch._free(srcPtr);
  }
}
