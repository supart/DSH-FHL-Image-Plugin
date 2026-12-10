/**
 * Prompt suffixes for transparent requests.
 *
 * Copied verbatim from the Codex plugin's `generate.mjs` (FHL-Codex-Plugins
 * 0.3.2). They stay byte-identical so the next upstream sync is a plain diff
 * against `vendor/codex/generate.mjs`.
 */
export const GREEN_SCREEN_PROMPT_SUFFIX = 'Generate the requested subject on a perfectly uniform chroma key green background. Use a solid green background approximately RGB 0,255,0 outside the subject. Keep the subject fully separated from the background with a clean continuous outline. Do not add shadows, gradients, texture, fog, particles, floor, props, text, watermark, border, or background decoration outside the subject. Preserve the requested white sticker outline if specified. The green background must remain connected to all image edges. Do not use green as a subject color unless it is explicitly part of the requested subject. The output must be PNG.'

export const TRANSPARENT_PROMPT_SUFFIX = 'Generate the requested subject on a truly transparent background. Do not draw a checkerboard, grid, mosaic, gray-white squares, floor, shadow, text, watermark, border, or any background pattern. Output a PNG with a real alpha channel.'

/** A prompt that asks for a real alpha channel. */
export function buildTransparentPrompt(prompt: string): string {
  return `${String(prompt || '').trim()}\n\n${TRANSPARENT_PROMPT_SUFFIX}`
}

/** A prompt that asks for the flat chroma-key background the local matte removes. */
export function buildGreenScreenPrompt(prompt: string): string {
  return `${String(prompt || '').trim()}\n\n${GREEN_SCREEN_PROMPT_SUFFIX}`
}
