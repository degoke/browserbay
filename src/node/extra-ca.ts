import { createHash, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g

/**
 * The SPKI hashes (sha256 of the DER public key, in base64) of every certificate in a PEM text, in Chromium's spelling for
 * `--ignore-certificate-errors-spki-list`. Throws when there is no certificate, or one that cannot be read.
 */
export function spkiHashes(pem: string): string[] {
  const blocks = pem.match(PEM_BLOCK) ?? []
  if (blocks.length === 0) throw new Error('it holds no PEM certificate')
  return [
    ...new Set(
      blocks.map((block) => {
        const der = new X509Certificate(block).publicKey.export({ type: 'spki', format: 'der' })
        return createHash('sha256').update(der).digest('base64')
      })
    )
  ]
}

/** BROWSERBAY_EXTRA_CA_FILE, read: the SPKI hashes a node's browsers trust, or none when it is not set. */
export function readExtraCa(path: string | undefined): string[] {
  const file = (path ?? '').trim()
  if (!file) return []
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    throw new Error(
      `BROWSERBAY_EXTRA_CA_FILE: ${file} cannot be read (${(error as NodeJS.ErrnoException).code ?? error})`
    )
  }
  try {
    return spkiHashes(text)
  } catch (error) {
    throw new Error(`BROWSERBAY_EXTRA_CA_FILE: ${file} is not usable: ${(error as Error).message}`)
  }
}
