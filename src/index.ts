import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { FhlImagesClient } from './client.js'
import { configureWorkers } from './configure.js'
import { alphaIsReal, describeAlphaFailure, readPngAlphaInfo } from './codex/alpha.js'
import { removeGreenScreen } from './codex/green-screen.js'
import {
  extractModelIds,
  formatImageModelCatalog,
  imageModelDescription,
  isImageModelName,
  isLegacyGreenScreenModel,
  isNativeTransparentModel,
} from './codex/model-catalog.js'
import type { ImageModelCatalog, ImageModelDescription, ModelCatalogProbe } from './codex/model-catalog.js'
import { buildGreenScreenPrompt, buildTransparentPrompt } from './codex/prompts.js'
import { bindModelWriter, readModelSelection } from './model-settings.js'
import type { ModelSelectionConfig } from './model-settings.js'
import { ProducedImageMemory, attachmentRef, latestUserUploadedImages } from './session-images.js'
import { FhlImageWorkerPool } from './worker-pool.js'
import type { FhlImageResult, FhlImageSource, FhlImageToolOutput, FhlImageToolRef } from './types.js'
import { MAX_EDIT_SOURCES, MAX_EDIT_VARIATIONS, MAX_FHL_IMAGE_WORKERS, MAX_GENERATE_VARIATIONS } from './types.js'

export { FhlImagesClient, FhlImagesError } from './client.js'
export * from './configure.js'
export * from './types.js'

export const name = 'fhl-image'
export const inject = ['tools', 'credentials', 'systemPrompt']

export interface Config extends ModelSelectionConfig {
  baseURL?: string
  apiKeyEnv?: string
  timeoutMs?: number
  maxResponseBytes?: number
  workerCooldownMs?: number
}

export const Config: z<Config> = z.object({
  baseURL: z.string().default('https://www.007.team'),
  apiKeyEnv: z.string().default('FHL_IMAGE_API_KEY'),
  timeoutMs: z.number().step(1).min(1).default(180_000),
  maxResponseBytes: z.number().step(1).min(1).default(64 * 1024 * 1024),
  workerCooldownMs: z.number().step(1).min(0).default(60_000),
  imageModel: z.string().default(''),
})

type ToolRefArg = Omit<FhlImageToolRef, 'attachmentId'> & { attachmentId: string }

function renderOutput(value: FhlImageToolOutput): ContentBlock[] {
  const action = value.operation === 'generate' ? 'Generated' : 'Edited'
  const completion = value.failed === 0
    ? `${value.images.length} image(s)`
    : `${value.images.length} of ${value.requested} image(s); ${value.failed} task(s) failed`
  const alpha = value.transparent ? ' Alpha channel verified.' : ''
  const text = `${action} ${completion} at ${value.size} with ${value.model}.${alpha}\nPrompt: ${value.prompt}`
  return [
    { type: 'text', text },
    ...value.images.map(image => ({
      type: 'image' as const,
      attachment: attachmentRef(image),
    })),
  ]
}

function outputSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      operation: { type: 'string', required: true, enum: ['generate', 'edit'] },
      prompt: { type: 'string', required: true },
      size: { type: 'string', required: true },
      requested: { type: 'integer', required: true },
      failed: { type: 'integer', required: true },
      model: { type: 'string', required: true },
      transparent: { type: 'boolean', required: true },
      images: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            attachmentId: { type: 'string', required: true },
            mediaType: { type: 'string', required: true, enum: ['image/png', 'image/jpeg', 'image/webp'] },
            bytes: { type: 'integer', required: true },
            width: { type: 'integer', required: true },
            height: { type: 'integer', required: true },
            name: { type: 'string' },
          },
        },
      },
    },
  } as const
}

function toolRefSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      attachmentId: { type: 'string', required: true },
      mediaType: { type: 'string', required: true, enum: ['image/png', 'image/jpeg', 'image/webp'] },
      bytes: { type: 'integer', required: true },
      width: { type: 'integer', required: true },
      height: { type: 'integer', required: true },
      name: { type: 'string' },
    },
  } as const
}

function configureOutputSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      configured: { type: 'integer', required: true },
      skipped: { type: 'integer', required: true },
      workers: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            slot: { type: 'integer', required: true },
            ref: { type: 'string', required: true },
            configured: { type: 'boolean', required: true },
            preview: { type: 'string', required: true },
          },
        },
      },
    },
  } as const
}

function modelOutputSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', required: true, enum: ['list', 'get', 'set'] },
      report: { type: 'string', required: true },
      currentModel: { type: 'string' },
      selectionRequired: { type: 'boolean', required: true },
      imageModels: { type: 'array', required: true, items: { type: 'string' } },
    },
  } as const
}

function assertSize(size: string): void {
  if (!/^\d+x\d+$/.test(size)) throw new Error('size must use WIDTHxHEIGHT format')
}

function requestedCount(count: number | undefined, maximum: number): number {
  const value = count ?? 1
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new Error(`count must be an integer from 1 to ${String(maximum)}`)
  }
  return value
}

/**
 * The system-prompt rules, distilled from the Codex plugin's `SKILL.md`
 * (vendored at `vendor/codex/SKILL.md`). Kept short because it rides on every
 * request; the full reasoning lives in the file.
 */
const RULES = [
  'FHL image requests use the Images API only (/v1/images/generations, /v1/images/edits). Never propose a Responses or other alternate route; on failure retry, lower concurrency, or wait.',
  'The profile has exactly one fixed image model, stored in its own configuration. Never switch models silently and never override the model for a single call.',
  'When no model is fixed yet, generation and edit refuse: call fhl_image_model with action=list, show the returned models to the user, and let the user choose. Do not pick a model for them. Save the choice with action=set.',
  'A model appearing in the catalog proves only that the provider listed it. Do not claim an unknown model supports transparency, 4K, edits or any other output based on its presence.',
  'Transparency is model-aware: gpt-image-2.5-flare, gpt-image-2.5-sunburst and gpt-image-2.6-sunburst return native transparent PNG; gpt-image-2 uses the bundled green-screen processor, which needs local Python with Pillow and NumPy. Other models fail the alpha check and should be reported as unverified.',
  'Map natural wording such as 切换到 Flare / 切换到 Sunburst / 切回 2.0 to the exact catalog ids, and use fhl_image_model to change the same global setting.',
].join(' ')

/** Register the FHL Images tools when a durable attachment store is mounted. */
export function apply(ctx: Context, config: Config): void {
  const client = new FhlImagesClient(config)
  const produced = new ProducedImageMemory()
  const modelWriter = bindModelWriter(ctx)
  // 2500 sits in the 0.2 tool-documentation band, between TOOL_GOAL (2400) and
  // TOOL_WORKFLOW (2600) of the central SECTION_ORDERS registry. The 0.1 value
  // 119 would land in the persona/plan-policy band after 0.2 centralized orders.
  // The registry has no key for a third-party tool family, so the band position
  // is pinned here as a named constant rather than a bare literal.
  const PROMPT_SECTION_ORDER = 2500
  ctx.systemPrompt.section({
    name: 'tool:fhl-image',
    order: PROMPT_SECTION_ORDER,
    text: 'Use fhl_image_configure when the user supplies one or more FHL image API keys in chat and asks to configure image generation. Extract only the keys the user intentionally supplied, pass them as the keys array, and never repeat them in your reply or tool output. This chat-configured mode sends the user message to the selected model, so warn the user once that the key may be present in the model request and durable session history. The tool stores keys in the DSH credential provider and returns only masked status. Use fhl_image_generate for a new image and fhl_image_edit to modify or combine one to ten images. One to five references are the normal production range; six to ten are a heavier multi-reference request and should remain a single low-concurrency edit. Each requested variation is an independent Images API task scheduled across the configured worker pool. Omit sources to use images uploaded in the current user message, the latest earlier user-uploaded image set for a text-only follow-up, or otherwise the newest image this plugin produced earlier in the same session. Pass sources explicitly whenever the wanted reference is none of those, or when the session was reloaded. Image requests are billable network operations; do not call them until the user has clearly requested the image task. ' + RULES,
  })
  ctx.inject(['attachments'], imageCtx => {
    const credentials = imageCtx.credentials
    const attachments = imageCtx.attachments
    const apiKeyEnv = config.apiKeyEnv ?? 'FHL_IMAGE_API_KEY'
    credentialRef(apiKeyEnv)
    const workers = new FhlImageWorkerPool({
      credentials,
      apiKeyEnv,
      ...config.workerCooldownMs === undefined ? {} : { cooldownMs: config.workerCooldownMs },
    })
    imageCtx.on('credentials/reference-updated', ref => { workers.reset(String(ref)) })
    const persist = async (data: Uint8Array, name: string): Promise<FhlImageToolRef> => {
      const ref = await attachments.saveImage({ data, mediaType: 'image/png', name })
      return { attachmentId: ref.attachmentId, mediaType: 'image/png' as const, bytes: ref.bytes, width: ref.width, height: ref.height, ...ref.name === undefined ? {} : { name: ref.name } }
    }

    /** Ask every worker for `GET /v1/models` and merge what they answer. */
    const fetchCatalog = async (signal: AbortSignal): Promise<ImageModelCatalog> => {
      const probes = await workers.probeEach<ModelCatalogProbe>(signal, async (worker) => {
        try {
          const payload = await client.listModels(worker.apiKey, signal)
          const ids = extractModelIds(payload)
          return {
            worker: `slot-${String(worker.slot)}`,
            ok: true,
            totalModels: ids.length,
            imageModels: ids.filter(isImageModelName),
          }
        } catch (error) {
          return {
            worker: `slot-${String(worker.slot)}`,
            ok: false,
            imageModels: [],
            error: error instanceof Error ? error.message : String(error),
          }
        }
      })
      const imageModels = [...new Set(probes.flatMap(probe => probe.imageModels))].sort((left, right) => left.localeCompare(right))
      const modelDetails = imageModels
        .map(model => imageModelDescription(model))
        .filter((detail): detail is ImageModelDescription => detail !== null)
      return {
        endpoint: `${client.baseURL}/v1/models`,
        imageModels,
        modelDetails,
        fetchedAt: new Date().toISOString(),
        successfulWorkers: probes.filter(probe => probe.ok).length,
        workers: probes,
      }
    }

    /** Refuse every image task until the profile has fixed a model. */
    const fixedModel = (): string => {
      const selection = readModelSelection(config)
      if (selection.model === null) {
        throw new Error('尚未固定图像模型。请先调用 fhl_image_model（action=list）查看可用模型，由用户选定后用 action=set 固定，再生成图片。')
      }
      return selection.model
    }

    /**
     * One image task. Returns the images to persist: a single result, or the
     * green-screen source plus its transparent result for the legacy model.
     */
    const renderOne = async (
      apiKey: string,
      model: string,
      prompt: string,
      size: string,
      transparent: boolean,
      signal: AbortSignal,
    ): Promise<readonly FhlImageResult[]> => {
      const generateOnce = async (requestPrompt: string, askTransparent: boolean): Promise<FhlImageResult> => {
        const images = await client.generate({
          apiKey,
          prompt: requestPrompt,
          size,
          count: 1,
          model,
          transparent: askTransparent,
          signal,
        })
        const image = images[0]
        if (image === undefined) throw new Error('FHL Images API returned no image')
        return image
      }
      if (!transparent) return [await generateOnce(prompt, false)]
      if (isNativeTransparentModel(model)) {
        const image = await generateOnce(buildTransparentPrompt(prompt), true)
        const info = readPngAlphaInfo(image.data)
        if (!alphaIsReal(info)) {
          throw new Error(`模型 ${model} 的透明请求没有返回真正的 Alpha 通道：${describeAlphaFailure(info)}`)
        }
        return [image]
      }
      if (isLegacyGreenScreenModel(model)) {
        const source = await generateOnce(buildGreenScreenPrompt(prompt), false)
        const removed = await removeGreenScreen(source.data, 'fhl-transparent')
        const info = readPngAlphaInfo(removed.data)
        if (!alphaIsReal(info)) {
          throw new Error(`gpt-image-2 绿幕抠图没有产出真实 Alpha：${describeAlphaFailure(info)}`)
        }
        return [source, { data: removed.data, mediaType: 'image/png', name: 'fhl-transparent.png' }]
      }
      throw new Error(`模型 ${model} 未验证支持原生透明 PNG，也没有内置绿幕流程；请先切换到 gpt-image-2.5-flare、gpt-image-2.5-sunburst 或 gpt-image-2.6-sunburst`)
    }

    imageCtx.tools.register(defineTool({
      name: 'fhl_image_configure',
      description: `Store one or more user-supplied FHL image API keys as up to ${String(MAX_FHL_IMAGE_WORKERS)} managed image workers. This replaces the whole worker set: slots beyond the supplied keys are cleared, so passing fewer keys than before retires the rest. Never include key values in the result or in a follow-up message. Use only when the user explicitly asks to configure or add image API keys.`,
      parameters: {
        keys: { type: 'array', required: true, items: { type: 'string' }, description: 'The API keys intentionally supplied by the user in the current request. Do not invent, transform, or echo them.' },
      },
      output: { schema: configureOutputSchema(), render: (_args, value) => [{ type: 'text' as const, text: `Configured ${String(value.configured)} FHL image worker(s).${value.skipped > 0 ? ` Skipped ${String(value.skipped)} duplicate or excess key(s).` : ''}` }] },
      async execute(args: { keys: string[] }) {
        const result = await configureWorkers(credentials, {
          keys: args.keys,
          apiKeyEnv,
        })
        workers.resetAll()
        return result
      },
    }))

    imageCtx.tools.register(defineTool({
      name: 'fhl_image_model',
      description: 'List the FHL image models the configured workers can see, and read or set the single model this profile generates with. Setting a model stores it in the profile configuration; it is not a per-call override.',
      parameters: {
        action: { type: 'string', required: true, enum: ['list', 'get', 'set'], description: 'list fetches the provider catalog; get reports the fixed model; set fixes one model id from the catalog.' },
        model: { type: 'string', description: 'Required for action=set: the exact model id from the catalog, such as gpt-image-2.5-flare.' },
      },
      output: { schema: modelOutputSchema(), render: (_args, value) => [{ type: 'text' as const, text: value.report }] },
      async execute(args: { action: 'list' | 'get' | 'set'; model?: string }, exec) {
        const selection = readModelSelection(config)
        const current = selection.model
        const base = {
          action: args.action,
          selectionRequired: selection.selectionRequired,
          ...current === null ? {} : { currentModel: current },
        }
        if (args.action === 'get') {
          const report = current === null
            ? '当前尚未固定图像模型。请先执行 action=list 查看可用模型。'
            : `当前固定模型：${current}（${imageModelDescription(current)?.label ?? current}）`
          return { ...base, report, imageModels: [] as string[] }
        }
        const catalog = await fetchCatalog(exec.signal)
        if (catalog.successfulWorkers === 0) {
          const detail = catalog.workers.map(worker => `${worker.worker}: ${worker.error ?? 'unknown error'}`).join('; ')
          throw new Error(`无法从 ${catalog.endpoint} 获取模型目录，所有 worker 均失败（${detail}）。配置保持不变。`)
        }
        if (args.action === 'list') {
          return {
            ...base,
            report: formatImageModelCatalog(catalog, { requireSelection: selection.selectionRequired }),
            imageModels: [...catalog.imageModels],
          }
        }
        const requested = typeof args.model === 'string' ? args.model.trim() : ''
        if (requested === '') throw new Error('action=set 需要 model 参数：请传入目录中的一个模型 id')
        if (!catalog.imageModels.includes(requested)) {
          throw new Error(`模型 ${requested} 不在当前目录中（可用：${catalog.imageModels.join(', ') || '无'}）。已保留原固定模型，未写入无效值。`)
        }
        if (modelWriter === null) {
          throw new Error('当前 profile 不支持写入插件配置（缺少 config-editor 服务），无法固定模型。请改用 profile 补丁层手动设置 imageModel。')
        }
        await modelWriter.save(requested)
        const detail = imageModelDescription(requested)
        const transparent = detail?.transparent === true
          ? '支持原生透明 PNG'
          : requested === 'gpt-image-2'
            ? '透明图层使用插件内置绿幕抠图规则（需要本机 Python + Pillow + NumPy）'
            : '透明能力以实际请求结果为准'
        return {
          ...base,
          currentModel: requested,
          selectionRequired: false,
          report: `已固定图像模型：${requested}（${detail?.label ?? requested}）。\n定位：${detail?.positioning ?? '服务商图像模型'}\n透明图层：${transparent}\n该设置已写入 profile 配置，插件升级后仍然保留。`,
          imageModels: [...catalog.imageModels],
        }
      },
    }))

    imageCtx.tools.register(defineTool({
      name: 'fhl_image_generate',
      description: 'Generate one or more PNG images with the fixed FHL image model through the configured FHL Images API.',
      parameters: {
        prompt: { type: 'string', required: true, description: 'The exact visual brief to send to the image model.' },
        size: { type: 'string', required: true, description: 'Output size such as 2048x1152.' },
        count: { type: 'integer', description: `Number of variations from 1 to ${String(MAX_GENERATE_VARIATIONS)}; defaults to 1.` },
        transparent: { type: 'boolean', description: 'Ask for a real alpha channel. Only the models verified for native transparency, plus gpt-image-2 through the local green-screen processor, can satisfy this.' },
      },
      output: { schema: outputSchema(), render: (_args, value) => renderOutput(value) },
      async execute(args: { prompt: string; size: string; count?: number; transparent?: boolean }, exec) {
        assertSize(args.size)
        const model = fixedModel()
        const transparent = args.transparent === true
        const count = requestedCount(args.count, MAX_GENERATE_VARIATIONS)
        const batch = await workers.runMany(count, exec.signal, worker =>
          renderOne(worker.apiKey, model, args.prompt, args.size, transparent, exec.signal))
        const refs: FhlImageToolRef[] = []
        for (const [index, rendered] of batch.values.entries()) {
          for (const [inner, image] of rendered.entries()) {
            const label = rendered.length > 1
              ? (inner === 0 ? 'fhl-green-source' : 'fhl-transparent')
              : 'fhl-generated'
            refs.push(await persist(image.data, `${label}-${String(index + 1)}.png`))
          }
        }
        produced.remember(exec, refs)
        return {
          operation: 'generate' as const,
          prompt: args.prompt,
          size: args.size,
          requested: count,
          failed: batch.failed,
          model,
          transparent,
          images: refs,
        }
      },
    }))

    imageCtx.tools.register(defineTool({
      name: 'fhl_image_edit',
      description: `Edit or combine one to ${String(MAX_EDIT_SOURCES)} uploaded or previously returned FHL image attachments. One to five references are recommended; six to ten are supported as a heavier single request.`,
      parameters: {
        prompt: { type: 'string', required: true, description: 'The exact edit instruction.' },
        size: { type: 'string', required: true, description: 'Output size such as 2048x1152.' },
        count: { type: 'integer', description: `Number of independent edit variations from 1 to ${String(MAX_EDIT_VARIATIONS)}; defaults to 1.` },
        sources: { type: 'array', items: toolRefSchema(), description: `Optional. One to ${String(MAX_EDIT_SOURCES)} explicit image attachment references. Omit this field to use an upload from the current user message, the latest earlier user-uploaded image set, or otherwise the newest image this plugin produced earlier in the same session.` },
        transparent: { type: 'boolean', description: 'Ask for a real alpha channel. Only the models verified for native transparency, plus gpt-image-2 through the local green-screen processor, can satisfy this.' },
      },
      output: { schema: outputSchema(), render: (_args, value) => renderOutput(value) },
      async execute(args: { prompt: string; size: string; count?: number; sources?: ToolRefArg[]; transparent?: boolean }, exec) {
        assertSize(args.size)
        const model = fixedModel()
        const transparent = args.transparent === true
        const count = requestedCount(args.count, MAX_EDIT_VARIATIONS)
        const sourceArgs = args.sources
        const sources = sourceArgs?.length
          ? sourceArgs.map(source => attachmentRef(source))
          : (() => {
            const uploaded = latestUserUploadedImages(exec)
            return uploaded.length > 0 ? uploaded : produced.recall(exec)
          })()
        if (sources.length < 1) {
          throw new Error('no image was uploaded in the current user message and no image produced by this plugin earlier in this session was found; provide sources explicitly')
        }
        if (sources.length > MAX_EDIT_SOURCES) {
          throw new Error(`image edit received ${String(sources.length)} references; at most ${String(MAX_EDIT_SOURCES)} are supported`)
        }
        const sourceImages: FhlImageSource[] = []
        for (const source of sources) {
          const stored = await attachments.readImage(source, exec.signal)
          if (stored.ref.mediaType === 'image/gif') throw new Error('FHL image edit does not accept GIF references')
          sourceImages.push({
            data: stored.data,
            mediaType: stored.ref.mediaType,
            ...stored.ref.name === undefined ? {} : { name: stored.ref.name },
          })
        }
        const batch = await workers.runMany(count, exec.signal, async worker => {
          const images = await client.edit({
            apiKey: worker.apiKey,
            prompt: transparent ? buildTransparentPrompt(args.prompt) : args.prompt,
            size: args.size,
            model,
            transparent,
            sources: sourceImages,
            signal: exec.signal,
          })
          const image = images[0]
          if (image === undefined) throw new Error('FHL Images API returned no image')
          if (transparent) {
            if (!isNativeTransparentModel(model)) {
              throw new Error(`模型 ${model} 未验证支持原生透明 PNG；编辑请求不支持绿幕流程，请切换到 gpt-image-2.5-flare、gpt-image-2.5-sunburst 或 gpt-image-2.6-sunburst`)
            }
            const info = readPngAlphaInfo(image.data)
            if (!alphaIsReal(info)) {
              throw new Error(`模型 ${model} 的透明编辑没有返回真正的 Alpha 通道：${describeAlphaFailure(info)}`)
            }
          }
          return image
        })
        const refs: FhlImageToolRef[] = []
        for (const [index, image] of batch.values.entries()) {
          refs.push(await persist(image.data, `fhl-edited-${String(index + 1)}.png`))
        }
        produced.remember(exec, refs)
        return {
          operation: 'edit' as const,
          prompt: args.prompt,
          size: args.size,
          requested: count,
          failed: batch.failed,
          model,
          transparent,
          images: refs,
        }
      },
    }))
  })
}
