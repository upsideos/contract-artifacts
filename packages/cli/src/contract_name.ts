/**
 * Contract and call surface names.
 *
 * The packer writes each name into JavaScript and TypeScript modules that a
 * consumer runs on import, and into file paths under the release directory.
 * Only one identifier is safe in all of these places. A name with any other
 * character can end a statement or leave the release directory.
 */

import { z } from 'zod'

export const CONTRACT_NAME = /^[A-Za-z][A-Za-z0-9_]*$/

const MESSAGE =
  'must be one identifier: a letter, then letters, digits, or underscores'

export const contractNameSchema = z.string().regex(CONTRACT_NAME, MESSAGE)

export function assertContractName(name: string, what: string): string {
  if (!CONTRACT_NAME.test(name)) {
    throw new Error(`${what} ${JSON.stringify(name)} ${MESSAGE}`)
  }
  return name
}

export function artifactAbiPath(name: string): string {
  return `abi/${assertContractName(name, 'Artifact name')}.json`
}

export function callSurfaceAbiPath(name: string): string {
  return `abi/merged/${assertContractName(name, 'Call surface name')}.json`
}

/**
 * Text that stays in one line comment. JavaScript also ends a line at
 * U+2028 and U+2029, so every character outside printable ASCII is escaped.
 */
export function commentText(text: string): string {
  return text.replace(
    /[^\x20-\x7e]/g,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}
