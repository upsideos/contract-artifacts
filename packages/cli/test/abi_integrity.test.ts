/**
 * The recompile check and the audit must reject a packed ABI that
 * differs from the compiler ABI.
 *
 * A swap of the two address inputs of transferFrom keeps the selector
 * transferFrom(address,address,uint256). The contract still reads the
 * first word as the sender. These tests fail until both checks compare
 * the compiler ABI with the packed ABI.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mergeAbis, type AbiEntry } from '../src/abi_merge'
import { compareArtifact, loadSolc, setSolcForTests } from '../src/adapters/evm'
import type { ArtifactInput } from '../src/adapters/types'
import { auditRelease } from '../src/audit'
import { run } from '../src/cli'
import {
  extractMetadataHash,
  hexToBytes,
  sha256Canonical,
  sha256HexBytes,
  sha256MaskedRuntime,
} from '../src/manifest'
import { writeTypedAbiModules } from '../src/typed_abis'

const RELEASE_ID = 'evm/test/abi-integrity'
const COMMIT = 'be62b59af6d8d4b476b93275c4a0d0c99ea731a8'
const RELEASED_AT = '2026-11-16'

const TRANSFER_SOURCE = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

contract Transfer {
    event Moved(address indexed from, address indexed to, uint256 amount);

    function transferFrom(address from_, address to_, uint256 amount_) external {
        emit Moved(from_, to_, amount_);
    }
}
`

const VAULT_SOURCE = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

contract Vault {
    function ping() external pure returns (uint256) {
        return 1;
    }
}
`

interface AbiInput {
  name?: string
  type?: string
}

interface AbiItem {
  type?: string
  name?: string
  inputs?: AbiInput[]
}

interface CompiledContract {
  name: string
  abi: AbiItem[]
  creation: string
  runtime: string
  methodIdentifiers: Record<string, string>
}

interface CompiledRelease {
  solcLongVersion: string
  standardJson: Record<string, unknown>
  contracts: CompiledContract[]
}

function toHex(object: string): string {
  return object.startsWith('0x') ? object : `0x${object}`
}

function swapTransferFromAddresses(abi: AbiItem[]): AbiItem[] {
  const copy = JSON.parse(JSON.stringify(abi)) as AbiItem[]
  const item = copy.find(
    entry => entry.type === 'function' && entry.name === 'transferFrom',
  )
  if (item?.inputs === undefined || item.inputs.length < 3) {
    throw new Error('compiler ABI has no transferFrom(address,address,uint256)')
  }
  const [from, to, amount] = item.inputs
  if (
    from.type !== 'address' ||
    to.type !== 'address' ||
    amount.type !== 'uint256'
  ) {
    throw new Error('transferFrom inputs are not address, address, uint256')
  }
  item.inputs = [to, from, amount]
  return copy
}

function relativeFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) {
        walk(path)
        continue
      }
      out.push(path.slice(root.length + 1))
    }
  }
  walk(root)
  out.sort()
  return out
}

async function compileRelease(): Promise<CompiledRelease> {
  setSolcForTests(undefined)
  const solc = await loadSolc()
  if (solc.version === undefined) {
    throw new Error('loaded solc does not report a version')
  }
  const loaded = solc.version()
  const standardJson = {
    language: 'Solidity',
    sources: {
      'contracts/Transfer.sol': { content: TRANSFER_SOURCE },
      'contracts/Vault.sol': { content: VAULT_SOURCE },
    },
    settings: {
      outputSelection: {
        '*': {
          '*': [
            'abi',
            'evm.bytecode',
            'evm.deployedBytecode',
            'evm.methodIdentifiers',
          ],
        },
      },
    },
  }
  const output = JSON.parse(solc.compile(JSON.stringify(standardJson))) as {
    errors?: Array<{ severity?: string; formattedMessage?: string }>
    contracts?: Record<
      string,
      Record<
        string,
        {
          abi?: AbiItem[]
          evm?: {
            bytecode?: { object?: string }
            deployedBytecode?: { object?: string }
            methodIdentifiers?: Record<string, string>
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
  const contracts = ['Vault', 'Transfer'].map(name => {
    const compiled = output.contracts?.[`contracts/${name}.sol`]?.[name]
    const creation = compiled?.evm?.bytecode?.object
    const runtime = compiled?.evm?.deployedBytecode?.object
    if (
      compiled?.abi === undefined ||
      creation === undefined ||
      runtime === undefined
    ) {
      throw new Error(`solc did not return bytecode and ABI for ${name}`)
    }
    return {
      name,
      abi: compiled.abi,
      creation: toHex(creation),
      runtime: toHex(runtime),
      methodIdentifiers: compiled.evm?.methodIdentifiers ?? {},
    }
  })
  return {
    solcLongVersion: loaded.replace(/\.Emscripten\..*$/, ''),
    standardJson,
    contracts,
  }
}

function writePackedRelease(
  root: string,
  compiled: CompiledRelease,
  transferAbi: AbiItem[],
): void {
  const byName = new Map(
    compiled.contracts.map(contract => [contract.name, contract]),
  )
  const vault = byName.get('Vault')
  const transfer = byName.get('Transfer')
  if (vault === undefined || transfer === undefined) {
    throw new Error('compiled release is missing Vault or Transfer')
  }
  const abis = new Map<string, AbiItem[]>([
    ['Vault', vault.abi],
    ['Transfer', transferAbi],
  ])
  const releaseDir = join(root, 'releases', 'under-test')
  mkdirSync(join(releaseDir, 'artifacts'), { recursive: true })
  mkdirSync(join(releaseDir, 'abi', 'merged'), { recursive: true })

  const bundle = {
    solcLongVersion: compiled.solcLongVersion,
    input: compiled.standardJson,
  }
  writeFileSync(
    join(releaseDir, 'verification-source-codes.json'),
    JSON.stringify(bundle),
  )

  const artifactRecords = []
  for (const contract of [vault, transfer]) {
    const abi = abis.get(contract.name) ?? contract.abi
    writeFileSync(
      join(releaseDir, 'artifacts', `${contract.name}.json`),
      JSON.stringify({
        abi,
        bytecode: contract.creation,
        deployedBytecode: contract.runtime,
        immutableReferences: {},
      }),
    )
    writeFileSync(
      join(releaseDir, 'abi', `${contract.name}.json`),
      JSON.stringify(abi),
    )
    artifactRecords.push({
      name: contract.name,
      fullyQualifiedName: `contracts/${contract.name}.sol:${contract.name}`,
      abi: {
        path: `abi/${contract.name}.json`,
        sha256: sha256Canonical(abi),
        entryCount: abi.length,
      },
      creationCode: {
        sha256: sha256HexBytes(contract.creation),
        length: hexToBytes(contract.creation).length,
      },
      runtimeCode: {
        sha256: sha256MaskedRuntime(contract.runtime, {}),
        length: hexToBytes(contract.runtime).length,
        immutableReferences: {},
      },
      metadataHash: extractMetadataHash(contract.runtime),
      reproduced: true,
    })
  }

  const merged = mergeAbis([transferAbi as AbiEntry[]])
  writeFileSync(
    join(releaseDir, 'abi', 'merged', 'Transfer.json'),
    JSON.stringify(merged),
  )

  const audit = { status: 'unaudited' as const }
  const manifest = {
    schemaVersion: '1.0' as const,
    releaseId: RELEASE_ID,
    chainFamily: 'evm' as const,
    releasedAt: RELEASED_AT,
    audit,
    source: { commit: COMMIT },
    build: {
      kind: 'solc-standard-json' as const,
      compilerLongVersion: compiled.solcLongVersion,
      standardJson: {
        path: 'verification-source-codes.json',
        sha256: sha256Canonical(bundle),
      },
    },
    artifacts: artifactRecords,
    callSurfaces: [
      {
        name: 'Transfer',
        abi: {
          path: 'abi/merged/Transfer.json',
          sha256: sha256Canonical(merged),
          entryCount: merged.length,
        },
        mergedFrom: ['Transfer'],
      },
    ],
  }
  writeFileSync(join(releaseDir, 'manifest.json'), JSON.stringify(manifest))
  writeFileSync(
    join(root, 'contract-artifacts.config.json'),
    JSON.stringify({
      schemaVersion: '1.0',
      releases: {
        [RELEASE_ID]: {
          chainFamily: 'evm',
          releasedAt: RELEASED_AT,
          releaseDir: 'releases/under-test',
          source: { commit: COMMIT },
          audit,
          artifacts: ['Vault', 'Transfer'],
          callSurfaces: [{ name: 'Transfer', mergedFrom: ['Transfer'] }],
          vendorCopies: [],
        },
      },
    }),
  )
  writeTypedAbiModules(releaseDir)
}

describe('compiler ABI integrity', () => {
  const dirs: string[] = []

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    setSolcForTests(undefined)
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  async function swappedRelease(): Promise<{
    root: string
    before: string[]
  }> {
    const compiled = await compileRelease()
    const transfer = compiled.contracts.find(
      contract => contract.name === 'Transfer',
    )
    if (transfer === undefined) {
      throw new Error('missing Transfer')
    }
    const compilerFn = transfer.abi.find(
      item => item.type === 'function' && item.name === 'transferFrom',
    )
    expect(compilerFn?.inputs?.map(input => input.name)).toEqual([
      'from_',
      'to_',
      'amount_',
    ])
    // Names are not part of the selector. The same selector still
    // selects the compiler function after the address inputs swap.
    expect(
      transfer.methodIdentifiers['transferFrom(address,address,uint256)'],
    ).toBe('23b872dd')

    const swapped = swapTransferFromAddresses(transfer.abi)
    const swappedFn = swapped.find(
      item => item.type === 'function' && item.name === 'transferFrom',
    )
    expect(
      swappedFn?.inputs?.map(input => `${input.type} ${input.name}`),
    ).toEqual(['address to_', 'address from_', 'uint256 amount_'])
    expect(sha256Canonical(swapped)).not.toBe(sha256Canonical(transfer.abi))

    const root = mkdtempSync(join(tmpdir(), 'abi-integrity-'))
    dirs.push(root)
    writePackedRelease(root, compiled, swapped)
    return { root, before: relativeFiles(root) }
  }

  it('rejects a compiler ABI that differs from the packed transferFrom inputs', async () => {
    const compiled = await compileRelease()
    const transfer = compiled.contracts.find(
      contract => contract.name === 'Transfer',
    )
    if (transfer === undefined) {
      throw new Error('missing Transfer')
    }
    const swapped = swapTransferFromAddresses(transfer.abi)
    const artifact: ArtifactInput = {
      name: 'Transfer',
      fullyQualifiedName: 'contracts/Transfer.sol:Transfer',
      abi: swapped,
      bytecode: transfer.creation,
      deployedBytecode: transfer.runtime,
    }
    const compared = compareArtifact(artifact, {
      abi: transfer.abi,
      evm: {
        bytecode: { object: transfer.creation },
        deployedBytecode: { object: transfer.runtime },
      },
    })
    expect(compared.reproduced).toBe(false)
    expect(compared.message ?? '').toMatch(/abi/i)
    expect(compared.message ?? '').toMatch(/compil/i)
  })

  it('fails verify when the packed ABI swaps transferFrom address inputs', async () => {
    const { root, before } = await swappedRelease()
    const verifyCode = await run([
      'verify',
      '--release',
      RELEASE_ID,
      '--config-root',
      root,
      '--skip-proof-a',
    ])
    expect(verifyCode).toBe(1)
    expect(relativeFiles(root)).toEqual(before)
  })

  it('fails audit when the packed ABI hash matches a swapped compiler ABI', async () => {
    const { root, before } = await swappedRelease()
    const audit = auditRelease(RELEASE_ID, root)
    expect(
      audit.findings.some(finding => {
        if (finding.ok) {
          return false
        }
        const text = `${finding.path} ${finding.message}`
        return (
          text.includes('Transfer') && /abi/i.test(text) && /compil/i.test(text)
        )
      }),
    ).toBe(true)
    const auditCode = await run(['audit', '--config-root', root])
    expect(auditCode).toBe(1)
    expect(relativeFiles(root)).toEqual(before)
  })

  it('does not pack a release whose ABI differs from the compiler ABI', async () => {
    const { root, before } = await swappedRelease()
    const outDir = join(root, 'packed-out')
    const packCode = await run([
      'pack',
      '--release',
      RELEASE_ID,
      '--config-root',
      root,
      '--out-dir',
      outDir,
      '--skip-proof-a',
    ])
    expect(packCode).toBe(1)
    expect(existsSync(outDir)).toBe(false)
    expect(relativeFiles(root)).toEqual(before)
  })

  it('accepts a packed ABI that matches the compiler ABI', async () => {
    const compiled = await compileRelease()
    const transfer = compiled.contracts.find(
      contract => contract.name === 'Transfer',
    )
    if (transfer === undefined) {
      throw new Error('missing Transfer')
    }
    const matched = compareArtifact(
      {
        name: 'Transfer',
        fullyQualifiedName: 'contracts/Transfer.sol:Transfer',
        abi: transfer.abi,
        bytecode: transfer.creation,
        deployedBytecode: transfer.runtime,
      },
      {
        abi: transfer.abi,
        evm: {
          bytecode: { object: transfer.creation },
          deployedBytecode: { object: transfer.runtime },
        },
      },
    )
    expect(matched.reproduced).toBe(true)

    const root = mkdtempSync(join(tmpdir(), 'abi-integrity-ok-'))
    dirs.push(root)
    writePackedRelease(root, compiled, transfer.abi)

    const verifyCode = await run([
      'verify',
      '--release',
      RELEASE_ID,
      '--config-root',
      root,
      '--skip-proof-a',
    ])
    expect(verifyCode).toBe(0)

    const audit = auditRelease(RELEASE_ID, root)
    expect(audit.ok).toBe(true)
    const auditCode = await run(['audit', '--config-root', root])
    expect(auditCode).toBe(0)
  })
})
