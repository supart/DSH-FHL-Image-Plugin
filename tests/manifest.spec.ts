import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { satisfies } from 'semver'
import { describe, expect, it } from 'vitest'

/**
 * The DSH runtime this bundle is built for: the version shipped by the official
 * desktop application the plugin is installed into. `evaluatePluginCompatibility`
 * in `@deepseek-ai/dsh-app-boot` semver-checks every `@deepseek-ai/dsh*` peer
 * against this value with `includePrerelease: true` and refuses installation and
 * startup on a mismatch, so the ranges are part of the install contract.
 */
const DSH_RUNTIME_VERSION = '0.2.2-rc.5'

interface Manifest {
  version?: string
  dsh?: { bundle?: { patch?: string }; client?: { platform?: string } }
  exports?: Record<string, unknown>
  engines?: Record<string, string>
  peerDependencies?: Record<string, string>
}

function manifest(): { root: string; packageJson: Manifest } {
  const root = resolve(import.meta.dirname, '..')
  return { root, packageJson: JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as Manifest }
}

describe('standalone DSH bundle manifest', () => {
  it('declares an installable bundle patch', () => {
    const { root, packageJson } = manifest()
    expect(packageJson.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(packageJson.peerDependencies?.['@deepseek-ai/dsh-tools']).toBeTruthy()
    expect(readFileSync(resolve(root, 'cordis.patch.yml'), 'utf8')).toContain("@fhl-plugins/dsh-fhl-image")
  })

  it('targets the 0.3 desktop line', () => {
    const { packageJson } = manifest()
    // Pin the line, not the patch: every 0.3.x release must stay installable on
    // the desktop 0.2 runtime, while the exact patch number changes per release.
    expect(packageJson.version).toMatch(/^0\.3\.\d+$/)
    expect(satisfies(DSH_RUNTIME_VERSION, packageJson.engines?.dsh ?? '', { includePrerelease: true })).toBe(true)
  })

  it('points the default upstream at the migrated domain', () => {
    const { root } = manifest()
    // 0.3.0 moved the provider root from www.fhl.mom to www.007.team and kept
    // the three endpoint paths. A stale default would send every request to a
    // domain that no longer serves the migrated keys.
    const patch = readFileSync(resolve(root, 'cordis.patch.yml'), 'utf8')
    expect(patch).toContain('https://www.007.team')
    expect(patch).not.toContain('fhl.mom')
    const source = readFileSync(resolve(root, 'src', 'client.ts'), 'utf8')
    expect(source).toContain("'https://www.007.team'")
    expect(source).not.toContain('fhl.mom')
  })

  it('keeps every dsh peer compatible with the running desktop runtime', () => {
    const { packageJson } = manifest()
    const peers = Object.entries(packageJson.peerDependencies ?? {})
      .filter(([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))
    expect(peers.length).toBeGreaterThan(0)
    for (const [name, range] of peers) {
      expect({ name, range, ok: satisfies(DSH_RUNTIME_VERSION, range, { includePrerelease: true }) })
        .toEqual({ name, range, ok: true })
    }
  })

  it('does not depend on a shell environment for its bundle config', () => {
    const { root } = manifest()
    expect(readFileSync(resolve(root, 'cordis.patch.yml'), 'utf8')).not.toContain('process.env')
  })

  it('exports the client half under the one key the DSH loader reads', () => {
    const { root, packageJson } = manifest()
    // `clientExportOf()` in `@deepseek-ai/dsh-client-modules` reads exactly
    // `exports["./client"]` and has no fallback: a package that declares
    // `dsh.client` without that key makes the loader throw, so the browser half
    // never mounts and the tool rows fall back to the generic card. That is
    // precisely how 0.2.2 shipped - the export was `./ui` - so this assertion
    // pins the key rather than the file it points at.
    expect(packageJson.dsh?.client?.platform).toBe('web')
    const client = packageJson.exports?.['./client']
    expect(client).toBeTruthy()
    const target = typeof client === 'string' ? client : (client as { default?: unknown }).default
    expect(typeof target).toBe('string')
    // The export must name a file that actually ships, or the loader fetches nothing.
    expect(readFileSync(resolve(root, target as string), 'utf8')).toContain('window.__ModuleLoader__.load(')
  })
})
