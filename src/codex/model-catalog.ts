/**
 * The provider's image-model catalog and the curated descriptions that ride on
 * top of it.
 *
 * Ported from the Codex plugin's `generate.mjs` (FHL-Codex-Plugins 0.3.2)
 * functions `IMAGE_MODEL_DESCRIPTIONS`, `normalizeImageModel`,
 * `imageModelDescription`, `isNativeTransparentModel`,
 * `isLegacyGreenScreenModel`, `isImageModelName`, `extractModelIds` and
 * `formatImageModelCatalogChinese`. The table is the authority on which models
 * may use native transparent PNG; everything else in the catalog is selectable
 * but is reported as unverified.
 */
import { DEFAULT_IMAGE_MODEL } from '../types.js'

export interface ImageModelDescription {
  readonly model: string
  readonly label: string
  readonly positioning: string
  readonly transparent: boolean
}

/** One worker's answer for `GET /v1/models`, kept for diagnostics. */
export interface ModelCatalogProbe {
  readonly worker: string
  readonly ok: boolean
  readonly status?: number
  readonly totalModels?: number
  readonly imageModels: readonly string[]
  readonly error?: string
}

export interface ImageModelCatalog {
  readonly endpoint: string
  readonly imageModels: readonly string[]
  readonly modelDetails: readonly ImageModelDescription[]
  readonly fetchedAt: string
  readonly successfulWorkers: number
  readonly workers: readonly ModelCatalogProbe[]
}

/**
 * Curated positioning per model, copied from the Codex plugin. `transparent`
 * records whether the model was verified to return a real alpha channel; it is
 * a claim about observed behaviour, not a capability inferred from a name.
 */
const IMAGE_MODEL_DESCRIPTIONS: Readonly<Record<string, Omit<ImageModelDescription, 'model'>>> = {
  'gpt-image-2.5-flare': {
    label: 'Flare',
    positioning: '速度优先、适合批量生成和高吞吐任务',
    transparent: true,
  },
  'gpt-image-2.5-sunburst': {
    label: 'Sunburst',
    positioning: '高精度、适合精细编辑和复杂细节，支持原生透明 PNG',
    transparent: true,
  },
  'gpt-image-2.6-flare': {
    label: 'Flare 2.6',
    positioning: '服务商返回的 GPT Image 2.6 Flare，偏向快速迭代；能力以当前账户实测为准',
    transparent: false,
  },
  'gpt-image-2.6-sunburst': {
    label: 'Sunburst 2.6',
    positioning: '高精度、适合精细编辑和复杂细节；当前 FHL 账户已实测支持原生透明 PNG',
    transparent: true,
  },
  'gpt-image-2': {
    label: 'GPT Image 2.0',
    positioning: '延续 v2.0 使用方式，兼容插件内置绿幕抠图流程',
    transparent: false,
  },
}

/** Models the Codex plugin verified to return a real alpha channel. */
const NATIVE_TRANSPARENT_MODELS: readonly string[] = [
  'gpt-image-2.5-flare',
  'gpt-image-2.5-sunburst',
  'gpt-image-2.6-sunburst',
]

/** Reject a model id that could not survive a JSON request or a log line. */
export function normalizeImageModel(model: string | undefined): string | null {
  const normalized = String(model ?? '').trim()
  if (!normalized || normalized.length > 200 || /[\u0000-\u001f\u007f\s/\\]/.test(normalized)) return null
  return normalized
}

/** Curated description, with the upstream's family fallbacks for unknown ids. */
export function imageModelDescription(model: string | undefined): ImageModelDescription | null {
  const normalized = normalizeImageModel(model)
  if (normalized === null) return null
  const exact = IMAGE_MODEL_DESCRIPTIONS[normalized]
  if (exact !== undefined) return { model: normalized, ...exact }
  if (/flare/i.test(normalized)) {
    return {
      model: normalized,
      label: 'Flare',
      positioning: '服务商 Flare 系列，偏向速度和批量生成；能力以实际请求结果为准',
      transparent: false,
    }
  }
  if (/sunburst/i.test(normalized)) {
    return {
      model: normalized,
      label: 'Sunburst',
      positioning: '服务商 Sunburst 系列，偏向高精度和精细编辑；能力以实际请求结果为准',
      transparent: false,
    }
  }
  return {
    model: normalized,
    label: normalized,
    positioning: '服务商返回的图像模型，具体能力以实际请求结果为准',
    transparent: false,
  }
}

/** Whether this exact model was verified to return native transparent PNG. */
export function isNativeTransparentModel(model: string): boolean {
  return NATIVE_TRANSPARENT_MODELS.includes(model)
}

/** Whether this exact model keeps the v2.0 green-screen transparency workflow. */
export function isLegacyGreenScreenModel(model: string): boolean {
  return model === DEFAULT_IMAGE_MODEL
}

/** The provider's catalog only lists image models by name; keep that filter. */
export function isImageModelName(model: string | undefined): boolean {
  return /image|dall(?:-?e)?|imagen/i.test(String(model ?? ''))
}

/**
 * Read model ids out of a `/v1/models` body. The three accepted shapes are the
 * ones the Codex plugin accepts; anything else yields no ids rather than a throw.
 */
export function extractModelIds(payload: unknown): string[] {
  const body = payload as { data?: unknown; models?: unknown } | null
  const items: unknown[] = Array.isArray(body?.data)
    ? body.data
    : Array.isArray(body?.models)
      ? body.models
      : Array.isArray(payload)
        ? payload
        : []
  const ids = items.map((item) => {
    if (typeof item === 'string') return item.trim()
    const record = item as { id?: unknown; name?: unknown; model?: unknown } | null
    return String(record?.id ?? record?.name ?? record?.model ?? '').trim()
  })
  return [...new Set(ids.filter(Boolean))].sort((left, right) => left.localeCompare(right))
}

export interface FormatCatalogOptions {
  readonly apiConfigured?: boolean
  readonly requireSelection?: boolean
}

/**
 * The Chinese catalog report the model tool returns. Mirrors the upstream
 * wording so a user switching from the Codex plugin reads the same labels.
 */
export function formatImageModelCatalog(catalog: ImageModelCatalog, options: FormatCatalogOptions = {}): string {
  const lines: string[] = []
  if (options.apiConfigured === true) lines.push('API 已配置成功。', '')
  lines.push('已自动检索到以下可用图像模型：')
  if (catalog.imageModels.length === 0) {
    lines.push('（当前没有检索到可用的图像模型，请检查 API 权限或稍后重试。）')
  } else {
    catalog.imageModels.forEach((model, index) => {
      const description = imageModelDescription(model)
      const transparent = description?.transparent === true
        ? '支持原生透明 PNG'
        : model === DEFAULT_IMAGE_MODEL
          ? '透明图层使用插件内置绿幕抠图规则'
          : '透明能力以实际请求结果为准'
      lines.push(`${String(index + 1)}. ${model}（${description?.label ?? model}）`)
      lines.push(`   定位：${description?.positioning ?? '服务商图像模型'}`)
      lines.push(`   透明图层：${transparent}`)
    })
  }
  if (options.requireSelection === true) {
    lines.push('', '请选择一个模型固定到插件全局设置，例如：切换到 gpt-image-2.5-flare。', '在完成选择前，插件不会执行普通生图请求。')
  }
  return lines.join('\n')
}
