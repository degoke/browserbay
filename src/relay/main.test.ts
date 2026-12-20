import assert from 'node:assert/strict'
import { networkInterfaces } from 'node:os'
import { createServer, type AddressInfo } from 'node:net'
import test from 'node:test'
import { localRelay } from '../box/start.js'
import { parseBoxConfig, parseRelayConfig } from './config.js'
import { runRelay } from './main.js'
import { hashToken } from './registry.js'

const env = {
  BROWSERBAY_API_KEY: 'relay-api-key-0123456789',
  BROWSERBAY_ENROLLMENT_SECRETS: `n:${hashToken('s')}`,
  PORT: '1'
}

/** An IPv4 address of this machine that is not loopback, if it has one. */
const otherAddress = () =>
  Object.values(networkInterfaces())
    .flat()
    .find((entry) => entry && entry.family === 'IPv4' && !entry.internal)?.address

/** A port nothing listens on now. */
const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, () => {
      const { port } = probe.address() as AddressInfo
      probe.close(() => resolve(port))
    })
  })

const answers = async (url: string) => {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(2000) })).ok
  } catch {
    return false
  }
}

test('BROWSERBAY_HOST: an IP address or localhost, and empty is every interface', () => {
  assert.equal(parseRelayConfig(env).host, undefined)
  assert.equal(parseRelayConfig({ ...env, BROWSERBAY_HOST: ' 127.0.0.1 ' }).host, '127.0.0.1')
  assert.equal(parseRelayConfig({ ...env, BROWSERBAY_HOST: '[::1]' }).host, '::1')
  assert.equal(parseBoxConfig({ ...env, BROWSERBAY_HOST: 'localhost' }).host, 'localhost')
  for (const bad of ['relay.example.com', '127.0.0.1:8788', '999.1.1.1']) {
    assert.throws(() => parseRelayConfig({ ...env, BROWSERBAY_HOST: bad }), /BROWSERBAY_HOST/, bad)
  }
})

test('with BROWSERBAY_HOST=127.0.0.1 the relay answers on loopback and not on another interface', async (t) => {
  const other = otherAddress()
  if (!other) return t.skip('this machine has no interface but loopback')
  const port = await freePort()
  const relay = await runRelay({ ...env, PORT: String(port), BROWSERBAY_HOST: '127.0.0.1' })
  try {
    assert.equal(await answers(`http://127.0.0.1:${port}/health`), true)
    assert.equal(await answers(`http://${other}:${port}/health`), false)
  } finally {
    await relay.close()
  }
})

test('the box’s own node dials the address its relay listens on', () => {
  assert.deepEqual(localRelay(undefined, 8788), { relayUrl: 'http://127.0.0.1:8788' })
  assert.deepEqual(localRelay('0.0.0.0', 8788), { relayUrl: 'http://127.0.0.1:8788' })
  assert.deepEqual(localRelay('::', 8788), { relayUrl: 'http://127.0.0.1:8788' })
  assert.deepEqual(localRelay('127.0.0.1', 8788), { relayUrl: 'http://127.0.0.1:8788' })
  assert.deepEqual(localRelay('::1', 8788), { relayUrl: 'http://[::1]:8788' })
  assert.deepEqual(localRelay('10.0.0.5', 8788), { relayUrl: 'http://10.0.0.5:8788', allowInsecureRelay: true })
})
