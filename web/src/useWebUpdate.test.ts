import { expect, test } from 'vitest'
import { entry } from './useWebUpdate'

test('only hashed application bundles trigger refresh', () => {
  expect(entry('<script type="module" crossorigin src="/assets/index-DSZI6kL0.js"></script>')).toBe('/assets/index-DSZI6kL0.js')
  expect(entry('<script src="https://other.test/assets/index-x.js">')).toBeUndefined()
  expect(entry('<html>offline</html>')).toBeUndefined()
})
