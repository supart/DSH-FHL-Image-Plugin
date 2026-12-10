import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { alphaIsReal, describeAlphaFailure, readPngAlphaInfo } from '../src/codex/alpha.ts'

/** CRC-32 as PNG chunks require; Node's zlib only grew one recently. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Uint8Array): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

type Pixel = readonly [number, number, number, number]

/**
 * Encode a tiny PNG by hand so the fixtures are exactly the color types the
 * alpha reader must distinguish, and no binary asset needs committing.
 */
function png(width: number, height: number, withAlpha: boolean, pixels: readonly Pixel[]): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const channels = withAlpha ? 4 : 3
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = withAlpha ? 6 : 2 // color type: RGBA or RGB
  header[10] = 0
  header[11] = 0
  header[12] = 0
  const raw = Buffer.alloc(height * (1 + width * channels))
  let cursor = 0
  for (let y = 0; y < height; y += 1) {
    raw[cursor] = 0 // filter: none
    cursor += 1
    for (let x = 0; x < width; x += 1) {
      const pixel = pixels[y * width + x] ?? [0, 0, 0, 255]
      raw[cursor] = pixel[0]
      raw[cursor + 1] = pixel[1]
      raw[cursor + 2] = pixel[2]
      if (withAlpha) raw[cursor + 3] = pixel[3]
      cursor += channels
    }
  }
  return Buffer.concat([
    signature,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', new Uint8Array()),
  ])
}

const OPAQUE: Pixel = [10, 20, 30, 255]
const CLEAR: Pixel = [0, 0, 0, 0]

describe('PNG alpha inspection', () => {
  it('accepts an RGBA image with both transparent and visible pixels', () => {
    const data = png(2, 1, true, [OPAQUE, CLEAR])
    const info = readPngAlphaInfo(data)
    expect(info.validPng).toBe(true)
    expect(info.hasAlphaChannel).toBe(true)
    expect(info.transparentPixels).toBe(1)
    expect(info.visiblePixels).toBe(1)
    expect(info.opaquePixels).toBe(1)
    expect(alphaIsReal(info)).toBe(true)
  })

  it('rejects an RGBA image that is fully opaque', () => {
    const info = readPngAlphaInfo(png(2, 2, true, [OPAQUE, OPAQUE, OPAQUE, OPAQUE]))
    expect(info.hasAlphaChannel).toBe(true)
    expect(info.transparentPixels).toBe(0)
    expect(alphaIsReal(info)).toBe(false)
    expect(describeAlphaFailure(info)).toContain('没有任何透明像素')
  })

  it('rejects a fully transparent image with no visible pixel', () => {
    const info = readPngAlphaInfo(png(1, 1, true, [CLEAR]))
    expect(info.transparentPixels).toBe(1)
    expect(info.visiblePixels).toBe(0)
    expect(alphaIsReal(info)).toBe(false)
    expect(describeAlphaFailure(info)).toContain('没有任何可见像素')
  })

  it('rejects an RGB image, which carries no alpha channel at all', () => {
    const info = readPngAlphaInfo(png(1, 1, false, [OPAQUE]))
    expect(info.validPng).toBe(true)
    expect(info.hasAlphaChannel).toBe(false)
    expect(alphaIsReal(info)).toBe(false)
    expect(describeAlphaFailure(info)).toContain('没有 Alpha 通道')
  })

  it('reports bytes that are not a PNG instead of throwing', () => {
    const info = readPngAlphaInfo(new Uint8Array(Buffer.from('not a png at all, just some bytes')))
    expect(info.validPng).toBe(false)
    expect(info.error).not.toBeNull()
    expect(alphaIsReal(info)).toBe(false)
  })

  it('reports a truncated PNG', () => {
    // Cutting mid-file never yields a usable alpha decision: whichever chunk
    // check or inflate step notices, the result must carry an error and must not
    // be accepted as real transparency.
    const info = readPngAlphaInfo(png(2, 2, true, [OPAQUE, CLEAR, OPAQUE, CLEAR]).subarray(0, 40))
    expect(info.error).not.toBeNull()
    expect(alphaIsReal(info)).toBe(false)
  })
})
