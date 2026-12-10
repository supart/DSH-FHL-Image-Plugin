import { describe, expect, it } from 'vitest'
import {
  extractModelIds,
  formatImageModelCatalog,
  imageModelDescription,
  isImageModelName,
  isLegacyGreenScreenModel,
  isNativeTransparentModel,
} from '../src/codex/model-catalog.ts'
import type { ImageModelCatalog } from '../src/codex/model-catalog.ts'

function catalog(imageModels: readonly string[]): ImageModelCatalog {
  return {
    endpoint: 'https://www.007.team/v1/models',
    imageModels,
    modelDetails: imageModels
      .map(model => imageModelDescription(model))
      .filter((detail): detail is NonNullable<typeof detail> => detail !== null),
    fetchedAt: '2026-12-10T00:00:00.000Z',
    successfulWorkers: 1,
    workers: [],
  }
}

describe('model id extraction', () => {
  it('reads the OpenAI data shape', () => {
    expect(extractModelIds({ data: [{ id: 'gpt-image-2' }, { id: 'gpt-4o' }] })).toEqual(['gpt-4o', 'gpt-image-2'])
  })

  it('reads the models shape', () => {
    expect(extractModelIds({ models: [{ name: 'gpt-image-2.5-flare' }] })).toEqual(['gpt-image-2.5-flare'])
  })

  it('reads a bare array of strings and objects', () => {
    expect(extractModelIds(['b', { model: 'a' }, 'b'])).toEqual(['a', 'b'])
  })

  it('returns nothing for an unrecognised body instead of throwing', () => {
    expect(extractModelIds({ object: 'list' })).toEqual([])
    expect(extractModelIds(null)).toEqual([])
  })
})

describe('image model filter', () => {
  it('keeps image names and drops the rest', () => {
    const ids = ['gpt-image-2', 'gpt-image-2.5-flare', 'gpt-4o', 'dall-e-3', 'imagen-3', 'text-embedding-3']
    expect(ids.filter(isImageModelName)).toEqual(['gpt-image-2', 'gpt-image-2.5-flare', 'dall-e-3', 'imagen-3'])
  })
})

describe('curated model descriptions', () => {
  it('describes the verified transparent models', () => {
    for (const model of ['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst', 'gpt-image-2.6-sunburst']) {
      expect(imageModelDescription(model)?.transparent).toBe(true)
      expect(isNativeTransparentModel(model)).toBe(true)
    }
  })

  it('keeps gpt-image-2 on the green-screen path', () => {
    expect(imageModelDescription('gpt-image-2')?.label).toBe('GPT Image 2.0')
    expect(isNativeTransparentModel('gpt-image-2')).toBe(false)
    expect(isLegacyGreenScreenModel('gpt-image-2')).toBe(true)
  })

  it('does not claim transparency for 2.6 flare', () => {
    expect(imageModelDescription('gpt-image-2.6-flare')?.transparent).toBe(false)
    expect(isNativeTransparentModel('gpt-image-2.6-flare')).toBe(false)
  })

  it('falls back by family for unknown ids', () => {
    expect(imageModelDescription('gpt-image-9-flare')?.label).toBe('Flare')
    expect(imageModelDescription('gpt-image-9-sunburst')?.label).toBe('Sunburst')
    expect(imageModelDescription('some-new-model')?.label).toBe('some-new-model')
    expect(imageModelDescription('some-new-model')?.transparent).toBe(false)
  })

  it('rejects unusable ids', () => {
    expect(imageModelDescription('')).toBeNull()
    expect(imageModelDescription('has space')).toBeNull()
    expect(imageModelDescription('path/like')).toBeNull()
  })
})

describe('catalog report', () => {
  it('lists models with positioning and transparency notes', () => {
    const report = formatImageModelCatalog(catalog(['gpt-image-2', 'gpt-image-2.5-flare']))
    expect(report).toContain('已自动检索到以下可用图像模型')
    expect(report).toContain('gpt-image-2（GPT Image 2.0）')
    expect(report).toContain('透明图层使用插件内置绿幕抠图规则')
    expect(report).toContain('gpt-image-2.5-flare（Flare）')
    expect(report).toContain('支持原生透明 PNG')
    expect(report).not.toContain('请选择一个模型固定到插件全局设置')
  })

  it('asks for a choice when a selection is still required', () => {
    const report = formatImageModelCatalog(catalog(['gpt-image-2.5-sunburst']), { requireSelection: true })
    expect(report).toContain('请选择一个模型固定到插件全局设置')
    expect(report).toContain('在完成选择前，插件不会执行普通生图请求')
  })

  it('says so when the catalog is empty', () => {
    const report = formatImageModelCatalog(catalog([]))
    expect(report).toContain('当前没有检索到可用的图像模型')
  })
})
