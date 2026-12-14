/**
 * Write a packed release directory from verified artifacts.
 */

import { mergeAbis, type AbiEntry } from './abi_merge'
import type { LoadedArtifact } from './artifacts'
import { canonicalize } from './canonical'
import { assertReleaseName, writeFileInside } from './safe_write'
import { writeTypedAbiModules } from './typed_abis'
import type { VerifyReport } from './verify'

export function writeReleaseFiles(
  outDir: string,
  report: VerifyReport,
  artifacts: LoadedArtifact[],
  bundle: Record<string, unknown>,
): void {
  for (const artifact of artifacts) {
    assertReleaseName('Contract', artifact.name)
  }
  for (const surface of report.manifest.callSurfaces) {
    assertReleaseName('Call surface', surface.name)
  }
  writeFileInside(outDir, 'manifest.json', canonicalize(report.manifest))
  writeFileInside(
    outDir,
    'verification-source-codes.json',
    canonicalize(bundle),
  )
  const byName = new Map(artifacts.map(a => [a.name, a]))
  for (const artifact of artifacts) {
    writeFileInside(
      outDir,
      `abi/${artifact.name}.json`,
      canonicalize(artifact.abi),
    )
    writeFileInside(
      outDir,
      `artifacts/${artifact.name}.json`,
      canonicalize({
        abi: artifact.abi,
        bytecode: artifact.bytecode,
        deployedBytecode: artifact.deployedBytecode ?? null,
        immutableReferences: artifact.immutableReferences ?? {},
      }),
    )
  }
  for (const surface of report.manifest.callSurfaces) {
    const parts = surface.mergedFrom.map(name => {
      const artifact = byName.get(name)
      if (artifact === undefined) {
        throw new Error(`missing ${name}`)
      }
      return artifact.abi as AbiEntry[]
    })
    writeFileInside(
      outDir,
      `abi/merged/${surface.name}.json`,
      canonicalize(mergeAbis(parts)),
    )
  }

  // The typed modules read the files above, so they go out with them. A
  // release that shipped one without the other would let a consumer
  // typecheck against an ABI the contract does not have.
  writeTypedAbiModules(outDir)
}

export function writeReleaseIndex(outDir: string, names: string[]): void {
  for (const name of names) {
    assertReleaseName('Contract', name)
  }
  const requires = names
    .map(name => `  ${name}: require('./artifacts/${name}.json'),`)
    .join('\n')
  writeFileInside(
    outDir,
    'index.js',
    `'use strict'
const artifacts = {
${requires}
}
module.exports = Object.assign({ artifacts: artifacts }, artifacts)
module.exports.default = artifacts
`,
  )
  const typeFields = names
    .map(name => `export const ${name}: ContractArtifact`)
    .join('\n')
  writeFileInside(
    outDir,
    'index.d.ts',
    `export interface ContractArtifact {
  abi: unknown[]
  bytecode: string
  deployedBytecode?: string | null
  immutableReferences?: Record<string, Array<{ start: number; length: number }>>
}
${typeFields}
export const artifacts: Record<string, ContractArtifact>
declare const _default: Record<string, ContractArtifact>
export default _default
`,
  )
}
