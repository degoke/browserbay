/**
 * BROWSERBAY_EXTRA_CA_FILE against real Chromium: a page signed by the extra authority opens, and one signed by another
 * authority the system does not know still fails. Skipped unless PLAYWRIGHT_BROWSER_TESTS=1, or without openssl.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { spkiHashes } from '../src/node/extra-ca.js'
import { connect, enabled, startBox } from './support.js'

const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

/** An authority of its own and a certificate it signs for 127.0.0.1 and localhost. */
function authority(dir: string, name: string) {
  const file = (suffix: string) => join(dir, `${name}-${suffix}`)
  const run = (...args: string[]) => execFileSync('openssl', args, { stdio: ['ignore', 'ignore', 'pipe'] })
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes']
  run(
    'req',
    '-x509',
    ...ec,
    '-keyout',
    file('ca.key'),
    '-out',
    file('ca.pem'),
    '-days',
    '2',
    '-subj',
    `/CN=${name} CA`,
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign'
  )
  run('req', ...ec, '-keyout', file('leaf.key'), '-out', file('leaf.csr'), '-subj', '/CN=localhost')
  writeFileSync(
    file('ext'),
    'subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n'
  )
  run(
    'x509',
    '-req',
    '-in',
    file('leaf.csr'),
    '-CA',
    file('ca.pem'),
    '-CAkey',
    file('ca.key'),
    '-CAcreateserial',
    '-out',
    file('leaf.pem'),
    '-days',
    '2',
    '-extfile',
    file('ext')
  )
  return {
    caPem: readFileSync(file('ca.pem'), 'utf8'),
    key: readFileSync(file('leaf.key')),
    cert: readFileSync(file('leaf.pem'), 'utf8') + readFileSync(file('ca.pem'), 'utf8')
  }
}

function serveTls(tls: { key: Buffer; cert: string }, body: string) {
  return new Promise<{ server: Server; origin: string }>((resolve) => {
    const server = createServer(tls, (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end(`<!doctype html><title>${body}</title><p>${body}</p>`)
    })
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, origin: `https://127.0.0.1:${(server.address() as AddressInfo).port}` })
    )
  })
}

for (const isolation of ['context', 'process'] as const) {
  test(
    `a node trusts its extra authority and no other unknown one: ${isolation} isolation`,
    { skip: !enabled || !hasOpenssl },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'browserbay-ca-'))
      const trusted = authority(dir, 'trusted')
      const stranger = authority(dir, 'stranger')
      const good = await serveTls(trusted, 'trusted page')
      const bad = await serveTls(stranger, 'stranger page')
      const pool = await startBox({ isolation, trustedSpki: spkiHashes(trusted.caPem) })
      try {
        const slot = await pool.acquire('extra-ca')
        const session = await connect(slot.cdpUrl, { headers: slot.headers })
        await session.page.goto(good.origin, { waitUntil: 'domcontentloaded', timeout: 30_000 })
        assert.equal(await session.page.title(), 'trusted page')
        await assert.rejects(
          session.page.goto(bad.origin, { waitUntil: 'domcontentloaded', timeout: 30_000 }),
          /ERR_CERT_AUTHORITY_INVALID/
        )
        await session.detach()
        await slot.release()
      } finally {
        await pool.close()
        good.server.close()
        bad.server.close()
      }
    }
  )
}
