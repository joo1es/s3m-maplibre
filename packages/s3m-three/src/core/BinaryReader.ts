/**
 * S3M 二进制读取器
 *
 * 约定全部来自 SuperMap/s3m-spec 的 S3ModelParser.js（Apache-2.0）：
 *   - 小端字节序
 *   - String = uint32 字节长度 + UTF-8 字节（无结尾 0）
 *   - 多处需要按 4 字节对齐，且对齐基准点不同（绝对偏移 / 流起点）
 */
import type { AttrDType, BoundingBox, Vec3, VertexAttribute, VertexPackage } from './types.js';

export class BinaryReader {
  readonly buffer: ArrayBuffer;
  readonly base: number;
  readonly view: DataView;
  offset: number;

  private readonly _decoder = new TextDecoder('utf-8');

  constructor(buffer: ArrayBuffer, byteOffset = 0, byteLength?: number) {
    this.buffer = buffer;
    this.base = byteOffset;
    this.view = new DataView(
      buffer,
      byteOffset,
      byteLength === undefined ? buffer.byteLength - byteOffset : byteLength
    );
    this.offset = 0;
  }

  get remaining(): number {
    return this.view.byteLength - this.offset;
  }

  u8(): number {
    const v = this.view.getUint8(this.offset);
    this.offset += 1;
    return v;
  }

  u16(): number {
    const v = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return v;
  }

  u32(): number {
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }

  i32(): number {
    const v = this.view.getInt32(this.offset, true);
    this.offset += 4;
    return v;
  }

  f32(): number {
    const v = this.view.getFloat32(this.offset, true);
    this.offset += 4;
    return v;
  }

  f64(): number {
    const v = this.view.getFloat64(this.offset, true);
    this.offset += 8;
    return v;
  }

  /**
   * 越界检查的统一点。
   *
   * 之前这些方法都按 `this.buffer.byteLength` 切片，而 `view` 可能只是 buffer 的一段
   * （`subReader` 切出来的段）。畸形长度字段一旦越过段尾，就会**静默**读进相邻段的
   * 字节 —— 解析不报错、结果全错。这里统一按 `view.byteLength` 判，越界当场抛。
   */
  private _need(n: number): void {
    if (!Number.isInteger(n) || n < 0) {
      throw new RangeError(`[s3m] BinaryReader: 非法读取长度 ${n}`);
    }
    if (this.offset + n > this.view.byteLength) {
      throw new RangeError(
        `[s3m] BinaryReader: 越过段尾（需要 ${n} 字节，剩余 ${this.view.byteLength - this.offset}）`
      );
    }
  }

  /** 返回原始字节视图（不拷贝，生命周期绑定底层 buffer） */
  bytes(n: number): Uint8Array {
    this._need(n);
    const a = new Uint8Array(this.buffer, this.view.byteOffset + this.offset, n);
    this.offset += n;
    return a;
  }

  /** 返回拷贝，用于纹理等需要脱离源 buffer 的数据 */
  bytesCopy(n: number): Uint8Array {
    this._need(n);
    const a = new Uint8Array(this.buffer, this.view.byteOffset + this.offset, n);
    this.offset += n;
    return a.slice();
  }

  string(): string {
    const len = this.u32();
    this._need(len);
    const a = new Uint8Array(this.buffer, this.view.byteOffset + this.offset, len);
    this.offset += len;
    return this._decoder.decode(a);
  }

  skip(n: number): void {
    this._need(n);
    this.offset += n;
  }

  /**
   * 4 字节对齐。rel 是对齐基准在流中的偏移，默认 0（即整个流起点）。
   * 纹理流用的是「纹理流起点」而不是文件起点，所以要显式传。
   *
   * 对齐量夹在段尾：流末尾本来就可能不满 4 字节，补齐越界不是错误。
   */
  align4(rel = 0): void {
    const m = (((this.offset - rel) % 4) + 4) % 4;
    if (m !== 0) this.offset = Math.min(this.view.byteLength, this.offset + (4 - m));
  }

  vec3f64(): Vec3 {
    return { x: this.f64(), y: this.f64(), z: this.f64() };
  }

  strings(count: number): string[] {
    const out: string[] = [];
    for (let i = 0; i < count; i++) out.push(this.string());
    return out;
  }

  /** 切出长度 `size` 的子视图并将当前偏移向前推进 `size` 字节 */
  subReader(size: number): BinaryReader {
    this._need(size);
    const r = new BinaryReader(this.buffer, this.view.byteOffset + this.offset, size);
    this.offset += size;
    return r;
  }

  boundingBox(): BoundingBox {
    return {
      center: this.vec3f64(),
      xExtent: this.vec3f64(),
      yExtent: this.vec3f64(),
      zExtent: this.vec3f64(),
    };
  }
}

/* ---------------------------------------------------------- 解析器共享工具（叶子模块，避免循环依赖） */

/** 默认 zlib 解压（文件头 78 9C / 78 DA）；浏览器与 Node 18+ 均可用 */
export async function defaultInflate(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('[s3m] 当前环境无 DecompressionStream，请通过 options.inflate 注入解压实现');
  }
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** 单个元素占几字节（f64 只在解析期存在，上传前统一降成 f32） */
function elementBytes(dtype: AttrDType): number {
  return dtype === 'u8' ? 1 : dtype === 'u16' ? 2 : dtype === 'f64' ? 8 : 4;
}

export function pushVertexAttr(
  vp: VertexPackage,
  semantic: string,
  data: Uint8Array,
  components: number,
  stride: number,
  offset = 0,
  divisor?: number,
  dtype: AttrDType = 'f32',
  locationKey: string = semantic
): VertexAttribute {
  const attr: VertexAttribute = {
    semantic,
    data,
    components,
    // 步长缺省必须按**元素宽度**算：`components * 4` 对 u16 / f64 都会让解交错
    // 一进循环就越界（RangeError）或读串位。
    stride: stride || components * elementBytes(dtype),
    offsetInBytes: offset,
    divisor,
    dtype,
  };
  vp.attrLocation[locationKey] = vp.vertexAttributes.length;
  vp.vertexAttributes.push(attr);
  return attr;
}

/** 列主序 mat4 是否为单位阵（空值视为单位阵） */
export function isIdentity4(m: number[] | null | undefined): boolean {
  if (!m) return true;
  return (
    m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 0 &&
    m[4] === 0 && m[5] === 1 && m[6] === 0 && m[7] === 0 &&
    m[8] === 0 && m[9] === 0 && m[10] === 1 && m[11] === 0 &&
    m[12] === 0 && m[13] === 0 && m[14] === 0 && m[15] === 1
  );
}

const XML_NS = '(?:[\\w.-]+:)?';

/**
 * 去掉 XML 注释：正则匹配 `<Tag>…</Tag>` 时，注释里的 `</Tag>` 会被当成真闭合，
 * 把后面的兄弟节点一起吞掉（`.water` 配置里就有这种注释）。
 */
function stripXmlComments(s: string): string {
  return s.replace(/<!--[\s\S]*?-->/g, '');
}

/**
 * 把 `<Tag .../>` 展开成 `<Tag ...></Tag>`：否则块体正则会从自闭合标签
 * 一路吞到下一个同名 `</Tag>`，把中间所有兄弟节点都算进去。
 */
function normalizeSelfClosed(s: string, name: string): string {
  const re = new RegExp(`<(${XML_NS}${name})\b([^>]*)\/>`, 'g');
  return s.replace(re, '<$1$2></$1>');
}

/** 抓第一个 `<Tag>text</Tag>` 叶子文本（支持命名空间前缀） */
export function xmlTag(scope: string, name: string): string | null {
  const scopeClean = stripXmlComments(scope);
  // 只看第一个出现：它是自闭合 `<Tag/>` 时才没有文本；不能因为后面别处有个
  // 自闭合标签就把前面正常标签的文本整个丢掉
  const first = new RegExp(`<${XML_NS}${name}\\b[^>]*>`, 'i').exec(scopeClean);
  if (!first) return null;
  if (first[0].endsWith('/>')) return '';
  const m = new RegExp(`<${XML_NS}${name}\\b[^>]*>([^<]*)<\\/${XML_NS}${name}\\s*>`, 'i')
    .exec(scopeClean);
  return m ? m[1]!.trim() : null;
}

export function xmlAllTags(scope: string, name: string): string[] {
  const re = new RegExp(`<${XML_NS}${name}\\b[^>]*>([^<]*)<\\/${XML_NS}${name}\\s*>`, 'gi');
  return [...stripXmlComments(scope).matchAll(re)].map((m) => m[1]!.trim());
}

/** 抓第一个 `<Tag>...</Tag>` 块体（可含子标签） */
export function xmlBlock(scope: string, name: string): string | null {
  const m = new RegExp(`<${XML_NS}${name}\\b[^>]*>([\\s\\S]*?)<\\/${XML_NS}${name}\\s*>`, 'i')
    .exec(stripXmlComments(scope));
  return m ? m[1]! : null;
}

export function xmlBlocks(scope: string, name: string): string[] {
  const re = new RegExp(`<${XML_NS}${name}\\b[^>]*>([\\s\\S]*?)<\\/${XML_NS}${name}\\s*>`, 'gi');
  return [...stripXmlComments(scope).matchAll(re)].map((m) => m[1]!);
}
