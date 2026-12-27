/**
 * The pixels of a PNG, with nothing but node. The kit has no dependencies, and a simulator's
 * screenshot is the one image it needs to look inside.
 *
 * Reads what `simctl io screenshot` writes: truecolour, with or without alpha, 8 or 16 bits a
 * channel (the high byte is kept), not interlaced. Anything else throws, so a format nobody has
 * tried is never read as an empty screen.
 */
import { inflateSync } from 'node:zlib'

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export function pngPixels(file) {
  if (!file.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG')
  let header = null
  const parts = []
  for (let at = 8; at + 8 <= file.length;) {
    const length = file.readUInt32BE(at)
    const type = file.toString('latin1', at + 4, at + 8)
    const body = file.subarray(at + 8, at + 8 + length)
    if (type === 'IHDR') header = body
    else if (type === 'IDAT') parts.push(body)
    else if (type === 'IEND') break
    at += 12 + length
  }
  if (!header || !parts.length) throw new Error('a PNG with no picture in it')
  const [width, height] = [header.readUInt32BE(0), header.readUInt32BE(4)]
  const [depth, colour, , , interlace] = header.subarray(8)
  const channels = { 2: 3, 6: 4 }[colour]
  if (!channels || (depth !== 8 && depth !== 16) || interlace) throw new Error(`a PNG this can't read (colour ${colour}, ${depth} bits, interlace ${interlace})`)

  const step = depth / 8
  const bpp = channels * step
  const stride = width * bpp
  const raw = inflateSync(Buffer.concat(parts))
  if (raw.length !== height * (stride + 1)) throw new Error('a PNG cut short')
  const data = new Uint8Array(width * height * channels)
  let above = new Uint8Array(stride)
  for (let y = 0; y < height; y++) {
    const from = y * (stride + 1)
    const filter = raw[from]
    const row = raw.subarray(from + 1, from + 1 + stride)
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? row[i - bpp] : 0
      const up = above[i]
      if (filter === 1) row[i] += left
      else if (filter === 2) row[i] += up
      else if (filter === 3) row[i] += (left + up) >> 1
      else if (filter === 4) {
        const corner = i >= bpp ? above[i - bpp] : 0
        const guess = left + up - corner
        const [a, b, c] = [Math.abs(guess - left), Math.abs(guess - up), Math.abs(guess - corner)]
        row[i] += a <= b && a <= c ? left : b <= c ? up : corner
      } else if (filter) throw new Error(`a PNG with an unknown filter ${filter}`)
    }
    for (let i = 0, to = y * width * channels; i < stride; i += step) data[to++] = row[i]
    above = row
  }
  return { data, width, height, channels }
}
