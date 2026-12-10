/**
 * PNG alpha inspection, with no image dependency.
 *
 * Ported from the Codex plugin's `generate.mjs` (FHL-Codex-Plugins 0.3.2)
 * functions `readPngDimensions`, `paethPredictor` and `readPngAlphaInfo`. A
 * transparent request is only accepted when the decoded image really carries
 * both transparent and visible pixels, so a model that silently ignores the
 * transparent background parameter cannot pass.
 */
import { inflateSync } from 'node:zlib'

export interface PngAlphaInfo {
  readonly validPng: boolean
  readonly width: number | null
  readonly height: number | null
  readonly bitDepth: number | null
  readonly colorType: number | null
  readonly hasAlphaChannel: boolean
  readonly transparentPixels: number | null
  readonly visiblePixels: number | null
  readonly opaquePixels: number | null
  readonly minAlpha: number | null
  readonly maxAlpha: number | null
  readonly error: string | null
}

const BASE: PngAlphaInfo = {
  validPng: false,
  width: null,
  height: null,
  bitDepth: null,
  colorType: null,
  hasAlphaChannel: false,
  transparentPixels: null,
  visiblePixels: null,
  opaquePixels: null,
  minAlpha: null,
  maxAlpha: null,
  error: null,
}

/** A zero-copy Buffer view so the PNG readers can use Buffer's big-endian reads. */
function asBuffer(data: Uint8Array): Buffer {
  return Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
}

function readPngDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24) return null
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  for (const [index, byte] of signature.entries()) {
    if (buffer[index] !== byte) return null
  }
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

function paethPredictor(left: number, above: number, upperLeft: number): number {
  const estimate = left + above - upperLeft
  const distanceLeft = Math.abs(estimate - left)
  const distanceAbove = Math.abs(estimate - above)
  const distanceUpperLeft = Math.abs(estimate - upperLeft)
  if (distanceLeft <= distanceAbove && distanceLeft <= distanceUpperLeft) return left
  if (distanceAbove <= distanceUpperLeft) return above
  return upperLeft
}

/** Decode the alpha channel of a PNG and count the pixels that carry it. */
export function readPngAlphaInfo(data: Uint8Array): PngAlphaInfo {
  const buffer = asBuffer(data)
  if (buffer.length < 33) return { ...BASE, error: 'PNG buffer is too short' }
  const dimensions = readPngDimensions(buffer)
  if (dimensions === null) return { ...BASE, error: 'Invalid PNG signature or IHDR' }

  let bitDepth: number | null = null
  let colorType: number | null = null
  let interlaceMethod: number | null = null
  const idat: Buffer[] = []
  let offset = 8
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > buffer.length) return { ...BASE, ...dimensions, error: 'Truncated PNG chunk' }
    if (type === 'IHDR' && length >= 13) {
      bitDepth = buffer[dataStart + 8] ?? null
      colorType = buffer[dataStart + 9] ?? null
      interlaceMethod = buffer[dataStart + 12] ?? null
    } else if (type === 'IDAT') {
      idat.push(buffer.subarray(dataStart, dataEnd))
    }
    offset = dataEnd + 4
    if (type === 'IEND') break
  }

  const hasAlphaChannel = colorType === 4 || colorType === 6
  const result: PngAlphaInfo = {
    ...BASE,
    validPng: true,
    ...dimensions,
    bitDepth,
    colorType,
    hasAlphaChannel,
  }
  if (!hasAlphaChannel) return result
  if (bitDepth !== 8) return { ...result, error: `Unsupported alpha bit depth: ${String(bitDepth)}` }
  if (interlaceMethod !== 0) return { ...result, error: `Unsupported interlace method: ${String(interlaceMethod)}` }
  const channels = colorType === 6 ? 4 : 2
  const rowBytes = dimensions.width * channels
  let raw: Buffer
  try {
    raw = inflateSync(Buffer.concat(idat))
  } catch (error) {
    return { ...result, error: `PNG IDAT inflate failed: ${error instanceof Error ? error.message : String(error)}` }
  }
  const expectedBytes = dimensions.height * (rowBytes + 1)
  if (raw.length < expectedBytes) return { ...result, error: 'PNG scanline data is truncated' }

  let previous = Buffer.alloc(rowBytes)
  let transparentPixels = 0
  let visiblePixels = 0
  let opaquePixels = 0
  let minAlpha = 255
  let maxAlpha = 0
  const alphaOffset = colorType === 6 ? 3 : 1
  for (let y = 0; y < dimensions.height; y += 1) {
    const filter = raw[y * (rowBytes + 1)] ?? 0
    const sourceStart = y * (rowBytes + 1) + 1
    const current = Buffer.alloc(rowBytes)
    for (let x = 0; x < rowBytes; x += 1) {
      const left = x >= channels ? (current[x - channels] ?? 0) : 0
      const above = previous[x] ?? 0
      const upperLeft = x >= channels ? (previous[x - channels] ?? 0) : 0
      const value = raw[sourceStart + x] ?? 0
      if (filter === 0) current[x] = value
      else if (filter === 1) current[x] = (value + left) & 0xff
      else if (filter === 2) current[x] = (value + above) & 0xff
      else if (filter === 3) current[x] = (value + Math.floor((left + above) / 2)) & 0xff
      else if (filter === 4) current[x] = (value + paethPredictor(left, above, upperLeft)) & 0xff
      else return { ...result, error: `Unsupported PNG filter: ${String(filter)}` }
    }
    for (let x = 0; x < dimensions.width; x += 1) {
      const alpha = current[x * channels + alphaOffset] ?? 0
      if (alpha < 255) transparentPixels += 1
      if (alpha > 0) visiblePixels += 1
      if (alpha === 255) opaquePixels += 1
      minAlpha = Math.min(minAlpha, alpha)
      maxAlpha = Math.max(maxAlpha, alpha)
    }
    previous = current
  }
  return { ...result, transparentPixels, visiblePixels, opaquePixels, minAlpha, maxAlpha }
}

/** The acceptance test a transparent request must pass. */
export function alphaIsReal(info: PngAlphaInfo): boolean {
  return info.validPng
    && info.hasAlphaChannel
    && (info.transparentPixels ?? 0) > 0
    && (info.visiblePixels ?? 0) > 0
}

/** One line that names exactly which check failed, for the tool error. */
export function describeAlphaFailure(info: PngAlphaInfo): string {
  if (info.error !== null) return `PNG 无法解析（${info.error}）`
  if (!info.validPng) return 'PNG 签名或 IHDR 无效'
  if (!info.hasAlphaChannel) return `图像没有 Alpha 通道（colorType=${String(info.colorType)}）`
  if ((info.transparentPixels ?? 0) <= 0) return '图像没有任何透明像素'
  if ((info.visiblePixels ?? 0) <= 0) return '图像没有任何可见像素'
  return 'Alpha 校验未通过'
}
