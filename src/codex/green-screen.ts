/**
 * The `gpt-image-2` transparency fallback.
 *
 * `gpt-image-2` does not return a native alpha channel, so the Codex plugin
 * generates a flat chroma-key green background and removes it locally. That
 * removal lives in `assets/green_screen_processor.py`, vendored verbatim from
 * the upstream plugin, and needs Python with Pillow and NumPy.
 *
 * The process is opt-in by model: only a legacy model with an explicit
 * transparent request reaches it. When the toolchain is missing the caller gets
 * an actionable error instead of a silently opaque image.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Where the vendored processor sits inside the installed package. */
export function greenScreenProcessorPath(): string {
  return join(import.meta.dirname, '..', 'assets', 'green_screen_processor.py')
}

const PYTHON_CANDIDATES = ['python', 'python3', 'py']

interface DoctorReport {
  readonly ok: boolean
  readonly python?: string
  readonly pillow?: string
  readonly numpy?: string
  readonly processor_version?: string
}

interface RunResult {
  readonly stdout: string
  readonly stderr: string
  readonly code: number
}

function run(command: string, args: readonly string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(command, [...args], { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error !== null && typeof (error as { code?: unknown }).code !== 'number') {
        reject(error)
        return
      }
      const code = error === null ? 0 : (error as { code?: number }).code ?? 1
      resolve({ stdout: String(stdout), stderr: String(stderr), code })
    })
  })
}

export interface GreenScreenToolchain {
  readonly python: string
  readonly pillow: string
  readonly numpy: string
}

let cachedToolchain: GreenScreenToolchain | null = null

/**
 * Find a Python that can import Pillow and NumPy. The processor reports those
 * versions itself through its `doctor` subcommand, so this never guesses.
 */
export async function detectGreenScreenToolchain(): Promise<GreenScreenToolchain | null> {
  if (cachedToolchain !== null) return cachedToolchain
  for (const candidate of PYTHON_CANDIDATES) {
    try {
      const result = await run(candidate, [greenScreenProcessorPath(), 'doctor'], 20_000)
      if (result.code !== 0) continue
      const report = JSON.parse(result.stdout.trim()) as DoctorReport
      if (report.ok !== true) continue
      cachedToolchain = {
        python: report.python ?? candidate,
        pillow: report.pillow ?? 'unknown',
        numpy: report.numpy ?? 'unknown',
      }
      return cachedToolchain
    } catch {
      continue
    }
  }
  return null
}

export interface GreenScreenResult {
  readonly data: Uint8Array
  readonly path: string
  readonly processorVersion: string | null
}

/**
 * Remove the green background from one generated PNG.
 *
 * Writes the source into a private temporary directory, runs `remove-green`,
 * reads the produced RGBA PNG back, then removes the directory. The caller keeps
 * both images as attachments; nothing persists here.
 */
export async function removeGreenScreen(source: Uint8Array, name: string): Promise<GreenScreenResult> {
  const toolchain = await detectGreenScreenToolchain()
  if (toolchain === null) {
    throw new Error('gpt-image-2 的透明背景需要本机 Python 环境（Pillow + NumPy），当前未检测到可用环境；请改用支持原生透明 PNG 的模型（如 gpt-image-2.5-flare / gpt-image-2.5-sunburst / gpt-image-2.6-sunburst），或安装依赖后重试')
  }
  const root = await mkdtemp(join(tmpdir(), 'fhl-green-'))
  try {
    const inputPath = join(root, 'source.png')
    await writeFile(inputPath, source)
    const outputDir = join(root, 'out')
    const result = await run(toolchain.python, [
      greenScreenProcessorPath(),
      'remove-green',
      '--input', inputPath,
      '--output-dir', outputDir,
      '--name', name,
    ], 120_000)
    if (result.code !== 0) {
      throw new Error(`绿幕抠图失败：${result.stderr.trim() || result.stdout.trim() || `exit ${String(result.code)}`}`)
    }
    let parsed: { ok?: boolean; items?: { output_path?: string; processor_version?: string }[] }
    try {
      parsed = JSON.parse(result.stdout.trim()) as typeof parsed
    } catch {
      throw new Error('绿幕抠图返回了无法解析的输出')
    }
    const record = parsed.items?.[0]
    const outputPath = record?.output_path
    if (parsed.ok !== true || outputPath === undefined) throw new Error('绿幕抠图没有产出透明 PNG')
    const data = await readFile(outputPath)
    return {
      data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      path: outputPath,
      processorVersion: record?.processor_version ?? null,
    }
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}
