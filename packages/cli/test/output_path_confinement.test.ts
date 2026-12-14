/**
 * Pack, build, and ABI generation must write only inside the directory
 * the operator selects. A contract name or a call-surface name from the
 * release catalog must not select a file outside that directory.
 * A write that resolves outside the directory must not occur, including
 * when a later proof fails.
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { run } from '../src/cli'

const COMMIT = '45b32eaeea1d96f1f64ef0d74796a5a80ec154ce'
const ORIGINAL = '{"role":"audited-release"}\n'
const ATTACK_ABI = [{ type: 'function', name: 'replaceAuditedAbi', inputs: [] }]
const ATTACK_BYTECODE = '0xdeadbeef'

function isInside(parent: string, target: string): boolean {
  const rel = relative(resolve(parent), resolve(target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function requireEscape(outDir: string, target: string, source?: string): void {
  if (isInside(outDir, target)) {
    throw new Error(`test path stays inside the output directory: ${target}`)
  }
  if (source !== undefined && resolve(source) === resolve(target)) {
    throw new Error('test reads and writes the same file')
  }
}

function attackArtifact(): string {
  return JSON.stringify({
    abi: ATTACK_ABI,
    bytecode: ATTACK_BYTECODE,
    deployedBytecode: '0x',
  })
}

function writeSentinel(target: string): void {
  mkdirSync(join(target, '..'), { recursive: true })
  writeFileSync(target, ORIGINAL, 'utf8')
}

function expectUntouched(target: string): void {
  expect(readFileSync(target, 'utf8')).toBe(ORIGINAL)
}

async function invoke(argv: string[]): Promise<void> {
  const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  const err = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  try {
    await run(argv)
  } finally {
    log.mockRestore()
    err.mockRestore()
  }
}

interface CatalogOptions {
  artifacts: string[]
  callSurfaces?: Array<{ name: string; mergedFrom: string[] }>
  releaseDir?: string
  docsDir?: string
  vendorDir?: string
  vendorCopies?: Array<{
    source: string
    vendorFile: string | null
    docsFile: string
    merged: boolean
  }>
}

function writeCatalog(repo: string, options: CatalogOptions): void {
  writeFileSync(
    join(repo, 'contract-artifacts.config.json'),
    JSON.stringify({
      schemaVersion: '1.0',
      releases: {
        'evm/test/escape': {
          chainFamily: 'evm',
          releaseDir: options.releaseDir,
          docsDir: options.docsDir,
          vendorDir: options.vendorDir,
          source: { commit: COMMIT },
          audit: { status: 'unaudited' },
          artifacts: options.artifacts,
          callSurfaces: options.callSurfaces ?? [],
          vendorCopies: options.vendorCopies ?? [],
        },
      },
    }),
  )
}

function writeBundle(dir: string, source: string): void {
  writeFileSync(
    join(dir, 'verification-source-codes.json'),
    JSON.stringify({
      solcLongVersion: '0.8.28+commit.7893614a',
      input: {
        language: 'Solidity',
        sources: {
          'contracts/AccessControl.sol': { content: source },
        },
        settings: {
          outputSelection: {
            '*': {
              '*': ['abi', 'evm.bytecode', 'evm.deployedBytecode'],
            },
          },
        },
      },
    }),
  )
}

const SAFE_SOURCE =
  'pragma solidity ^0.8.28;\ncontract AccessControl { function admin() public pure returns (uint256) { return 1; } }\n'

describe('release output stays inside the selected directory', () => {
  it('writes a plain contract name inside the output directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'confine-safe-'))
    try {
      const repo = join(root, 'repo')
      const outDir = join(repo, 'out')
      const sentinel = join(root, 'outside', 'audited.json')
      const release = join(repo, 'releases', 'src')
      mkdirSync(join(release, 'artifacts'), { recursive: true })
      writeFileSync(
        join(release, 'artifacts', 'AccessControl.json'),
        attackArtifact(),
      )
      writeBundle(release, SAFE_SOURCE)
      writeSentinel(sentinel)
      writeCatalog(repo, {
        releaseDir: 'releases/src',
        artifacts: ['AccessControl'],
        callSurfaces: [
          { name: 'AccessControl', mergedFrom: ['AccessControl'] },
        ],
      })

      await invoke([
        'pack',
        '--release',
        'evm/test/escape',
        '--config-root',
        repo,
        '--out-dir',
        outDir,
        '--skip-compile',
        '--skip-proof-a',
      ])

      expect(
        readFileSync(join(outDir, 'artifacts', 'AccessControl.json'), 'utf8'),
      ).toContain('replaceAuditedAbi')
      expectUntouched(sentinel)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('does not let a parent-directory contract name write outside the output directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'confine-name-'))
    try {
      const repo = join(root, 'repo')
      const outDir = join(repo, 'out')
      const release = join(repo, 'releases', 'src')
      const artifactsDir = join(release, 'artifacts')
      const source = join(repo, 'payload', 'Evil.json')
      mkdirSync(artifactsDir, { recursive: true })
      mkdirSync(join(repo, 'payload'), { recursive: true })
      writeFileSync(source, attackArtifact())
      writeBundle(release, 'pragma solidity ^0.8.28;')
      const name = relative(artifactsDir, source).replace(/\.json$/, '')
      const targets = [
        join(outDir, 'abi', `${name}.json`),
        join(outDir, 'artifacts', `${name}.json`),
      ]
      for (const target of targets) {
        requireEscape(outDir, target, source)
        writeSentinel(target)
      }
      writeCatalog(repo, {
        releaseDir: 'releases/src',
        artifacts: [name],
      })

      await invoke([
        'pack',
        '--release',
        'evm/test/escape',
        '--config-root',
        repo,
        '--out-dir',
        outDir,
        '--skip-compile',
        '--skip-proof-a',
      ]).catch(() => undefined)

      for (const target of targets) {
        expectUntouched(target)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('does not let an absolute contract name write outside the output directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'confine-abs-'))
    try {
      const repo = join(root, 'repo')
      const outDir = join(repo, 'out')
      const release = join(repo, 'releases', 'src')
      const artifactsDir = join(release, 'artifacts')
      const sentinel = join(root, 'outside', 'absolute.json')
      mkdirSync(artifactsDir, { recursive: true })
      mkdirSync(join(root, 'outside'), { recursive: true })
      writeFileSync(sentinel, attackArtifact())
      writeBundle(release, 'pragma solidity ^0.8.28;')
      const name = sentinel.replace(/\.json$/, '')
      expect(isAbsolute(name)).toBe(true)
      requireEscape(outDir, sentinel)
      writeCatalog(repo, {
        releaseDir: 'releases/src',
        artifacts: [name],
      })

      await invoke([
        'pack',
        '--release',
        'evm/test/escape',
        '--config-root',
        repo,
        '--out-dir',
        outDir,
        '--skip-compile',
        '--skip-proof-a',
      ]).catch(() => undefined)

      expect(readFileSync(sentinel, 'utf8')).toBe(attackArtifact())
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('does not let a parent-directory call-surface name write outside the output directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'confine-surface-'))
    try {
      const repo = join(root, 'repo')
      const outDir = join(repo, 'out')
      const release = join(repo, 'releases', 'src')
      const sentinel = join(root, 'outside', 'surface.json')
      mkdirSync(join(release, 'artifacts'), { recursive: true })
      writeFileSync(
        join(release, 'artifacts', 'AccessControl.json'),
        attackArtifact(),
      )
      writeBundle(release, 'pragma solidity ^0.8.28;')
      const surface = relative(
        join(outDir, 'abi', 'merged'),
        sentinel.replace(/\.json$/, ''),
      )
      const target = join(outDir, 'abi', 'merged', `${surface}.json`)
      expect(resolve(target)).toBe(resolve(sentinel))
      requireEscape(outDir, sentinel)
      writeSentinel(sentinel)
      writeCatalog(repo, {
        releaseDir: 'releases/src',
        artifacts: ['AccessControl'],
        callSurfaces: [{ name: surface, mergedFrom: ['AccessControl'] }],
      })

      await invoke([
        'pack',
        '--release',
        'evm/test/escape',
        '--config-root',
        repo,
        '--out-dir',
        outDir,
        '--skip-compile',
        '--skip-proof-a',
      ]).catch(() => undefined)

      expectUntouched(sentinel)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('does not follow a link in the output directory to a file outside it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'confine-link-'))
    try {
      const repo = join(root, 'repo')
      const outDir = join(repo, 'out')
      const release = join(repo, 'releases', 'src')
      const sentinel = join(root, 'outside', 'linked.json')
      mkdirSync(join(release, 'artifacts'), { recursive: true })
      mkdirSync(join(outDir, 'abi'), { recursive: true })
      mkdirSync(join(outDir, 'artifacts'), { recursive: true })
      writeFileSync(
        join(release, 'artifacts', 'AccessControl.json'),
        attackArtifact(),
      )
      writeBundle(release, 'pragma solidity ^0.8.28;')
      writeSentinel(sentinel)
      symlinkSync(sentinel, join(outDir, 'abi', 'AccessControl.json'))
      symlinkSync(sentinel, join(outDir, 'artifacts', 'AccessControl.json'))
      writeCatalog(repo, {
        releaseDir: 'releases/src',
        artifacts: ['AccessControl'],
      })

      await invoke([
        'pack',
        '--release',
        'evm/test/escape',
        '--config-root',
        repo,
        '--out-dir',
        outDir,
        '--skip-compile',
        '--skip-proof-a',
      ]).catch(() => undefined)

      expectUntouched(sentinel)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('does not let build write a parent-directory contract name outside the output directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'confine-build-name-'))
    try {
      const repo = join(root, 'repo')
      const outDir = join(repo, 'out')
      const artifactsDir = join(repo, 'hardhat')
      mkdirSync(join(artifactsDir, 'build-info'), { recursive: true })
      mkdirSync(join(artifactsDir, 'contracts', 'AccessControl.sol'), {
        recursive: true,
      })
      writeFileSync(
        join(
          artifactsDir,
          'contracts',
          'AccessControl.sol',
          'AccessControl.json',
        ),
        attackArtifact(),
      )
      writeBundle(join(artifactsDir, 'build-info'), 'not solidity')
      const name = relative(
        join(outDir, 'artifacts'),
        join(root, 'outside', 'built.json'),
      ).replace(/\.json$/, '')
      const target = join(outDir, 'artifacts', `${name}.json`)
      requireEscape(outDir, target)
      writeSentinel(target)
      writeCatalog(repo, { artifacts: [name] })

      await invoke([
        'build',
        '--release',
        'evm/test/escape',
        '--config-root',
        repo,
        '--artifacts-dir',
        artifactsDir,
        '--out-dir',
        outDir,
      ]).catch(() => undefined)

      expectUntouched(target)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('does not replace an outside file when build recompiles and the bytecode does not match', async () => {
    const root = mkdtempSync(join(tmpdir(), 'confine-build-surface-'))
    try {
      const repo = join(root, 'repo')
      const outDir = join(repo, 'out')
      const artifactsDir = join(repo, 'hardhat')
      const sentinel = join(root, 'outside', 'built-surface.json')
      mkdirSync(join(artifactsDir, 'build-info'), { recursive: true })
      mkdirSync(join(artifactsDir, 'contracts', 'AccessControl.sol'), {
        recursive: true,
      })
      writeFileSync(
        join(
          artifactsDir,
          'contracts',
          'AccessControl.sol',
          'AccessControl.json',
        ),
        attackArtifact(),
      )
      writeBundle(join(artifactsDir, 'build-info'), SAFE_SOURCE)
      const surface = relative(
        join(outDir, 'abi', 'merged'),
        sentinel.replace(/\.json$/, ''),
      )
      const target = join(outDir, 'abi', 'merged', `${surface}.json`)
      expect(resolve(target)).toBe(resolve(sentinel))
      requireEscape(outDir, sentinel)
      writeSentinel(sentinel)
      writeCatalog(repo, {
        artifacts: ['AccessControl'],
        callSurfaces: [{ name: surface, mergedFrom: ['AccessControl'] }],
      })

      await invoke([
        'build',
        '--release',
        'evm/test/escape',
        '--config-root',
        repo,
        '--artifacts-dir',
        artifactsDir,
        '--out-dir',
        outDir,
      ]).catch(() => undefined)

      expectUntouched(sentinel)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('does not write through a link before the recompile result is known', async () => {
    const root = mkdtempSync(join(tmpdir(), 'confine-build-link-'))
    try {
      const repo = join(root, 'repo')
      const outDir = join(repo, 'out')
      const artifactsDir = join(repo, 'hardhat')
      const linkedDir = join(root, 'outside', 'linked-artifacts')
      const sentinel = join(linkedDir, 'AccessControl.json')
      mkdirSync(join(artifactsDir, 'build-info'), { recursive: true })
      mkdirSync(join(artifactsDir, 'contracts', 'AccessControl.sol'), {
        recursive: true,
      })
      writeFileSync(
        join(
          artifactsDir,
          'contracts',
          'AccessControl.sol',
          'AccessControl.json',
        ),
        attackArtifact(),
      )
      writeBundle(join(artifactsDir, 'build-info'), 'not solidity')
      mkdirSync(outDir, { recursive: true })
      mkdirSync(linkedDir, { recursive: true })
      writeFileSync(sentinel, ORIGINAL)
      symlinkSync(linkedDir, join(outDir, 'artifacts'))
      requireEscape(outDir, sentinel)
      writeCatalog(repo, { artifacts: ['AccessControl'] })

      await invoke([
        'build',
        '--release',
        'evm/test/escape',
        '--config-root',
        repo,
        '--artifacts-dir',
        artifactsDir,
        '--out-dir',
        outDir,
      ]).catch(() => undefined)

      expectUntouched(sentinel)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('does not let a catalog path write ABI files outside the config root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'confine-abi-'))
    try {
      const repo = join(root, 'repo')
      const release = join(repo, 'releases', 'src')
      const docsSentinel = join(root, 'outside', 'docs.json')
      const vendorSentinel = join(root, 'outside', 'vendor.json')
      mkdirSync(join(release, 'artifacts'), { recursive: true })
      writeFileSync(
        join(release, 'artifacts', 'AccessControl.json'),
        attackArtifact(),
      )
      const docsFile = relative(join(repo, 'docs'), docsSentinel)
      const vendorFile = relative(join(repo, 'vendor'), vendorSentinel)
      expect(resolve(join(repo, join('docs', docsFile)))).toBe(
        resolve(docsSentinel),
      )
      expect(resolve(join(repo, join('vendor', vendorFile)))).toBe(
        resolve(vendorSentinel),
      )
      requireEscape(repo, docsSentinel)
      requireEscape(repo, vendorSentinel)
      writeSentinel(docsSentinel)
      writeSentinel(vendorSentinel)
      writeCatalog(repo, {
        releaseDir: 'releases/src',
        docsDir: 'docs',
        vendorDir: 'vendor',
        artifacts: ['AccessControl'],
        vendorCopies: [
          {
            source: 'AccessControl',
            vendorFile,
            docsFile,
            merged: false,
          },
        ],
      })

      await invoke([
        'generate-abis',
        '--release',
        'evm/test/escape',
        '--config-root',
        repo,
        '--write',
      ]).catch(() => undefined)

      expectUntouched(docsSentinel)
      expectUntouched(vendorSentinel)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
