import { expect, it } from 'vitest'
import { previewPosition } from './preview'

it('protects edge content, preserves the center and fits separated regions', () => {
  function sample(...rows: number[]) {
    const pixels = new Uint8ClampedArray(48 * 48 * 4).fill(255)
    for (const y of rows) pixels.fill(0, y * 192, y * 192 + 100)
    return pixels
  }
  expect(previewPosition(sample(1, 3), true, .25)).toBe(0)
  expect(previewPosition(sample(45), true, .25)).toBe(1)
  expect(previewPosition(sample(1, 45), true, .25)).toBeNull()
  expect(previewPosition(sample(1, 22), true, .25)).toBe(.5)
  expect(previewPosition(sample(0, 1, 2, 3, 4, 5, 12, 13), true, .05)).toBe(0)
  expect(previewPosition(sample(), true, .25)).toBeNull()
  expect(previewPosition(sample(0), false, .25)).toBe(.5)
})
