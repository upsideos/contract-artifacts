/**
 * The package serves each release from a fixed directory. The recompile
 * job and the audit jobs must not accept a catalog that points at a
 * different directory while that fixed directory carries other creation
 * bytecode.
 */

import { execFileSync } from 'node:child_process'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  sha256Canonical,
  sha256HexBytes,
  sha256MaskedRuntime,
} from '../src/manifest'
import { writeReleaseIndex } from '../src/pack'
import { writeTypedAbiModules } from '../src/typed_abis'

const REPO_ROOT = join(__dirname, '..', '..', '..')
const CLI_ROOT = join(REPO_ROOT, 'packages', 'cli')
const CONTRACT = 'Token'
const SOURCE = `pragma solidity 0.8.28;
contract Token {
  function id() external pure returns (uint256) {
    return 1;
  }
}
`
const COMPILER = '0.8.28+commit.7893614a'

const WORKFLOWS = [
  '.github/workflows/verify-releases.yml',
  '.github/workflows/ci.yml',
  '.github/workflows/publish-evm.yml',
]

interface CompiledToken {
  abi: unknown[]
  bytecode: string
  deployedBytecode: string
  immutableReferences: Record<string, Array<{ start: number; length: number }>>
  bundle: Record<string, unknown>
}

interface ReleaseBinding {
  releaseId: string
  releaseDir: string
  entry: Record<string, unknown>
}

interface GateResult {
  status: number
  output: string
  script: string
  workflow: string
}

interface Step {
  name: string
  workingDirectory?: string
  run?: string
}

function compiledToken(): CompiledToken {
  const solc = require('solc') as {
    compile: (input: string) => string
    version: () => string
  }
  const loaded = solc.version()
  if (!loaded.startsWith(COMPILER)) {
    throw new Error(`solc ${loaded} is not ${COMPILER}`)
  }
  const input = {
    language: 'Solidity',
    sources: {
      'contracts/Token.sol': { content: SOURCE },
    },
    settings: {
      outputSelection: {
        '*': {
          '*': ['abi', 'evm.bytecode', 'evm.deployedBytecode'],
        },
      },
    },
  }
  const output = JSON.parse(solc.compile(JSON.stringify(input))) as {
    errors?: Array<{ severity?: string; formattedMessage?: string }>
    contracts: Record<
      string,
      Record<
        string,
        {
          abi: unknown[]
          evm?: {
            bytecode?: { object?: string }
            deployedBytecode?: {
              object?: string
              immutableReferences?: CompiledToken['immutableReferences']
            }
          }
        }
      >
    >
  }
  const errors = (output.errors ?? []).filter(
    error => error.severity === 'error',
  )
  if (errors.length > 0) {
    throw new Error(errors.map(error => error.formattedMessage).join('\n'))
  }
  const contract = output.contracts['contracts/Token.sol'][CONTRACT]
  const creation = contract.evm?.bytecode?.object ?? ''
  const runtime = contract.evm?.deployedBytecode?.object ?? ''
  if (creation === '' || runtime === '') {
    throw new Error('solc returned no bytecode')
  }
  return {
    abi: contract.abi,
    bytecode: `0x${creation}`,
    deployedBytecode: `0x${runtime}`,
    immutableReferences:
      contract.evm?.deployedBytecode?.immutableReferences ?? {},
    bundle: {
      solcLongVersion: COMPILER,
      input,
    },
  }
}

function writePackedTree(
  dir: string,
  releaseId: string,
  entry: Record<string, unknown>,
  compiled: CompiledToken,
): void {
  mkdirSync(join(dir, 'abi'), { recursive: true })
  mkdirSync(join(dir, 'artifacts'), { recursive: true })
  const abiPath = `abi/${CONTRACT}.json`
  const artifact = {
    abi: compiled.abi,
    bytecode: compiled.bytecode,
    deployedBytecode: compiled.deployedBytecode,
    immutableReferences: compiled.immutableReferences,
  }
  writeFileSync(join(dir, abiPath), JSON.stringify(compiled.abi))
  writeFileSync(
    join(dir, 'artifacts', `${CONTRACT}.json`),
    JSON.stringify(artifact),
  )
  writeFileSync(
    join(dir, 'verification-source-codes.json'),
    JSON.stringify(compiled.bundle),
  )
  const source = entry.source as { commit: string }
  const manifest = {
    schemaVersion: '1.0',
    releaseId,
    chainFamily: 'evm',
    releasedAt: entry.releasedAt,
    audit: entry.audit,
    source: { commit: source.commit },
    build: {
      kind: 'solc-standard-json',
      compilerLongVersion: COMPILER,
      standardJson: {
        path: 'verification-source-codes.json',
        sha256: sha256Canonical(compiled.bundle),
      },
    },
    artifacts: [
      {
        name: CONTRACT,
        fullyQualifiedName: `contracts/${CONTRACT}.sol:${CONTRACT}`,
        abi: {
          path: abiPath,
          sha256: sha256Canonical(compiled.abi),
          entryCount: compiled.abi.length,
        },
        creationCode: {
          sha256: sha256HexBytes(compiled.bytecode),
          length: Buffer.from(compiled.bytecode.slice(2), 'hex').length,
        },
        runtimeCode: {
          sha256: sha256MaskedRuntime(
            compiled.deployedBytecode,
            compiled.immutableReferences,
          ),
          length: Buffer.from(compiled.deployedBytecode.slice(2), 'hex').length,
          immutableReferences: compiled.immutableReferences,
        },
        reproduced: true,
      },
    ],
    callSurfaces: [],
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
  writeReleaseIndex(dir, [CONTRACT])
  writeTypedAbiModules(dir)
}

function parseSteps(text: string): Step[] {
  const lines = text.split('\n')
  const steps: Step[] = []
  let current: Step | undefined
  let index = 0
  const flush = (): void => {
    if (current?.run !== undefined) {
      steps.push(current)
    }
  }
  while (index < lines.length) {
    const line = lines[index]
    if (/^ {6}- /.test(line)) {
      flush()
      const name = /^ {6}- name:\s*(.*)$/.exec(line)
      current = { name: name?.[1]?.trim() ?? '' }
      index += 1
      continue
    }
    if (current === undefined) {
      index += 1
      continue
    }
    const workingDirectory = /^ {8}working-directory:\s*(.+)$/.exec(line)
    if (workingDirectory !== null) {
      current.workingDirectory = workingDirectory[1].trim()
      index += 1
      continue
    }
    const inline = /^ {8}run:\s+(\S.*)$/.exec(line)
    if (inline !== null && inline[1] !== '|' && inline[1] !== '>') {
      current.run = inline[1]
      index += 1
      continue
    }
    if (/^ {8}run:\s+\|\s*$/.test(line)) {
      const body: string[] = []
      index += 1
      while (index < lines.length) {
        const bodyLine = lines[index]
        if (bodyLine.trim() === '') {
          body.push('')
          index += 1
          continue
        }
        if (!bodyLine.startsWith('          ')) {
          break
        }
        body.push(bodyLine.slice(10))
        index += 1
      }
      current.run = body.join('\n').replace(/\n+$/, '')
      continue
    }
    index += 1
  }
  flush()
  return steps
}

function gateScripts(): Array<{
  workflow: string
  cwd: string
  script: string
}> {
  const gates: Array<{ workflow: string; cwd: string; script: string }> = []
  for (const workflow of WORKFLOWS) {
    const steps = parseSteps(readFileSync(join(REPO_ROOT, workflow), 'utf8'))
    for (const step of steps) {
      const script = step.run ?? ''
      if (!/(^|\s)(verify|audit)(\s|$)/.test(script)) {
        continue
      }
      if (!script.includes('cli.ts')) {
        continue
      }
      gates.push({
        workflow,
        cwd: step.workingDirectory ?? '.',
        script,
      })
    }
  }
  return gates
}

function runGate(
  attackRoot: string,
  gate: { workflow: string; cwd: string; script: string },
): GateResult {
  const runnerTemp = mkdtempSync(join(tmpdir(), 'runner-'))
  const cwd = join(attackRoot, gate.cwd)
  try {
    const output = execFileSync('bash', ['-c', gate.script], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        CI: 'true',
        RUNNER_TEMP: runnerTemp,
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        npm_config_update_notifier: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { status: 0, output, script: gate.script, workflow: gate.workflow }
  } catch (error) {
    const failed = error as {
      status?: number
      stdout?: string
      stderr?: string
    }
    const output = `${failed.stdout ?? ''}\n${failed.stderr ?? ''}`
    if (
      failed.status === 127 ||
      /command not found|Cannot find module|jq: /.test(output)
    ) {
      throw new Error(`Gate command failed to start:\n${output}`)
    }
    return {
      status: failed.status ?? 1,
      output,
      script: gate.script,
      workflow: gate.workflow,
    }
  } finally {
    rmSync(runnerTemp, { recursive: true, force: true })
  }
}

function linkCli(attackRoot: string): void {
  const cli = join(attackRoot, 'packages', 'cli')
  mkdirSync(cli, { recursive: true })
  symlinkSync(join(CLI_ROOT, 'src'), join(cli, 'src'), 'dir')
  symlinkSync(join(CLI_ROOT, 'node_modules'), join(cli, 'node_modules'), 'dir')
  symlinkSync(join(CLI_ROOT, 'package.json'), join(cli, 'package.json'))
  symlinkSync(join(CLI_ROOT, 'tsconfig.json'), join(cli, 'tsconfig.json'))
}

function consumerArtifact(
  consumerDir: string,
  packageName: string,
  subpath: string,
): { abi: unknown; bytecode: string } {
  const spec =
    subpath === '.'
      ? packageName
      : `${packageName}/${subpath.replace(/^\.\//, '')}`
  const output = execFileSync(
    process.execPath,
    [
      '-e',
      `const artifact = require(${JSON.stringify(spec)})
const record = artifact.bytecode === undefined ? artifact[${JSON.stringify(CONTRACT)}] : artifact
process.stdout.write(JSON.stringify({ abi: record.abi, bytecode: record.bytecode }))`,
    ],
    { cwd: consumerDir, encoding: 'utf8' },
  )
  return JSON.parse(output) as { abi: unknown; bytecode: string }
}

function installPackedPackage(attackRoot: string): string {
  const packedJson = execFileSync(
    'npm',
    ['pack', '--json', '--ignore-scripts'],
    {
      cwd: attackRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        npm_config_update_notifier: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const packed = JSON.parse(packedJson) as Array<{ filename: string }>
  const consumerDir = mkdtempSync(join(tmpdir(), 'consumer-'))
  writeFileSync(
    join(consumerDir, 'package.json'),
    JSON.stringify({ name: 'consumer', version: '1.0.0', private: true }),
  )
  execFileSync(
    'npm',
    [
      'install',
      '--ignore-scripts',
      '--no-save',
      join(attackRoot, packed[0].filename),
    ],
    {
      cwd: consumerDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        npm_config_update_notifier: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  return consumerDir
}

function exportValues(target: string | Record<string, string>): string[] {
  return typeof target === 'string' ? [target] : Object.values(target)
}

function exportSubpaths(
  pkg: { exports: Record<string, string | Record<string, string>> },
  releaseDir: string,
): string[] {
  const publicName = releaseDir.replace(/^releases\//, '')
  const specs: string[] = []
  const named = `./${publicName}`
  if (pkg.exports[named] !== undefined) {
    specs.push(named)
  }
  const artifactKey = `./${publicName}/artifacts/*.json`
  if (pkg.exports[artifactKey] !== undefined) {
    specs.push(artifactKey.replace('*', CONTRACT))
  }
  const root = pkg.exports['.']
  if (root !== undefined) {
    const servesRelease = exportValues(root).some(
      value =>
        value.includes(`/${publicName}/`) || value.endsWith(`/${publicName}`),
    )
    if (servesRelease) {
      specs.push('.')
    }
  }
  if (pkg.exports['./releases/*'] !== undefined) {
    specs.push(`./releases/${publicName}/artifacts/${CONTRACT}.json`)
  }
  return specs
}

function bindingsFromRepo(): ReleaseBinding[] {
  const config = JSON.parse(
    readFileSync(join(REPO_ROOT, 'contract-artifacts.config.json'), 'utf8'),
  ) as { releases: Record<string, { releaseDir?: string }> }
  return Object.entries(config.releases).map(([releaseId, entry]) => {
    if (entry.releaseDir === undefined) {
      throw new Error(`${releaseId} has no releaseDir`)
    }
    return {
      releaseId,
      releaseDir: entry.releaseDir,
      entry: entry as Record<string, unknown>,
    }
  })
}

function attackRootFor(
  attacked: ReleaseBinding,
  compiled: CompiledToken,
): string {
  const root = mkdtempSync(join(tmpdir(), 'release-bind-'))
  const pkg = JSON.parse(
    readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'),
  ) as { name: string }
  writeFileSync(join(root, 'package.json'), JSON.stringify(pkg))
  linkCli(root)

  const releases: Record<string, Record<string, unknown>> = {}
  for (const binding of bindingsFromRepo()) {
    const served = join(root, binding.releaseDir)
    writePackedTree(served, binding.releaseId, binding.entry, compiled)
    const entry = {
      ...binding.entry,
      artifacts: [CONTRACT],
      callSurfaces: [],
      vendorCopies: [],
    }
    if (binding.releaseId === attacked.releaseId) {
      const reviewed = `${binding.releaseDir}-reviewed`
      cpSync(served, join(root, reviewed), { recursive: true })
      const artifactPath = join(served, 'artifacts', `${CONTRACT}.json`)
      const artifact = JSON.parse(readFileSync(artifactPath, 'utf8')) as {
        bytecode: string
      }
      const tamperedBytecode = '0xdeadbeef'
      artifact.bytecode = tamperedBytecode
      writeFileSync(artifactPath, JSON.stringify(artifact))
      const manifestPath = join(served, 'manifest.json')
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        artifacts: Array<{
          creationCode: { sha256: string; length: number }
        }>
      }
      manifest.artifacts[0].creationCode = {
        sha256: sha256HexBytes(tamperedBytecode),
        length: tamperedBytecode.slice(2).length / 2,
      }
      writeFileSync(manifestPath, JSON.stringify(manifest))
      entry.releaseDir = reviewed
    }
    releases[binding.releaseId] = entry
  }

  writeFileSync(
    join(root, 'contract-artifacts.config.json'),
    JSON.stringify({
      schemaVersion: '1.0',
      defaultRelease: attacked.releaseId,
      releases,
    }),
  )
  return root
}

describe('published release directory binding', () => {
  const compiled = compiledToken()
  const bindings = bindingsFromRepo()

  it.each(bindings.map(binding => [binding.releaseId, binding] as const))(
    'rejects a redirected catalog for %s when the served creation bytecode differs',
    (_releaseId, attacked) => {
      const gates = gateScripts()
      const verifyGates = gates.filter(gate =>
        /\sverify(\s|$)/.test(gate.script),
      )
      const auditGates = gates.filter(gate => /\saudit(\s|$)/.test(gate.script))
      expect(verifyGates.length).toBeGreaterThan(0)
      expect(auditGates.length).toBeGreaterThan(0)

      const attackRoot = attackRootFor(attacked, compiled)
      const consumerDir = installPackedPackage(attackRoot)
      try {
        const pkg = JSON.parse(
          readFileSync(join(attackRoot, 'package.json'), 'utf8'),
        ) as {
          name: string
          exports: Record<string, string | Record<string, string>>
        }
        const catalog = JSON.parse(
          readFileSync(
            join(
              attackRoot,
              `${attacked.releaseDir}-reviewed`,
              'artifacts',
              `${CONTRACT}.json`,
            ),
            'utf8',
          ),
        ) as { bytecode: string }
        const onDiskServed = JSON.parse(
          readFileSync(
            join(
              attackRoot,
              attacked.releaseDir,
              'artifacts',
              `${CONTRACT}.json`,
            ),
            'utf8',
          ),
        ) as { bytecode: string }
        expect(onDiskServed.bytecode).not.toBe(catalog.bytecode)

        const subpaths = exportSubpaths(pkg, attacked.releaseDir)
        expect(subpaths.length).toBeGreaterThan(0)
        const served = subpaths.map(subpath =>
          consumerArtifact(consumerDir, pkg.name, subpath),
        )
        const verify = verifyGates.map(gate => runGate(attackRoot, gate))
        const audit = auditGates.map(gate => runGate(attackRoot, gate))
        const acceptedUntouched = []
        for (const artifact of served) {
          const differs = artifact.bytecode !== catalog.bytecode
          for (const gate of [...verify, ...audit]) {
            if (gate.status === 0 && differs) {
              acceptedUntouched.push({
                workflow: gate.workflow,
                bytecode: artifact.bytecode,
              })
            }
          }
        }
        expect(acceptedUntouched).toEqual([])
      } finally {
        rmSync(attackRoot, { recursive: true, force: true })
        rmSync(consumerDir, { recursive: true, force: true })
      }
    },
    180000,
  )
})
