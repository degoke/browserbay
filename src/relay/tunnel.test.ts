import assert from 'node:assert/strict'
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import test from 'node:test'
import { startAgent, type Agent } from '../node/agent.js'
import type { RunHost } from '../node/scope.js'
import { createTunnelHost, parseTunnelAllow, TunnelRefusedError } from '../node/tunnel.js'
import { parseRelayConfig, parseTunnelKeys } from './config.js'
import { hashToken } from './registry.js'
import { createRelayServer, type RelayServer } from './server.js'

const OPS_KEY = 'ops-api-key-0123456789'
const WEB_KEY = 'web-api-key-0123456789'
const SECRET = 'site-org1-enrollment-01'

/** A node with no browsers: it only opens tunnels. */
const noBrowsers: RunHost = {
  createRun: async () => {
    throw new Error('no browsers here')
  },
  disposeRun: async () => undefined,
  connect: () => {
    throw new Error('no browsers here')
  }
}

const cleanups: Array<() => Promise<unknown> | unknown> = []
test.afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function echoServer() {
  const server: Server = createServer((socket) => {
    socket.on('error', () => undefined)
    socket.pipe(socket)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise((resolve) => server.close(resolve)))
  return (server.address() as AddressInfo).port
}

async function startSite({
  allow,
  labels = ['site-org1'],
  lookup,
  isForbidden
}: {
  allow: string[]
  labels?: string[]
  lookup?: (host: string) => Promise<string[]>
  isForbidden?: (ip: string) => boolean
}) {
  const relay: RelayServer = createRelayServer({
    apiKeys: [
      { id: 'ops', sha256: hashToken(OPS_KEY) },
      { id: 'web', sha256: hashToken(WEB_KEY) }
    ],
    enrollmentSecrets: [{ id: 'org1', sha256: hashToken(SECRET), labels: ['site-org1'], exclusive: true }],
    tunnelKeys: [{ key: 'ops', labels: ['site-org1'] }]
  })
  const port = await relay.listen(0, '127.0.0.1')
  const agent: Agent = startAgent({
    relayUrl: `http://127.0.0.1:${port}`,
    enrollmentSecret: SECRET,
    nodeId: 'org1-node',
    scope: noBrowsers,
    features: ['tunnel'],
    labels,
    exclusive: true,
    tunnel: createTunnelHost({ allow, ...(lookup ? { lookup } : {}), ...(isForbidden ? { isForbidden } : {}) })
  })
  cleanups.push(() => relay.close())
  cleanups.push(() => agent.close())
  await agent.whenConnected()
  return { port }
}

/** Sends a CONNECT to the relay and resolves with the status and, on 200, the socket. */
async function connectThrough(relayPort: number, target: string, headers: Record<string, string>) {
  const socket: Socket = connect(relayPort, '127.0.0.1')
  cleanups.push(() => socket.destroy())
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`)
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${lines.join('')}\r\n`)
  let data = Buffer.alloc(0)
  const head = await new Promise<string>((resolve, reject) => {
    socket.on('data', function onData(chunk: Buffer) {
      data = Buffer.concat([data, chunk])
      const end = data.indexOf('\r\n\r\n')
      if (end === -1) return
      socket.off('data', onData)
      resolve(data.subarray(0, end).toString())
      data = data.subarray(end + 4)
    })
    socket.once('close', () => reject(new Error('closed before an answer')))
  })
  return { status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]), head, socket, rest: data }
}

const bearer = (key: string, label?: string): Record<string, string> => ({
  'Proxy-Authorization': `Bearer ${key}`,
  ...(label ? { 'X-Browserbay-Node-Label': label } : {})
})

async function roundTrip(socket: Socket, text: string) {
  socket.write(text)
  return new Promise<string>((resolve) => {
    let got = ''
    socket.on('data', (chunk: Buffer) => {
      got += chunk.toString()
      if (got.length >= text.length) resolve(got)
    })
  })
}

test('a tunnel to a target the node allows carries bytes both ways', async () => {
  const target = await echoServer()
  const { port } = await startSite({ allow: [`127.0.0.1:${target}`] })
  const { status, socket } = await connectThrough(port, `127.0.0.1:${target}`, bearer(OPS_KEY, 'site-org1'))
  assert.equal(status, 200)
  assert.equal(await roundTrip(socket, 'hello through the hospital'), 'hello through the hospital')

  // Basic, with the label as the user name: what HTTPS_PROXY=https://site-org1:<key>@relay sends.
  const basic = `Basic ${Buffer.from(`site-org1:${OPS_KEY}`).toString('base64')}`
  const viaBasic = await connectThrough(port, `127.0.0.1:${target}`, { 'Proxy-Authorization': basic })
  assert.equal(viaBasic.status, 200)
  assert.equal(await roundTrip(viaBasic.socket, 'again'), 'again')
})

test('a name the node allows is resolved on the node, and may be on the site’s private network', async () => {
  const target = await echoServer()
  const { port } = await startSite({
    allow: [`ehr.local:${target}`],
    // The site's EHR. The test reaches it on loopback, which here stands for an address on the site's network.
    lookup: async (host) => (host === 'ehr.local' ? ['127.0.0.1'] : []),
    isForbidden: (ip) => ip.startsWith('169.254.')
  })
  const { status, socket } = await connectThrough(port, `ehr.local:${target}`, bearer(OPS_KEY, 'site-org1'))
  assert.equal(status, 200)
  assert.equal(await roundTrip(socket, 'GET /fhir/Patient'), 'GET /fhir/Patient')
})

test('a key with quota 0 opens the tunnels its grant allows and acquires no slot', async () => {
  const target = await echoServer()
  // Read from the settings an operator writes, so the parse of `:0` is part of what is tested.
  const config = parseRelayConfig({
    BROWSERBAY_API_KEYS: `ops:${hashToken(OPS_KEY)}:ops:0`,
    BROWSERBAY_TUNNEL_KEYS: 'ops:site-org1',
    BROWSERBAY_ENROLLMENT_SECRETS: `org1:${hashToken(SECRET)}:site-org1:exclusive`
  })
  assert.deepEqual(config.apiKeys, [{ id: 'ops', sha256: hashToken(OPS_KEY), namespace: 'ops', maxSlots: 0 }])
  const relay = createRelayServer({
    apiKeys: config.apiKeys,
    tunnelKeys: config.tunnelKeys,
    enrollmentSecrets: config.enrollmentSecrets
  })
  const port = await relay.listen(0, '127.0.0.1')
  let created = 0
  const agent = startAgent({
    relayUrl: `http://127.0.0.1:${port}`,
    enrollmentSecret: SECRET,
    nodeId: 'org1-node',
    scope: { ...noBrowsers, createRun: async () => void created++ },
    features: ['tunnel'],
    labels: ['site-org1'],
    maxContexts: 5,
    exclusive: true,
    tunnel: createTunnelHost({ allow: [`127.0.0.1:${target}`] })
  })
  cleanups.push(() => relay.close())
  cleanups.push(() => agent.close())
  await agent.whenConnected()

  const acquire = await fetch(`http://127.0.0.1:${port}/v1/slots`, {
    method: 'POST',
    headers: { authorization: `Bearer ${OPS_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ runId: 'ops:sync', maxLifetimeSeconds: 600, nodeLabels: ['site-org1'], waitMs: 5000 })
  })
  assert.equal(acquire.status, 429)
  assert.equal(((await acquire.json()) as { error: string }).error, 'quota_exceeded')
  assert.equal(created, 0, 'the node was never asked for a browser')

  const { status, socket } = await connectThrough(port, `127.0.0.1:${target}`, bearer(OPS_KEY, 'site-org1'))
  assert.equal(status, 200)
  assert.equal(await roundTrip(socket, 'GET /fhir/Patient'), 'GET /fhir/Patient')
})

test('a node’s tunnel host: a name may resolve to a private address, never to loopback, link-local or metadata', async () => {
  const host = (addresses: string[]) =>
    createTunnelHost({ allow: ['ehr.local:443'], lookup: async () => addresses, connectTimeoutMs: 200 })
  for (const address of [
    '127.0.0.1',
    '169.254.169.254',
    '::1',
    'fe80::1',
    'fd00:ec2::254',
    '100.100.100.200',
    '::ffff:100.100.100.200',
    '64:ff9b::6464:64c8'
  ]) {
    await assert.rejects(host([address]).open('ehr.local', 443), TunnelRefusedError, address)
  }
  // A private address is tried: what fails is the connection (nothing listens there), not the node's rule.
  for (const addresses of [['10.255.255.1'], ['100.100.100.200', '100.64.255.1'], ['fd00:ec2::254', 'fd12::1']]) {
    await assert.rejects(
      host(addresses).open('ehr.local', 443),
      (error: Error) => !(error instanceof TunnelRefusedError),
      addresses.join(' ')
    )
  }
})

test('a tunnel to any other target, a private address or the metadata service is refused by the node', async () => {
  const target = await echoServer()
  const { port } = await startSite({
    allow: [`127.0.0.1:${target}`, 'ehr.local:443'],
    lookup: async () => ['169.254.169.254']
  })
  for (const other of [`127.0.0.1:${target + 1}`, '10.0.0.5:443', '169.254.169.254:80', 'evil.example:443']) {
    const { status } = await connectThrough(port, other, bearer(OPS_KEY, 'site-org1'))
    assert.equal(status, 403, other)
  }
  const metadata = await connectThrough(port, 'ehr.local:443', bearer(OPS_KEY, 'site-org1'))
  assert.equal(metadata.status, 403, 'an allowed name that resolves to the metadata service')
})

test('no tunnel without a key, a label, a key allowed that label, or a node that carries it', async () => {
  const target = await echoServer()
  const { port } = await startSite({ allow: [`127.0.0.1:${target}`] })
  const to = `127.0.0.1:${target}`
  assert.equal((await connectThrough(port, to, {})).status, 407)
  assert.equal((await connectThrough(port, to, bearer('wrong-key-0123456789', 'site-org1'))).status, 407)
  assert.equal((await connectThrough(port, to, bearer(OPS_KEY))).status, 400, 'no label')
  assert.equal((await connectThrough(port, to, bearer(WEB_KEY, 'site-org1'))).status, 403, 'a key not allowed tunnels')
  assert.equal(
    (await connectThrough(port, to, bearer(OPS_KEY, 'site-org2'))).status,
    403,
    'a label the key may not use'
  )
  assert.equal((await connectThrough(port, 'not a target', bearer(OPS_KEY, 'site-org1'))).status, 400)
})

test('a node that claims a label its secret does not carry gets no tunnel for it', async () => {
  const target = await echoServer()
  const relay = createRelayServer({
    apiKeys: [{ id: 'ops', sha256: hashToken(OPS_KEY) }],
    enrollmentSecrets: [{ id: 'org2', sha256: hashToken(SECRET), labels: ['site-org2'] }],
    tunnelKeys: [{ key: 'ops', labels: ['site-org1', 'site-org2'] }]
  })
  const port = await relay.listen(0, '127.0.0.1')
  const agent = startAgent({
    relayUrl: `http://127.0.0.1:${port}`,
    enrollmentSecret: SECRET,
    nodeId: 'org2-node',
    scope: noBrowsers,
    features: ['tunnel'],
    labels: ['site-org1'],
    tunnel: createTunnelHost({ allow: [`127.0.0.1:${target}`] })
  })
  cleanups.push(() => relay.close())
  cleanups.push(() => agent.close())
  await agent.whenConnected()
  const { status } = await connectThrough(port, `127.0.0.1:${target}`, bearer(OPS_KEY, 'site-org1'))
  assert.equal(status, 503)
})

test('tunnel settings: the node’s targets each have a port, and the relay’s grants name its keys', () => {
  assert.deepEqual(parseTunnelAllow('ehr.local:443, 10.0.0.5:8443 ,*.fhir.local:443'), [
    'ehr.local:443',
    '10.0.0.5:8443',
    '*.fhir.local:443'
  ])
  assert.deepEqual(parseTunnelAllow(undefined), [])
  for (const bad of ['ehr.local', 'http://ehr.local:443', 'ehr.local:0']) {
    assert.throws(() => parseTunnelAllow(bad), /BROWSERBAY_TUNNEL_ALLOW/, bad)
  }
  const keys = [{ id: 'ops', sha256: hashToken('x') }]
  assert.deepEqual(parseTunnelKeys('ops:site-org1+site-org2', keys), [
    { key: 'ops', labels: ['site-org1', 'site-org2'] }
  ])
  assert.deepEqual(parseTunnelKeys('', keys), [])
  for (const bad of ['nobody:site-org1', 'ops', 'ops:bad label', 'ops:a,ops:b']) {
    assert.throws(() => parseTunnelKeys(bad, keys), /BROWSERBAY_TUNNEL_KEYS/, bad)
  }
  const config = parseRelayConfig({
    BROWSERBAY_API_KEYS: `ops:${hashToken(OPS_KEY)}`,
    BROWSERBAY_ENROLLMENT_SECRETS: `org1:${hashToken(SECRET)}:site-org1`,
    BROWSERBAY_TUNNEL_KEYS: 'ops:site-org1'
  })
  assert.deepEqual(config.tunnelKeys, [{ key: 'ops', labels: ['site-org1'] }])
})

test('a tunnel carries a large transfer intact', async () => {
  const target = await echoServer()
  const { port } = await startSite({ allow: [`127.0.0.1:${target}`] })
  const { status, socket, rest } = await connectThrough(port, `127.0.0.1:${target}`, bearer(OPS_KEY, 'site-org1'))
  assert.equal(status, 200)
  assert.equal(rest.length, 0)
  const sent = Buffer.alloc(24 * 1024 * 1024)
  for (let i = 0; i < sent.length; i += 4) sent.writeUInt32LE(i, i)
  const received: Buffer[] = []
  let size = 0
  const done = new Promise<void>((resolve) =>
    socket.on('data', (chunk: Buffer) => {
      received.push(chunk)
      size += chunk.length
      if (size >= sent.length) resolve()
    })
  )
  socket.write(sent)
  await done
  assert.ok(Buffer.concat(received).equals(sent))
})
