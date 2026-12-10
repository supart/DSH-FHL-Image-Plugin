/**
 * The one fixed image model this profile generates with.
 *
 * It lives in the plugin's own configuration, not in a package-owned file, so it
 * survives a plugin upgrade: the value is written into the profile's
 * `cordis.patch.yml` through the config editor, which is the layer the user
 * owns. Nothing here touches credentials.
 */
import type { Context } from '@deepseek-ai/cordis'

/** The configuration fields that describe model selection. */
export interface ModelSelectionConfig {
  readonly imageModel?: string
}

export interface ModelSelection {
  /** The fixed model, or `null` when the profile has not chosen one yet. */
  readonly model: string | null
  /** True until a model is chosen; generation and edit refuse while true. */
  readonly selectionRequired: boolean
}

/** The subset of `@deepseek-ai/dsh-config-editor` this plugin uses. */
export interface ConfigEditor {
  edit(
    entry: unknown,
    change: (current: Readonly<Record<string, unknown>>) => Record<string, unknown>,
  ): Promise<Readonly<Record<string, unknown>>>
}

/** Read the fixed model out of the plugin configuration. */
export function readModelSelection(config: ModelSelectionConfig): ModelSelection {
  const raw = typeof config.imageModel === 'string' ? config.imageModel.trim() : ''
  return raw === ''
    ? { model: null, selectionRequired: true }
    : { model: raw, selectionRequired: false }
}

/**
 * Bind the profile's config editor and this plugin's loader entry.
 *
 * Both are optional: a profile without the editor can still generate with a
 * configured model, it just cannot persist a new one. `setModel` therefore
 * reports that instead of claiming a save.
 */
export function bindModelWriter(ctx: Context): { save: (model: string) => Promise<void> } | null {
  const fiber = (ctx as unknown as { fiber?: { entry?: unknown } }).fiber
  const entry = fiber?.entry
  const editor = (ctx as unknown as { get?: (name: string) => unknown }).get?.('configEditor')
  if (entry === undefined || editor === undefined || editor === null) return null
  const typed = editor as ConfigEditor
  if (typeof typed.edit !== 'function') return null
  return {
    async save(model: string): Promise<void> {
      await typed.edit(entry, current => ({ ...current, imageModel: model }))
    },
  }
}
