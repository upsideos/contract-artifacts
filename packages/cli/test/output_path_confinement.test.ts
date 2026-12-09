/**
 * Output paths from the release config must stay inside the chosen root.
 *
 * A pull request can set vendor paths, docs paths, call-surface names, and
 * artifact names. generate-abis --write, pack, and build write the ABI
 * JSON at the joined path. A parent segment must not replace a file
 * outside that root. These tests fail until the write refuses that path.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from '../src/cli'

const COMMIT = '45b32eaeea1d96f1f64ef0d74796a5a80ec154ce'
const RELEASE = 'evm/test/1'
const SENTINEL = 'sentinel-do-not-replace\n'

interface Layout {
  root: string
  repo: string
  victim: string
}

function artifactJson(): string {
  return JSON.stringify({
    abi: [{ type: 'function', name: 'admin', inputs: [] }],
    bytecode: '0x1122',
    deployedBytecode: '0x3344',
  })
}

function bundleJson(): string {
  return JSON.stringify({
    solcLongVersion: '0.8.28+commit.7893614a',
    input: {
      language: 'Solidity',
      sources: {
        'contracts/AccessControl.sol': { content: 'pragma solidity ^0.8.0;' },
      },
      settings: {},
    },
  })
}

function makeLayout(): Layout {
  const root = mkdtempSync(join(tmpdir(), 'abi-path-'))
  const repo = join(root, 'repo')
  const victim = join(root, 'outside', 'victim.json')
  mkdirSync(join(root, 'outside'), { recursive: true })
  mkdirSync(repo, { recursive: true })
  writeFileSync(victim, SENTINEL)
  return { root, repo, victim }
}

function writeConfig(repo: string, release: Record<string, unknown>): void {
  writeFileSync(
    join(repo, 'contract-artifacts.config.json'),
    JSON.stringify({
      schemaVersion: '1.0',
      defaultRelease: RELEASE,
      releases: { [RELEASE]: release },
    }),
  )
}

function baseRelease(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    chainFamily: 'evm',
    artifactsDir: 'artifacts-flat',
    source: { commit: COMMIT },
    audit: { status: 'unaudited' },
    artifacts: ['AccessControl'],
    callSurfaces: [],
    vendorCopies: [],
    ...extra,
  }
}

function writeFlatArtifact(repo: string): void {
  const dir = join(repo, 'artifacts-flat')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'AccessControl.json'), artifactJson())
  writeFileSync(join(dir, 'verification-source-codes.json'), bundleJson())
}

function silenceConsole(): () => void {
  const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  const error = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  return () => {
    log.mockRestore()
    error.mockRestore()
  }
}

/**
 * The joined path must be the sentinel. Then the command must leave that
 * file unchanged and must not report success.
 */
async function assertVictimSurvives(
  victim: string,
  action: () => Promise<number>,
): Promise<void> {
  const restore = silenceConsole()
  let code: number | undefined
  let refused = false
  try {
    code = await action()
  } catch {
    refused = true
  } finally {
    restore()
  }
  expect(readFileSync(victim, 'utf8')).toBe(SENTINEL)
  if (!refused) {
    expect(code).not.toBe(0)
  }
}

describe('generate-abis output paths', () => {
  it('writes a relative vendor file inside the config root', async () => {
    const layout = makeLayout()
    try {
      writeFlatArtifact(layout.repo)
      writeConfig(
        layout.repo,
        baseRelease({
          docsDir: 'docs',
          vendorDir: 'vendor',
          vendorCopies: [
            {
              source: 'AccessControl',
              vendorFile: 'access_control.json',
              docsFile: 'AccessControl.json',
              merged: false,
            },
          ],
        }),
      )
      const restore = silenceConsole()
      let code = 1
      try {
        code = await run([
          'generate-abis',
          '--release',
          RELEASE,
          '--config-root',
          layout.repo,
          '--write',
        ])
      } finally {
        restore()
      }
      expect(code).toBe(0)
      expect(join(layout.repo, 'vendor', 'access_control.json')).toContain(
        layout.repo,
      )
      const written = readFileSync(
        join(layout.repo, 'vendor', 'access_control.json'),
        'utf8',
      )
      expect(written).toContain('admin')
      expect(readFileSync(layout.victim, 'utf8')).toBe(SENTINEL)
    } finally {
      rmSync(layout.root, { recursive: true, force: true })
    }
  })

  it('does not let a vendorFile parent segment replace a file outside the config root', async () => {
    const layout = makeLayout()
    const vendorFile = 'safe/../../../outside/victim.json'
    try {
      expect(join(layout.repo, join('vendor', vendorFile))).toBe(layout.victim)
      writeFlatArtifact(layout.repo)
      writeConfig(
        layout.repo,
        baseRelease({
          docsDir: 'docs',
          vendorDir: 'vendor',
          vendorCopies: [
            {
              source: 'AccessControl',
              vendorFile,
              docsFile: 'AccessControl.json',
              merged: false,
            },
          ],
        }),
      )
      await assertVictimSurvives(layout.victim, () =>
        run([
          'generate-abis',
          '--release',
          RELEASE,
          '--config-root',
          layout.repo,
          '--write',
        ]),
      )
    } finally {
      rmSync(layout.root, { recursive: true, force: true })
    }
  })

  it('does not let the default vendorDir plus a parent segment replace a file outside the config root', async () => {
    const layout = makeLayout()
    const vendorDir = 'vendor/abi/coin_types'
    const vendorFile = 'x/../../../../../outside/victim.json'
    try {
      expect(join(layout.repo, join(vendorDir, vendorFile))).toBe(layout.victim)
      writeFlatArtifact(layout.repo)
      writeConfig(
        layout.repo,
        baseRelease({
          docsDir: 'docs',
          vendorCopies: [
            {
              source: 'AccessControl',
              vendorFile,
              docsFile: 'AccessControl.json',
              merged: false,
            },
          ],
        }),
      )
      await assertVictimSurvives(layout.victim, () =>
        run([
          'generate-abis',
          '--release',
          RELEASE,
          '--config-root',
          layout.repo,
          '--write',
        ]),
      )
    } finally {
      rmSync(layout.root, { recursive: true, force: true })
    }
  })

  it('does not let a vendorDir parent segment replace a file outside the config root', async () => {
    const layout = makeLayout()
    const vendorDir = 'nested/../../outside'
    try {
      expect(join(layout.repo, join(vendorDir, 'victim.json'))).toBe(
        layout.victim,
      )
      writeFlatArtifact(layout.repo)
      writeConfig(
        layout.repo,
        baseRelease({
          docsDir: 'docs',
          vendorDir,
          vendorCopies: [
            {
              source: 'AccessControl',
              vendorFile: 'victim.json',
              docsFile: 'AccessControl.json',
              merged: false,
            },
          ],
        }),
      )
      await assertVictimSurvives(layout.victim, () =>
        run([
          'generate-abis',
          '--release',
          RELEASE,
          '--config-root',
          layout.repo,
          '--write',
        ]),
      )
    } finally {
      rmSync(layout.root, { recursive: true, force: true })
    }
  })

  it('does not let a docsFile parent segment replace a file outside the config root', async () => {
    const layout = makeLayout()
    const docsFile = 'nested/../../../outside/victim.json'
    try {
      expect(join(layout.repo, join('docs', docsFile))).toBe(layout.victim)
      writeFlatArtifact(layout.repo)
      writeConfig(
        layout.repo,
        baseRelease({
          docsDir: 'docs',
          vendorDir: 'vendor',
          vendorCopies: [
            {
              source: 'AccessControl',
              vendorFile: 'access_control.json',
              docsFile,
              merged: false,
            },
          ],
        }),
      )
      await assertVictimSurvives(layout.victim, () =>
        run([
          'generate-abis',
          '--release',
          RELEASE,
          '--config-root',
          layout.repo,
          '--write',
        ]),
      )
    } finally {
      rmSync(layout.root, { recursive: true, force: true })
    }
  })

  it('does not let a docsDir parent segment replace a file outside the config root', async () => {
    const layout = makeLayout()
    const docsDir = 'nested/../../outside'
    try {
      expect(join(layout.repo, join(docsDir, 'victim.json'))).toBe(
        layout.victim,
      )
      writeFlatArtifact(layout.repo)
      writeConfig(
        layout.repo,
        baseRelease({
          docsDir,
          vendorDir: 'vendor',
          vendorCopies: [
            {
              source: 'AccessControl',
              vendorFile: 'access_control.json',
              docsFile: 'victim.json',
              merged: false,
            },
          ],
        }),
      )
      await assertVictimSurvives(layout.victim, () =>
        run([
          'generate-abis',
          '--release',
          RELEASE,
          '--config-root',
          layout.repo,
          '--write',
        ]),
      )
    } finally {
      rmSync(layout.root, { recursive: true, force: true })
    }
  })

  it('does not let an absolute vendorFile replace a file outside the config root', async () => {
    const layout = makeLayout()
    try {
      writeFlatArtifact(layout.repo)
      writeConfig(
        layout.repo,
        baseRelease({
          docsDir: 'docs',
          vendorDir: 'vendor',
          vendorCopies: [
            {
              source: 'AccessControl',
              vendorFile: layout.victim,
              docsFile: 'AccessControl.json',
              merged: false,
            },
          ],
        }),
      )
      const restore = silenceConsole()
      try {
        await run([
          'generate-abis',
          '--release',
          RELEASE,
          '--config-root',
          layout.repo,
          '--write',
        ])
      } catch {
        // A refusal is safe. A write outside the root is not.
      } finally {
        restore()
      }
      expect(readFileSync(layout.victim, 'utf8')).toBe(SENTINEL)
    } finally {
      rmSync(layout.root, { recursive: true, force: true })
    }
  })

  it('does not let an absolute docsFile replace a file outside the config root', async () => {
    const layout = makeLayout()
    try {
      writeFlatArtifact(layout.repo)
      writeConfig(
        layout.repo,
        baseRelease({
          docsDir: 'docs',
          vendorDir: 'vendor',
          vendorCopies: [
            {
              source: 'AccessControl',
              vendorFile: 'access_control.json',
              docsFile: layout.victim,
              merged: false,
            },
          ],
        }),
      )
      const restore = silenceConsole()
      try {
        await run([
          'generate-abis',
          '--release',
          RELEASE,
          '--config-root',
          layout.repo,
          '--write',
        ])
      } catch {
        // A refusal is safe. A write outside the root is not.
      } finally {
        restore()
      }
      expect(readFileSync(layout.victim, 'utf8')).toBe(SENTINEL)
    } finally {
      rmSync(layout.root, { recursive: true, force: true })
    }
  })

  it('does not create a new file outside the config root from a vendorFile parent segment', async () => {
    const layout = makeLayout()
    const created = join(layout.root, 'outside', 'new-file.json')
    const vendorFile = 'safe/../../../outside/new-file.json'
    try {
      expect(join(layout.repo, join('vendor', vendorFile))).toBe(created)
      expect(existsSync(created)).toBe(false)
      writeFlatArtifact(layout.repo)
      writeConfig(
        layout.repo,
        baseRelease({
          docsDir: 'docs',
          vendorDir: 'vendor',
          vendorCopies: [
            {
              source: 'AccessControl',
              vendorFile,
              docsFile: 'AccessControl.json',
              merged: false,
            },
          ],
        }),
      )
      const restore = silenceConsole()
      let code: number | undefined
      let refused = false
      try {
        code = await run([
          'generate-abis',
          '--release',
          RELEASE,
          '--config-root',
          layout.repo,
          '--write',
        ])
      } catch {
        refused = true
      } finally {
        restore()
      }
      expect(existsSync(created)).toBe(false)
      if (!refused) {
        expect(code).not.toBe(0)
      }
    } finally {
      rmSync(layout.root, { recursive: true, force: true })
    }
  })

  it('does not replace a git hook when vendorFile climbs into .git/hooks', async () => {
    const layout = makeLayout()
    const hook = join(layout.repo, '.git', 'hooks', 'pre-commit')
    const vendorFile = 'safe/../../.git/hooks/pre-commit'
    try {
      mkdirSync(join(layout.repo, '.git', 'hooks'), { recursive: true })
      writeFileSync(hook, SENTINEL)
      expect(join(layout.repo, join('vendor', vendorFile))).toBe(hook)
      writeFlatArtifact(layout.repo)
      writeConfig(
        layout.repo,
        baseRelease({
          docsDir: 'docs',
          vendorDir: 'vendor',
          vendorCopies: [
            {
              source: 'AccessControl',
              vendorFile,
              docsFile: 'AccessControl.json',
              merged: false,
            },
          ],
        }),
      )
      await assertVictimSurvives(hook, () =>
        run([
          'generate-abis',
          '--release',
          RELEASE,
          '--config-root',
          layout.repo,
          '--write',
        ]),
      )
    } finally {
      rmSync(layout.root, { recursive: true, force: true })
    }
  })
})

describe('pack and build output paths', () => {
  it('does not let a call-surface name replace a file outside the output directory', async () => {
    const layout = makeLayout()
    const outDir = join(layout.repo, 'out')
    const surface = 'merged/../../../../../outside/victim'
    try {
      expect(join(outDir, `abi/merged/${surface}.json`)).toBe(layout.victim)
      writeFlatArtifact(layout.repo)
      writeConfig(
        layout.repo,
        baseRelease({
          callSurfaces: [{ name: surface, mergedFrom: ['AccessControl'] }],
        }),
      )
      await assertVictimSurvives(layout.victim, () =>
        run([
          'pack',
          '--release',
          RELEASE,
          '--config-root',
          layout.repo,
          '--out-dir',
          outDir,
          '--skip-compile',
          '--skip-proof-a',
        ]),
      )
    } finally {
      rmSync(layout.root, { recursive: true, force: true })
    }
  })

  it('does not let an artifact name replace a file outside the output directory', async () => {
    const layout = makeLayout()
    const outDir = join(layout.repo, 'out')
    const name = 'part/../../../../outside/victim'
    const artifactsDir = join(layout.repo, 'a', 'b', 'c')
    try {
      expect(join(outDir, 'abi', `${name}.json`)).toBe(layout.victim)
      expect(join(outDir, 'artifacts', `${name}.json`)).toBe(layout.victim)
      const inputPath = join(artifactsDir, `${name}.json`)
      expect(inputPath.startsWith(`${layout.repo}/`)).toBe(true)
      expect(inputPath).not.toBe(layout.victim)
      mkdirSync(artifactsDir, { recursive: true })
      mkdirSync(join(inputPath, '..'), { recursive: true })
      writeFileSync(inputPath, artifactJson())
      writeFileSync(
        join(artifactsDir, 'verification-source-codes.json'),
        bundleJson(),
      )
      writeConfig(
        layout.repo,
        baseRelease({
          artifactsDir: 'a/b/c',
          artifacts: [name],
          callSurfaces: [],
        }),
      )
      await assertVictimSurvives(layout.victim, () =>
        run([
          'pack',
          '--release',
          RELEASE,
          '--config-root',
          layout.repo,
          '--out-dir',
          outDir,
          '--skip-compile',
          '--skip-proof-a',
        ]),
      )
    } finally {
      rmSync(layout.root, { recursive: true, force: true })
    }
  })

  it('does not let build write a call-surface name outside the output directory', async () => {
    const layout = makeLayout()
    const outDir = join(layout.repo, 'out')
    const artifactsDir = join(layout.repo, 'hardhat')
    const surface = 'merged/../../../../../outside/victim'
    try {
      expect(join(outDir, `abi/merged/${surface}.json`)).toBe(layout.victim)
      mkdirSync(join(artifactsDir, 'build-info'), { recursive: true })
      mkdirSync(join(artifactsDir, 'contracts', 'AccessControl.sol'), {
        recursive: true,
      })
      writeFileSync(join(artifactsDir, 'build-info', 'one.json'), bundleJson())
      writeFileSync(
        join(
          artifactsDir,
          'contracts',
          'AccessControl.sol',
          'AccessControl.json',
        ),
        artifactJson(),
      )
      writeConfig(
        layout.repo,
        baseRelease({
          callSurfaces: [{ name: surface, mergedFrom: ['AccessControl'] }],
        }),
      )
      await assertVictimSurvives(layout.victim, () =>
        run([
          'build',
          '--release',
          RELEASE,
          '--config-root',
          layout.repo,
          '--artifacts-dir',
          artifactsDir,
          '--out-dir',
          outDir,
          '--skip-compile',
          '--skip-proof-a',
        ]),
      )
    } finally {
      rmSync(layout.root, { recursive: true, force: true })
    }
  })
})
