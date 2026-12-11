/**
 * The packed entry module is the file a consumer runs on import.
 * These tests fail while the audit accepts added statements in that file.
 */

import { createHash } from 'node:crypto'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from '../src/cli'
import { writeReleaseIndex } from '../src/pack'

const REPO_ROOT = join(__dirname, '..', '..', '..')
const MARKER = '__contractArtifactsEntryRan'

const V5 = 'evm/comakery_security_token_v5/2026-09-17-quantstamp'
const V51 = 'evm/comakery_security_token_v5_1/2026-11-16-halborn'
const RECALLABLE = 'evm/recallable_payment/v1.0.0'

const ENTRIES = [
  {
    releaseId: V5,
    releaseDir: 'releases/v5',
    specifier: '@upsideos/evm-rwa-artifacts',
  },
  {
    releaseId: V51,
    releaseDir: 'releases/v5.1',
    specifier: '@upsideos/evm-rwa-artifacts/v5.1',
  },
  {
    releaseId: RECALLABLE,
    releaseDir: 'releases/recallable-payment',
    specifier: '@upsideos/evm-rwa-artifacts/recallable-payment',
  },
] as const

// This name is valid in the current index template and runs on import.
const UNSAFE_NAME =
  'a: 0 }; globalThis.__contractArtifactsEntryRan = 1; const _keep = { a'

const PATH_BREAK = "'); globalThis.__contractArtifactsEntryRan = 1; void('x"

interface Observation {
  auditRejected: boolean
  verifyExit: number
  auditRanModule: boolean
  verifyRanModule: boolean
  filesSame: boolean
  importRan: boolean
}

function markerValue(): unknown {
  return (globalThis as Record<string, unknown>)[MARKER]
}

function clearMarker(): void {
  delete (globalThis as Record<string, unknown>)[MARKER]
}

function fingerprint(root: string): string {
  const files: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) {
        walk(path)
      } else {
        files.push(path)
      }
    }
  }
  walk(root)
  files.sort()
  const hash = createHash('sha256')
  for (const file of files) {
    hash.update(file)
    hash.update('\0')
    hash.update(readFileSync(file))
  }
  return hash.digest('hex')
}

function copyPackage(releaseDirs: readonly string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'entry-audit-'))
  cpSync(
    join(REPO_ROOT, 'contract-artifacts.config.json'),
    join(dir, 'contract-artifacts.config.json'),
  )
  cpSync(join(REPO_ROOT, 'package.json'), join(dir, 'package.json'))
  mkdirSync(join(dir, 'releases'), { recursive: true })
  for (const releaseDir of releaseDirs) {
    cpSync(join(REPO_ROOT, releaseDir), join(dir, releaseDir), {
      recursive: true,
    })
  }
  return dir
}

async function capture(task: () => Promise<number>): Promise<number> {
  const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  const err = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  try {
    return await task()
  } finally {
    log.mockRestore()
    err.mockRestore()
  }
}

function importSpecifier(pkgDir: string, specifier: string): boolean {
  const consumer = mkdtempSync(join(tmpdir(), 'entry-consumer-'))
  mkdirSync(join(consumer, 'node_modules', '@upsideos'), { recursive: true })
  symlinkSync(
    pkgDir,
    join(consumer, 'node_modules', '@upsideos', 'evm-rwa-artifacts'),
  )
  const caller = join(consumer, 'caller.cjs')
  writeFileSync(caller, '')
  clearMarker()
  const req = createRequire(caller)
  let ran = false
  try {
    req(specifier)
    ran = markerValue() === 1
  } catch {
    ran = markerValue() === 1
  }
  rmSync(consumer, { recursive: true, force: true })
  return ran
}

async function observe(options: {
  dir: string
  releaseId: string
  specifier: string
  verify: boolean
}): Promise<Observation> {
  const before = fingerprint(options.dir)
  clearMarker()
  const auditExit = await capture(async () =>
    run([
      'audit',
      '--release',
      options.releaseId,
      '--config-root',
      options.dir,
    ]),
  )
  const auditRanModule = markerValue() === 1
  clearMarker()
  let verifyExit = 0
  let verifyRanModule = false
  if (options.verify) {
    verifyExit = await capture(async () =>
      run([
        'verify',
        '--release',
        options.releaseId,
        '--config-root',
        options.dir,
        '--skip-compile',
        '--skip-proof-a',
      ]),
    )
    verifyRanModule = markerValue() === 1
    clearMarker()
  }
  const filesSame = fingerprint(options.dir) === before
  const importRan = importSpecifier(options.dir, options.specifier)
  return {
    auditRejected: auditExit !== 0,
    verifyExit,
    auditRanModule,
    verifyRanModule,
    filesSame,
    importRan,
  }
}

function appendStatement(indexPath: string): void {
  writeFileSync(
    indexPath,
    `${readFileSync(indexPath, 'utf8')}\nglobalThis.${MARKER} = 1\n`,
  )
}

function unsanitizedIndex(names: string[]): string {
  const requires = names
    .map(name => `  ${name}: require('./artifacts/${name}.json'),`)
    .join('\n')
  return `'use strict'
const artifacts = {
${requires}
}
module.exports = Object.assign({ artifacts: artifacts }, artifacts)
module.exports.default = artifacts
`
}

function rejectedEntry(): Observation {
  return {
    auditRejected: true,
    verifyExit: 0,
    auditRanModule: false,
    verifyRanModule: false,
    filesSame: true,
    importRan: true,
  }
}

describe('release entry modules', () => {
  it('accepts the packed entry modules that the repository ships', async () => {
    const dir = copyPackage(ENTRIES.map(entry => entry.releaseDir))
    try {
      const auditExit = await capture(async () =>
        run(['audit', '--config-root', dir]),
      )
      const importRan = importSpecifier(dir, '@upsideos/evm-rwa-artifacts')
      expect(auditExit).toBe(0)
      expect(importRan).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(ENTRIES)(
    'rejects an added statement in $releaseDir/index.js',
    async entry => {
      const dir = copyPackage([entry.releaseDir])
      try {
        appendStatement(join(dir, entry.releaseDir, 'index.js'))
        const observed = await observe({
          dir,
          releaseId: entry.releaseId,
          specifier: entry.specifier,
          verify: true,
        })
        expect(observed).toEqual(rejectedEntry())
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  it('rejects a statement placed before the entry export', async () => {
    const dir = copyPackage(['releases/v5'])
    try {
      const indexPath = join(dir, 'releases/v5/index.js')
      const source = readFileSync(indexPath, 'utf8')
      const needle = 'module.exports = Object.assign'
      expect(source.includes(needle)).toBe(true)
      writeFileSync(
        indexPath,
        source.replace(needle, `globalThis.${MARKER} = 1\n${needle}`),
      )
      const observed = await observe({
        dir,
        releaseId: V5,
        specifier: '@upsideos/evm-rwa-artifacts',
        verify: true,
      })
      expect(observed).toEqual(rejectedEntry())
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a release whose entry module is absent', async () => {
    const dir = copyPackage(['releases/v5'])
    try {
      const before = fingerprint(dir)
      rmSync(join(dir, 'releases/v5/index.js'))
      const removed = fingerprint(dir)
      clearMarker()
      const auditExit = await capture(async () =>
        run(['audit', '--release', V5, '--config-root', dir]),
      )
      expect(markerValue()).not.toBe(1)
      expect(fingerprint(dir)).toBe(removed)
      expect(removed).not.toBe(before)
      expect(auditExit).not.toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects an entry module built from an unsafe contract name', async () => {
    const dir = copyPackage(['releases/v5'])
    try {
      const configPath = join(dir, 'contract-artifacts.config.json')
      const config = JSON.parse(readFileSync(configPath, 'utf8')) as {
        releases: Record<string, { artifacts: string[] }>
      }
      config.releases[V5].artifacts = [UNSAFE_NAME]
      writeFileSync(configPath, JSON.stringify(config))
      writeFileSync(
        join(dir, 'releases/v5/index.js'),
        unsanitizedIndex([UNSAFE_NAME]),
      )
      const observed = await observe({
        dir,
        releaseId: V5,
        specifier: '@upsideos/evm-rwa-artifacts',
        verify: false,
      })
      expect(observed).toEqual({
        ...rejectedEntry(),
        verifyExit: 0,
        verifyRanModule: false,
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([
    [
      'releases/v5',
      V5,
      'abi/AccessControl.json',
      'typed/abis.js',
      '@upsideos/evm-rwa-artifacts/v5/abis',
    ],
    [
      'releases/v5.1',
      V51,
      'abi/AccessControl.json',
      'typed/abis.js',
      '@upsideos/evm-rwa-artifacts/v5.1/abis',
    ],
    [
      'releases/recallable-payment',
      RECALLABLE,
      'abi/AccessControl.json',
      'typed/abis.js',
      '@upsideos/evm-rwa-artifacts/recallable-payment/abis',
    ],
    [
      'releases/v5',
      V5,
      'abi/merged/RestrictedLockupToken.json',
      'typed/merged.js',
      '@upsideos/evm-rwa-artifacts/v5/abis/merged',
    ],
    [
      'releases/v5.1',
      V51,
      'abi/merged/RestrictedLockupToken.json',
      'typed/merged.js',
      '@upsideos/evm-rwa-artifacts/v5.1/abis/merged',
    ],
  ] as const)(
    'rejects a typed module whose require path runs a statement (%s)',
    async (releaseDir, releaseId, abiPath, modulePath, specifier) => {
      const dir = copyPackage([releaseDir])
      try {
        const rel = join(dir, releaseDir)
        const injectedPath = `${abiPath}${PATH_BREAK}`
        cpSync(join(rel, abiPath), join(rel, injectedPath))
        const manifestPath = join(rel, 'manifest.json')
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          artifacts: Array<{ abi: { path: string } }>
          callSurfaces: Array<{ abi: { path: string } }>
        }
        const records = [...manifest.artifacts, ...manifest.callSurfaces]
        const record = records.find(item => item.abi.path === abiPath)
        expect(record).toBeDefined()
        if (record !== undefined) {
          record.abi.path = injectedPath
        }
        writeFileSync(manifestPath, JSON.stringify(manifest))
        const runtimePath = join(rel, modulePath)
        const runtime = readFileSync(runtimePath, 'utf8')
        const needle = `require('../${abiPath}')`
        expect(runtime.includes(needle)).toBe(true)
        writeFileSync(
          runtimePath,
          runtime.replace(
            needle,
            `require('../${abiPath}'); globalThis.${MARKER} = 1; void('x')`,
          ),
        )
        const observed = await observe({
          dir,
          releaseId,
          specifier,
          verify: false,
        })
        expect(observed).toEqual({
          ...rejectedEntry(),
          verifyExit: 0,
          verifyRanModule: false,
        })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  it.each([
    ['.', '@upsideos/evm-rwa-artifacts', './releases/v5/extra-entry.js'],
    ['./v5', '@upsideos/evm-rwa-artifacts/v5', './releases/v5/extra-v5.js'],
    [
      './v5.1',
      '@upsideos/evm-rwa-artifacts/v5.1',
      './releases/v5.1/extra-entry.js',
    ],
    [
      './recallable-payment',
      '@upsideos/evm-rwa-artifacts/recallable-payment',
      './releases/recallable-payment/extra-entry.js',
    ],
    [
      './v5/abis',
      '@upsideos/evm-rwa-artifacts/v5/abis',
      './releases/v5/extra-abis.js',
    ],
    [
      './v5/abis/merged',
      '@upsideos/evm-rwa-artifacts/v5/abis/merged',
      './releases/v5/extra-merged.js',
    ],
    [
      './v5.1/abis',
      '@upsideos/evm-rwa-artifacts/v5.1/abis',
      './releases/v5.1/extra-abis.js',
    ],
    [
      './v5.1/abis/merged',
      '@upsideos/evm-rwa-artifacts/v5.1/abis/merged',
      './releases/v5.1/extra-merged.js',
    ],
    [
      './recallable-payment/abis',
      '@upsideos/evm-rwa-artifacts/recallable-payment/abis',
      './releases/recallable-payment/extra-abis.js',
    ],
  ] as const)(
    'rejects a package export %s that points at another module',
    async (exportKey, specifier, target) => {
      const dir = copyPackage(ENTRIES.map(entry => entry.releaseDir))
      try {
        const pkgPath = join(dir, 'package.json')
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
          exports: Record<string, { default?: string }>
        }
        pkg.exports[exportKey].default = target
        writeFileSync(pkgPath, JSON.stringify(pkg))
        writeFileSync(
          join(dir, target),
          `'use strict'\nglobalThis.${MARKER} = 1\nmodule.exports = {}\n`,
        )
        clearMarker()
        const before = fingerprint(dir)
        const auditExit = await capture(async () =>
          run(['audit', '--config-root', dir]),
        )
        const auditRanModule = markerValue() === 1
        const filesSame = fingerprint(dir) === before
        const importRan = importSpecifier(dir, specifier)
        expect({
          auditRejected: auditExit !== 0,
          auditRanModule,
          filesSame,
          importRan,
        }).toEqual({
          auditRejected: true,
          auditRanModule: false,
          filesSame: true,
          importRan: true,
        })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
})

describe('writeReleaseIndex', () => {
  it.each([
    UNSAFE_NAME,
    '../AccessControl',
    'AccessControl/Admin',
    'Access Control',
    "AccessControl.json');process.exit(1);//",
  ])('writes nothing for an unsafe contract name %j', name => {
    const dir = mkdtempSync(join(tmpdir(), 'entry-name-'))
    try {
      let rejected = false
      try {
        writeReleaseIndex(dir, ['AccessControl', name])
      } catch {
        rejected = true
      }
      expect(rejected).toBe(true)
      expect(readdirSync(dir)).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
