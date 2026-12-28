const side = 48
const positions = new Map<string, number | null>()

// Fraction of the overflow to trim from the start. Null means fit the whole image.
// Keep in sync with Android PreviewPosition.kt.
export function previewPosition(pixels: Uint8ClampedArray, vertical: boolean, visible: number): number | null {
  const center = (side * side / 2 + side / 2) * 4
  const window = side * visible
  const density = new Uint16Array(side)
  let first = side, last = -1
  for (let i = 0; i < pixels.length; i += 4) {
    // Ignore slight JPEG variations on a flat background.
    if (Math.abs(pixels[i] - pixels[center]) < 24 &&
        Math.abs(pixels[i + 1] - pixels[center + 1]) < 24 &&
        Math.abs(pixels[i + 2] - pixels[center + 2]) < 24) continue
    const axis = vertical ? Math.floor(i / 4 / side) : (i / 4) % side
    if (Math.abs(axis + .5 - side / 2) < window * .45) return .5
    density[axis]++
    first = Math.min(first, axis)
    last = Math.max(last, axis)
  }
  if (last < first) return null
  if (last - first + 1 > window * 1.25) {
    // Separated ends need the full frame. For a long one-sided document
    // keep its densest readable strip instead of shrinking it to a hairline.
    if (first < side / 2 && last >= side / 2) return null
    const span = Math.max(1, Math.round(window))
    let total = 0, best = 0, start = 0
    for (let i = 0; i < side; i++) {
      total += density[i]
      if (i >= span) total -= density[i - span]
      if (total > best) {
        best = total
        start = Math.max(0, i + 1 - span)
      }
    }
    return start / (side - span)
  }
  return Math.max(0, Math.min(1, (first + last + 1 - window) / (2 * (side - window))))
}

function measure(img: HTMLImageElement, vertical: boolean, visible: number) {
  const key = img.currentSrc + ':' + img.width + ':' + img.height
  const cached = positions.get(key)
  if (cached !== undefined) return cached
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = side
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  ctx.drawImage(img, 0, 0, side, side)
  const position = previewPosition(ctx.getImageData(0, 0, side, side).data, vertical, visible)
  if (positions.size >= 256) positions.delete(positions.keys().next().value!)
  positions.set(key, position)
  return position
}

function update(img: HTMLImageElement) {
  if (!img.naturalWidth || !img.width || !img.height) return
  const ratio = img.naturalWidth * img.height / (img.naturalHeight * img.width)
  const visible = Math.min(ratio, 1 / ratio)
  let position = null
  if (visible < .99) {
    try {
      position = measure(img, ratio < 1, visible)
    } catch {
      // A cross-origin image can be displayed even when canvas readback is blocked.
    }
  }
  img.style.objectFit = position === null ? 'contain' : 'cover'
  img.style.objectPosition = ((position ?? .5) * 100) + '% ' + ((position ?? .5) * 100) + '%'
}

// React 19 ref cleanup also detaches observers when scrolling recycles a row.
export function observePreview(img: HTMLImageElement | null) {
  if (!img) return
  const loaded = () => update(img)
  const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(loaded)
  img.addEventListener('load', loaded)
  observer?.observe(img)
  if (img.complete) loaded()
  return () => {
    img.removeEventListener('load', loaded)
    observer?.disconnect()
  }
}
