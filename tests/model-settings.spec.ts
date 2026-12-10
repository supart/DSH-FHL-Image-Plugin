import { describe, expect, it } from 'vitest'
import { readModelSelection } from '../src/model-settings.ts'

describe('fixed model selection state', () => {
  it('requires a selection when the configuration has no model', () => {
    expect(readModelSelection({})).toEqual({ model: null, selectionRequired: true })
    expect(readModelSelection({ imageModel: '' })).toEqual({ model: null, selectionRequired: true })
    expect(readModelSelection({ imageModel: '   ' })).toEqual({ model: null, selectionRequired: true })
  })

  it('reports a configured model as settled', () => {
    expect(readModelSelection({ imageModel: 'gpt-image-2' })).toEqual({ model: 'gpt-image-2', selectionRequired: false })
    expect(readModelSelection({ imageModel: ' gpt-image-2.5-flare ' })).toEqual({ model: 'gpt-image-2.5-flare', selectionRequired: false })
  })

  it('ignores a non-string value rather than trusting it', () => {
    expect(readModelSelection({ imageModel: 42 as unknown as string }).selectionRequired).toBe(true)
  })
})
