import assert from 'node:assert/strict'
import net from 'node:net'
import test from 'node:test'
import { WebSocket } from 'ws'
import { hashToken } from './registry.js'
import { CLOSE, RELAY_PATHS, TOKEN_HEADER, type NodeContextReport, type RelayToNode } from '../protocol.js'
import { createRelayServer, type RelayOptions } from './server.js'
import { DIRECTORY_MEDIA_TYPE, DIRECTORY_PATH, generateSigningKey } from '../web-bot-auth.js'
import { parseApiKeys, parseBoxConfig, parseEnrollmentSecrets, parseRelayConfig } from './config.js'

const API_KEY = 'relay-api-key-0123456789'
const SECRET = 'node-enrollment-secret-01'
const ENROLLMENTS = [{ id: 'test-nodes', sha256: hashToken(SECRET) }]

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(condition: () => boolean | Promise<boolean>, what: string, timeoutMs = 3000) {
  const start = Date.now()
  while (!(await condition())) {
    if (Date.now() - start > timeoutMs) assert.fail(`timed out waiting for ${what}`)
    await wait(10)
  }
}

async function startRelay(overrides: Partial<RelayOptions> = {}) {
  const relay = createRelayServer({ apiKey: API_KEY, enrollmentSecrets: ENROLLMENTS, ...overrides })
  const port = await relay.listen(0, '127.0.0.1')
  return { relay, base: `http://127.0.0.1:${port}`, wsBase: `ws://127.0.0.1:${port}` }
}

const rest = (base: string, path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json', ...init.headers }
  })

const createSlot = (base: string, body: object = { runId: 'run-1', maxLifetimeSeconds: 600 }, signal?: AbortSignal) =>
  rest(base, RELAY_PATHS.slots, { method: 'POST', body: JSON.stringify(body), signal })

/**
 * A node, as far as the relay can tell: it authenticates, confirms the contexts it is asked for, and answers every
 * stream the relay asks for by echoing each message's method back, so tests can see what crossed the relay.
 */
async function connectNode(
  wsBase: string,
  options: {
    secret?: string
    nodeId?: string
    maxContexts?: number
    contexts?: NodeContextReport[]
    serve?: boolean
    confirm?: boolean
    version?: number
    features?: string[]
    labels?: string[]
    exclusive?: boolean
    /** Answer every create with a refusal (`context.failed` with `refused`) that says this. */
    refuse?: string
  } = {}
) {
  const {
    secret = SECRET,
    nodeId = 'n1',
    maxContexts = 3,
    contexts = [],
    serve = true,
    confirm = true,
    version = 1,
    features,
    labels,
    exclusive,
    refuse
  } = options
  const control = new WebSocket(`${wsBase}${RELAY_PATHS.nodeConnect}`)
  const received: RelayToNode[] = []
  const streams: WebSocket[] = []
  const held = new Map<string, Extract<RelayToNode, { t: 'context.create' }>>()
  const closed = new Promise<number>((resolve) => control.once('close', (code) => resolve(code)))
  control.on('error', () => undefined)
  control.on('message', (data) => {
    const message = JSON.parse(data.toString()) as RelayToNode
    received.push(message)
    if (message.t === 'context.create') {
      held.set(message.slotId, message)
      if (refuse !== undefined) {
        control.send(JSON.stringify({ t: 'context.failed', reqId: message.reqId, message: refuse, refused: true }))
      } else if (confirm) control.send(JSON.stringify({ t: 'context.created', reqId: message.reqId }))
    }
    if (message.t === 'context.release') held.delete(message.slotId)
    if (message.t === 'stream.open' && serve) {
      const stream = new WebSocket(`${wsBase}${RELAY_PATHS.nodeStream(message.streamId)}`)
      streams.push(stream)
      stream.on('error', () => undefined)
      stream.on('message', (payload) => {
        const request = JSON.parse(payload.toString()) as { id: number; method: string }
        stream.send(JSON.stringify({ id: request.id, result: { echo: request.method } }))
      })
    }
  })
  await new Promise<void>((resolve, reject) => {
    control.once('open', () => resolve())
    control.once('error', reject)
  })
  control.send(
    JSON.stringify({
      t: 'hello',
      secret,
      nodeId,
      maxContexts,
      version,
      contexts,
      ...(features ? { features } : {}),
      ...(labels ? { labels } : {}),
      ...(exclusive ? { exclusive } : {})
    })
  )
  return {
    control,
    received,
    streams,
    held,
    closed,
    heartbeat: (contextsHeld: NodeContextReport[] = []) =>
      control.send(JSON.stringify({ t: 'heartbeat', draining: false, contexts: contextsHeld })),
    welcomed: () => until(() => received.some((message) => message.t === 'welcome'), 'the welcome'),
    close: () => control.close()
  }
}

/** A client of a slot: resolves each reply by id so tests can ask and await. */
async function connectClient(wsBase: string, slotId: string, token: string | undefined) {
  const socket = new WebSocket(`${wsBase}${RELAY_PATHS.cdp(slotId)}`, {
    headers: token ? { [TOKEN_HEADER]: token } : {}
  })
  const replies = new Map<number, (value: { result: { echo: string } }) => void>()
  const frames: boolean[] = []
  const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)))
  socket.on('error', () => undefined)
  socket.on('message', (data, isBinary) => {
    frames.push(isBinary)
    const message = JSON.parse(data.toString())
    replies.get(message.id)?.(message)
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve())
    socket.once('error', reject)
  })
  return {
    socket,
    frames,
    closed,
    ask: (id: number, method: string) =>
      new Promise<{ result: { echo: string } }>((resolve) => {
        replies.set(id, resolve)
        socket.send(JSON.stringify({ id, method }))
      })
  }
}

/** What a CDP or node socket upgrade is answered with: the HTTP status it was refused with, or 101 if it was accepted. */
function upgradeStatus(url: string, headers: Record<string, string> = {}) {
  return new Promise<number>((resolve) => {
    const socket = new WebSocket(url, { headers })
    socket.once('open', () => {
      socket.close()
      resolve(101)
    })
    socket.once('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0))
    socket.once('error', () => undefined)
  })
}

test('the REST side needs the API key, and refuses what it cannot make sense of', async () => {
  const { relay, base } = await startRelay()
  try {
    assert.equal((await fetch(`${base}${RELAY_PATHS.health}`)).status, 200)
    for (const headers of [{}, { authorization: 'Bearer wrong-key-wrong-key-1' }, { authorization: API_KEY }] as Array<
      Record<string, string>
    >) {
      assert.equal((await fetch(`${base}${RELAY_PATHS.slots}`, { headers })).status, 401)
      assert.equal((await fetch(`${base}${RELAY_PATHS.nodes}`, { headers })).status, 401)
      assert.equal((await fetch(`${base}${RELAY_PATHS.slots}`, { method: 'POST', headers, body: '{}' })).status, 401)
    }
    for (const body of [
      '',
      'nope',
      '{}',
      '{"runId":"x"}',
      '{"runId":"","maxLifetimeSeconds":600}',
      '{"runId":"x","maxLifetimeSeconds":5}',
      '{"runId":"x","maxLifetimeSeconds":600,"waitMs":-1}',
      '{"runId":"x","maxLifetimeSeconds":600.5}'
    ]) {
      assert.equal((await rest(base, RELAY_PATHS.slots, { method: 'POST', body })).status, 400, body)
    }
    assert.equal((await rest(base, '/v1/unknown')).status, 404)
    assert.equal((await rest(base, RELAY_PATHS.slots, { method: 'POST', body: 'x'.repeat(20_000) })).status, 400)
  } finally {
    await relay.close()
  }
})

test('an authenticated node that sends things that are not messages ends nothing but those messages', async () => {
  const { relay, base, wsBase } = await startRelay()
  const uncaught: unknown[] = []
  const onUncaught = (error: unknown) => uncaught.push(error)
  process.on('uncaughtException', onUncaught)
  try {
    const node = await connectNode(wsBase)
    await node.welcomed()
    // Valid JSON that is not an object used to throw inside the socket's listener, and take the whole relay with it.
    for (const frame of [
      'null',
      'true',
      '7',
      '"text"',
      '[]',
      '[null]',
      '{}',
      '{"t":null}',
      '{"t":"heartbeat","contexts":"nope"}',
      'not json'
    ]) {
      node.control.send(frame)
    }
    node.control.send(Buffer.from([1, 2, 3]))
    node.heartbeat()
    await wait(100)

    assert.deepEqual(uncaught, [], 'nothing was thrown')
    assert.equal((await rest(base, RELAY_PATHS.nodes)).status, 200, 'the relay is still serving')
    assert.equal(relay.registry.listNodes()[0]?.nodeId, 'n1', 'and the node is still a member')
    assert.equal((await createSlot(base)).status, 201, 'and still takes slots')
  } finally {
    process.off('uncaughtException', onUncaught)
    await relay.close()
  }
})

test('a node must authenticate in its first frame', async () => {
  const { relay, wsBase } = await startRelay({ helloTimeoutMs: 150 })
  try {
    const wrong = await connectNode(wsBase, { secret: 'not-the-enrollment-secret' })
    assert.equal(await wrong.closed, CLOSE.unauthorized)

    const silent = new WebSocket(`${wsBase}${RELAY_PATHS.nodeConnect}`)
    silent.on('error', () => undefined)
    assert.equal(await new Promise((resolve) => silent.once('close', resolve)), CLOSE.helloTimeout)

    const notHello = new WebSocket(`${wsBase}${RELAY_PATHS.nodeConnect}`)
    notHello.on('error', () => undefined)
    notHello.once('open', () => notHello.send(JSON.stringify({ t: 'heartbeat', draining: false, contexts: [] })))
    assert.equal(await new Promise((resolve) => notHello.once('close', resolve)), CLOSE.unauthorized)

    const badId = await connectNode(wsBase, { nodeId: 'has spaces/and slashes' })
    assert.equal(await badId.closed, CLOSE.invalidHello, 'an id the relay will not accept is not blamed on the secret')
    assert.equal(relay.registry.listNodes().length, 0)

    const good = await connectNode(wsBase)
    await good.welcomed()
    assert.deepEqual(good.received[0], { t: 'welcome', heartbeatMs: 5000, version: 1 })
    assert.equal(relay.registry.listNodes()[0]!.nodeId, 'n1')
    good.close()
  } finally {
    await relay.close()
  }
})

test('a slot is created on a node, found by its token, listed without it, and released', async () => {
  const { relay, base, wsBase } = await startRelay()
  const node = await connectNode(wsBase)
  try {
    await node.welcomed()
    const created = await createSlot(base)
    assert.equal(created.status, 201)
    const slot = (await created.json()) as { slotId: string; token: string; nodeId: string }
    assert.equal(slot.nodeId, 'n1')
    const create = node.received.find((message) => message.t === 'context.create')
    assert.ok(create && create.t === 'context.create')
    assert.equal(create.tokenHash, hashToken(slot.token), 'the node got the hash, never the token')
    assert.ok(!JSON.stringify(node.received).includes(slot.token))

    const byToken = (token?: string) =>
      fetch(`${base}${RELAY_PATHS.slot(slot.slotId)}`, { headers: token ? { [TOKEN_HEADER]: token } : {} })
    assert.equal((await byToken(slot.token)).status, 200)
    assert.equal((await byToken()).status, 404)
    assert.equal((await byToken('wrong')).status, 404)
    assert.equal(
      (await fetch(`${base}${RELAY_PATHS.slot(slot.slotId)}`, { headers: { authorization: `Bearer ${API_KEY}` } }))
        .status,
      404,
      'the API key is not a run token'
    )

    const listed = (await (await rest(base, RELAY_PATHS.slots)).json()) as {
      slots: Array<{ slotId: string; runId: string }>
    }
    assert.deepEqual(
      listed.slots.map((item) => [item.slotId, item.runId]),
      [[slot.slotId, 'run-1']]
    )
    assert.ok(!JSON.stringify(listed).includes(slot.token))
    const nodes = (await (await rest(base, RELAY_PATHS.nodes)).json()) as {
      nodes: Array<{ nodeId: string; contexts: number }>
    }
    assert.deepEqual(
      nodes.nodes.map((item) => [item.nodeId, item.contexts]),
      [['n1', 1]]
    )

    assert.equal((await rest(base, RELAY_PATHS.slot(slot.slotId), { method: 'DELETE' })).status, 204)
    await until(() => node.received.some((message) => message.t === 'context.release'), 'the node to be told')
    assert.equal((await byToken(slot.token)).status, 404)
    assert.equal(
      (await rest(base, RELAY_PATHS.slot(slot.slotId), { method: 'DELETE' })).status,
      204,
      'releasing twice is fine'
    )
    assert.equal((await fetch(`${base}${RELAY_PATHS.slot(slot.slotId)}`, { method: 'DELETE' })).status, 401)
  } finally {
    node.close()
    await relay.close()
  }
})

test('with no room the answer is 503 no_capacity, after waiting no longer than the relay allows', async () => {
  const { relay, base, wsBase } = await startRelay({ maxAcquireWaitMs: 100 })
  try {
    const none = await createSlot(base, { runId: 'a', maxLifetimeSeconds: 600 })
    assert.equal(none.status, 503)
    assert.deepEqual(await none.json(), { error: 'no_capacity' })

    const node = await connectNode(wsBase, { maxContexts: 1 })
    await node.welcomed()
    assert.equal((await createSlot(base, { runId: 'b', maxLifetimeSeconds: 600 })).status, 201)
    const started = Date.now()
    const full = await createSlot(base, { runId: 'c', maxLifetimeSeconds: 600, waitMs: 60_000 })
    assert.equal(full.status, 503)
    assert.ok(Date.now() - started < 2000, 'the caller’s wait was capped by the relay')
    node.close()
  } finally {
    await relay.close()
  }
})

test('a client’s DevTools messages cross the relay to its node and back, in order, even those sent before the stream is up', async () => {
  const { relay, base, wsBase } = await startRelay()
  const node = await connectNode(wsBase)
  try {
    await node.welcomed()
    const slot = (await (await createSlot(base)).json()) as { slotId: string; token: string }
    const client = await connectClient(wsBase, slot.slotId, slot.token)

    // Sent the instant the socket opened, before the node has dialled back.
    const replies = await Promise.all(
      ['Browser.getVersion', 'Target.getTargets', 'Page.enable', 'Runtime.evaluate'].map((method, index) =>
        client.ask(index + 1, method)
      )
    )
    assert.deepEqual(
      replies.map((reply) => reply.result.echo),
      ['Browser.getVersion', 'Target.getTargets', 'Page.enable', 'Runtime.evaluate']
    )
    assert.ok(
      client.frames.every((binary) => binary === false),
      'text frames stay text frames'
    )

    const big = 'x'.repeat(5_000_000)
    assert.equal((await client.ask(99, big)).result.echo.length, 5_000_000, 'a multi-megabyte message passes')

    // A second client of the same slot gets its own stream.
    const another = await connectClient(wsBase, slot.slotId, slot.token)
    assert.equal((await another.ask(1, 'Browser.getVersion')).result.echo, 'Browser.getVersion')
    assert.equal(node.streams.length, 2)
    client.socket.close()
    another.socket.close()
  } finally {
    node.close()
    await relay.close()
  }
})

test('a CDP socket needs its own slot’s token', async () => {
  const { relay, base, wsBase } = await startRelay()
  const node = await connectNode(wsBase)
  try {
    await node.welcomed()
    const slot = (await (await createSlot(base)).json()) as { slotId: string; token: string }
    const other = (await (await createSlot(base, { runId: 'run-2', maxLifetimeSeconds: 600 })).json()) as {
      slotId: string
      token: string
    }
    const url = `${wsBase}${RELAY_PATHS.cdp(slot.slotId)}`

    assert.equal(await upgradeStatus(url), 401)
    assert.equal(await upgradeStatus(url, { [TOKEN_HEADER]: 'wrong' }), 401)
    assert.equal(await upgradeStatus(url, { [TOKEN_HEADER]: other.token }), 401, 'another run’s token')
    assert.equal(
      await upgradeStatus(url, { authorization: `Bearer ${API_KEY}` }),
      401,
      'the API key is not a run token'
    )
    assert.equal(
      await upgradeStatus(`${wsBase}${RELAY_PATHS.cdp('s-nonexistent')}`, { [TOKEN_HEADER]: slot.token }),
      401
    )
    assert.equal(
      await upgradeStatus(`${wsBase}/json/version`, { [TOKEN_HEADER]: slot.token }),
      404,
      'DevTools’ own paths are not served'
    )
    assert.equal(await upgradeStatus(url, { [TOKEN_HEADER]: slot.token }), 101)

    // A stream id is a single-use capability the relay gave to one node.
    assert.equal(await upgradeStatus(`${wsBase}${RELAY_PATHS.nodeStream('not-a-stream')}`), 404)
  } finally {
    node.close()
    await relay.close()
  }
})

test('a slot whose node is unreachable is refused, and a node that cannot serve a stream closes its client', async () => {
  const { relay, base, wsBase } = await startRelay({ streamTimeoutMs: 150 })
  const node = await connectNode(wsBase, { serve: false })
  try {
    await node.welcomed()
    const slot = (await (await createSlot(base)).json()) as { slotId: string; token: string }

    // The node never dials back: the client is closed rather than left hanging.
    const silent = await connectClient(wsBase, slot.slotId, slot.token)
    assert.equal(await silent.closed, CLOSE.nodeUnavailable)

    // The node says it cannot.
    node.control.send(JSON.stringify({ t: 'stream.failed', streamId: 'x', message: 'no' }))
    const refused = await connectClient(wsBase, slot.slotId, slot.token)
    const open = node.received.filter((message) => message.t === 'stream.open').at(-1) as { streamId: string }
    node.control.send(
      JSON.stringify({ t: 'stream.failed', streamId: open.streamId, message: 'No such context on this node' })
    )
    assert.equal(await refused.closed, CLOSE.nodeUnavailable)

    // The node's socket goes away: the slot is kept for a while, but it cannot be reached.
    node.close()
    await node.closed
    await until(
      async () =>
        (await fetch(`${base}${RELAY_PATHS.slot(slot.slotId)}`, { headers: { [TOKEN_HEADER]: slot.token } })).status ===
        503,
      'the slot to report its node unavailable'
    )
    assert.equal(await upgradeStatus(`${wsBase}${RELAY_PATHS.cdp(slot.slotId)}`, { [TOKEN_HEADER]: slot.token }), 503)
    assert.equal(relay.registry.listSlots().length, 1)
  } finally {
    await relay.close()
  }
})

test('closing either end of a connection closes the other', async () => {
  const { relay, base, wsBase } = await startRelay()
  const node = await connectNode(wsBase)
  try {
    await node.welcomed()
    const slot = (await (await createSlot(base)).json()) as { slotId: string; token: string }

    const first = await connectClient(wsBase, slot.slotId, slot.token)
    await first.ask(1, 'Browser.getVersion')
    const firstStream = node.streams[0]!
    const streamClosed = new Promise<number>((resolve) => firstStream.once('close', (code) => resolve(code)))
    first.socket.close()
    assert.equal(await streamClosed, 1000)

    const second = await connectClient(wsBase, slot.slotId, slot.token)
    await second.ask(1, 'Browser.getVersion')
    node.streams[1]!.close(4500, 'The browser closed')
    assert.equal(await second.closed, 4500, 'the node’s close code reaches the client')

    const third = await connectClient(wsBase, slot.slotId, slot.token)
    await third.ask(1, 'Browser.getVersion')
    node.streams[2]!.terminate()
    assert.equal(await third.closed, 1011, 'an abnormal end of the stream is passed on as a generic error, not 1006')
  } finally {
    node.close()
    await relay.close()
  }
})

test('releasing a slot ends the connections still open on it', async () => {
  const { relay, base, wsBase } = await startRelay()
  const node = await connectNode(wsBase)
  try {
    await node.welcomed()
    const slot = (await (await createSlot(base)).json()) as { slotId: string; token: string }
    const client = await connectClient(wsBase, slot.slotId, slot.token)
    await client.ask(1, 'Browser.getVersion')
    await rest(base, RELAY_PATHS.slot(slot.slotId), { method: 'DELETE' })
    assert.equal(await client.closed, 4001)
  } finally {
    node.close()
    await relay.close()
  }
})

test('a node that stops heartbeating is dropped, and its runs with it', async () => {
  const { relay, base, wsBase } = await startRelay({ nodeTimeoutMs: 200, sweepMs: 30 })
  const node = await connectNode(wsBase)
  try {
    await node.welcomed()
    const slot = (await (await createSlot(base)).json()) as { slotId: string; token: string }
    const client = await connectClient(wsBase, slot.slotId, slot.token)
    await client.ask(1, 'Browser.getVersion')

    assert.equal(await node.closed, CLOSE.nodeTimeout)
    await until(() => relay.registry.listSlots().length === 0, 'the slot to be dropped')
    assert.equal(
      (await fetch(`${base}${RELAY_PATHS.slot(slot.slotId)}`, { headers: { [TOKEN_HEADER]: slot.token } })).status,
      404
    )
    assert.equal(await client.closed, 4001)
    assert.deepEqual(relay.registry.listNodes(), [])
  } finally {
    await relay.close()
  }
})

test('a restarted relay recovers its runs from what the node reports', async () => {
  const first = await startRelay()
  const node = await connectNode(first.wsBase)
  await node.welcomed()
  const slot = (await (await createSlot(first.base)).json()) as { slotId: string; token: string }
  const create = node.received.find((message) => message.t === 'context.create') as Extract<
    RelayToNode,
    { t: 'context.create' }
  >
  node.close()
  await first.relay.close()

  // The relay comes back with an empty table; the node reconnects and lists the context it still holds.
  const second = await startRelay()
  const again = await connectNode(second.wsBase, {
    contexts: [
      { slotId: create.slotId, runId: create.runId, tokenHash: create.tokenHash, createdAt: new Date().toISOString() }
    ]
  })
  try {
    await again.welcomed()
    const found = await fetch(`${second.base}${RELAY_PATHS.slot(slot.slotId)}`, {
      headers: { [TOKEN_HEADER]: slot.token }
    })
    assert.equal(found.status, 200, 'the old token still opens the adopted slot')
    const client = await connectClient(second.wsBase, slot.slotId, slot.token)
    assert.equal((await client.ask(1, 'Browser.getVersion')).result.echo, 'Browser.getVersion')
    client.socket.close()
  } finally {
    again.close()
    await second.relay.close()
  }
})

test('a node connecting again replaces its old connection and keeps its runs', async () => {
  const { relay, base, wsBase } = await startRelay()
  const old = await connectNode(wsBase)
  try {
    await old.welcomed()
    const slot = (await (await createSlot(base)).json()) as { slotId: string; token: string }
    const create = old.received.find((message) => message.t === 'context.create') as Extract<
      RelayToNode,
      { t: 'context.create' }
    >

    const fresh = await connectNode(wsBase, {
      contexts: [
        { slotId: create.slotId, runId: create.runId, tokenHash: create.tokenHash, createdAt: new Date().toISOString() }
      ]
    })
    assert.equal(await old.closed, CLOSE.replaced)
    await fresh.welcomed()
    assert.equal(
      (await fetch(`${base}${RELAY_PATHS.slot(slot.slotId)}`, { headers: { [TOKEN_HEADER]: slot.token } })).status,
      200
    )
    assert.equal(relay.registry.listNodes().length, 1)
    fresh.close()
  } finally {
    await relay.close()
  }
})

test('relay settings: enrollment secrets are name:sha256 pairs, and the API key is mandatory', () => {
  const hash = hashToken('s')
  assert.deepEqual(parseEnrollmentSecrets(`railway:${hash}, laptop:${hash.toUpperCase()}`), [
    { id: 'railway', sha256: hash },
    { id: 'laptop', sha256: hash }
  ])
  for (const bad of ['', 'nohash', 'name:short', `:${hash}`, `bad name:${hash}`]) {
    assert.throws(() => parseEnrollmentSecrets(bad), bad)
  }
  const config = parseRelayConfig({ BROWSERBAY_API_KEY: API_KEY, BROWSERBAY_ENROLLMENT_SECRETS: `a:${hash}` })
  assert.equal(config.port, 8788)
  assert.equal(config.maxAcquireWaitMs, 60_000)
  assert.throws(() => parseRelayConfig({ BROWSERBAY_ENROLLMENT_SECRETS: `a:${hash}` }), /Invalid relay configuration/)
  assert.throws(() => parseRelayConfig({ BROWSERBAY_API_KEY: 'short', BROWSERBAY_ENROLLMENT_SECRETS: `a:${hash}` }))
})

/** Sends raw bytes to the relay and returns whatever comes back: for requests no HTTP client would ever produce. */
function rawRequest(base: string, text: string) {
  const port = Number(new URL(base).port)
  return new Promise<string>((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(text))
    let received = ''
    socket.on('data', (chunk) => (received += chunk))
    socket.on('close', () => resolve(received))
    socket.on('error', () => resolve(received))
    setTimeout(() => {
      socket.destroy()
      resolve(received)
    }, 1000)
  })
}

test('a request target that is not a URL is refused, and the relay carries on', async () => {
  const { relay, base } = await startRelay()
  try {
    // `//[` is not a valid URL; parsing it used to throw out of the request handler and end the process.
    const http = await rawRequest(base, 'GET //[ HTTP/1.1\r\nHost: relay\r\nConnection: close\r\n\r\n')
    assert.match(http, /^HTTP\/1\.1 400 /)
    const upgrade = await rawRequest(
      base,
      'GET //[ HTTP/1.1\r\nHost: relay\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'
    )
    assert.match(upgrade, /^HTTP\/1\.1 400 /)
    assert.equal((await fetch(`${base}${RELAY_PATHS.health}`)).status, 200, 'still serving')
  } finally {
    await relay.close()
  }
})

test('a node that speaks another protocol version is refused with a code that says so', async () => {
  const { relay, wsBase } = await startRelay()
  try {
    const stale = await connectNode(wsBase, { version: 999 })
    assert.equal(await stale.closed, CLOSE.unsupportedVersion)
    const missing = new WebSocket(`${wsBase}${RELAY_PATHS.nodeConnect}`)
    missing.on('error', () => undefined)
    missing.once('open', () =>
      missing.send(JSON.stringify({ t: 'hello', secret: SECRET, nodeId: 'n2', maxContexts: 2, contexts: [] }))
    )
    assert.equal(await new Promise((resolve) => missing.once('close', resolve)), CLOSE.unsupportedVersion)
    assert.equal(relay.registry.listNodes().length, 0)
  } finally {
    await relay.close()
  }
})

test('one very large message does not make the relay think a healthy connection is too slow', async () => {
  const { relay, base, wsBase } = await startRelay()
  const node = await connectNode(wsBase)
  try {
    await node.welcomed()
    const slot = (await (await createSlot(base)).json()) as { slotId: string; token: string }
    const client = await connectClient(wsBase, slot.slotId, slot.token)
    assert.equal((await client.ask(1, 'Browser.getVersion')).result.echo, 'Browser.getVersion')

    // 40 MB in each direction (the node echoes the method back), above the relay's 32 MiB buffer cap, with ordinary
    // messages right behind it. The backlog drains in moments, so nothing may be closed.
    const big = client.ask(2, 'x'.repeat(40_000_000))
    const small = client.ask(3, 'Page.enable')
    const another = client.ask(4, 'Runtime.evaluate')
    assert.equal((await big).result.echo.length, 40_000_000)
    assert.equal((await small).result.echo, 'Page.enable')
    assert.equal((await another).result.echo, 'Runtime.evaluate')
    assert.equal(client.socket.readyState, WebSocket.OPEN)
    client.socket.close()
  } finally {
    node.close()
    await relay.close()
  }
})

test('a caller that hangs up while waiting for capacity is not given a slot afterwards', async () => {
  const { relay, base, wsBase } = await startRelay()
  try {
    const hangUp = new AbortController()
    const request = createSlot(base, { runId: 'a', maxLifetimeSeconds: 600, waitMs: 5000 }, hangUp.signal)
    await wait(100)
    hangUp.abort()
    await assert.rejects(request)
    await wait(50)

    // Capacity arrives after the caller has gone: nothing is created for it.
    const node = await connectNode(wsBase)
    await node.welcomed()
    await wait(200)
    assert.deepEqual(relay.registry.listSlots(), [])
    assert.equal(node.received.filter((message) => message.t === 'context.create').length, 0)
    node.close()
  } finally {
    await relay.close()
  }
})

test('box settings: remote nodes are optional, the API key is not, and the relay’s other settings carry over', () => {
  const hash = hashToken('some-secret')
  const alone = parseBoxConfig({ BROWSERBAY_API_KEY: API_KEY })
  assert.deepEqual(alone.remoteEnrollmentSecrets, [], 'a box has its own node')
  assert.equal(alone.port, 8788)
  assert.equal(alone.maxAcquireWaitMs, 60_000)

  const withRemote = parseBoxConfig({
    BROWSERBAY_API_KEY: API_KEY,
    BROWSERBAY_ENROLLMENT_SECRETS: `edge:${hash}`,
    PORT: '9000',
    BROWSERBAY_MAX_ACQUIRE_WAIT_MS: '5000'
  })
  assert.deepEqual(withRemote.remoteEnrollmentSecrets, [{ id: 'edge', sha256: hash }])
  assert.equal(withRemote.port, 9000)
  assert.equal(withRemote.maxAcquireWaitMs, 5000)

  assert.throws(() => parseBoxConfig({}), /Invalid configuration/)
  assert.throws(() => parseBoxConfig({ BROWSERBAY_API_KEY: 'short' }), /Invalid configuration/)
  assert.throws(
    () => parseBoxConfig({ BROWSERBAY_API_KEY: API_KEY, BROWSERBAY_ENROLLMENT_SECRETS: 'not-a-pair' }),
    /name:sha256hex/
  )
  // A stand-alone relay, unlike a box, still needs at least one node allowed to join.
  assert.throws(() => parseEnrollmentSecrets(''), /at least one/)
})

const TENANT_A = 'tenant-a-key-0123456789'
const TENANT_B = 'tenant-b-key-0123456789'
const apiKeys = [
  { id: 'a', sha256: hashToken(TENANT_A), namespace: 'a', maxSlots: 2 },
  { id: 'b', sha256: hashToken(TENANT_B), namespace: 'b' }
]
const as = (key: string, base: string, path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...init.headers }
  })
const acquireAs = (key: string, base: string, runId: string) =>
  as(key, base, RELAY_PATHS.slots, { method: 'POST', body: JSON.stringify({ runId, maxLifetimeSeconds: 600 }) })

test('API keys: name:sha256[:namespace[:quota]] entries, each name, hash and namespace used once', () => {
  const [h1, h2] = [hashToken('one'), hashToken('two')]
  assert.deepEqual(parseApiKeys(`ci:${h1}, billing:${h2.toUpperCase()}:billing:5, web:${hashToken('3')}:web`), [
    { id: 'ci', sha256: h1 },
    { id: 'billing', sha256: h2, namespace: 'billing', maxSlots: 5 },
    { id: 'web', sha256: hashToken('3'), namespace: 'web' }
  ])
  assert.deepEqual(parseApiKeys(''), [])
  for (const bad of [
    'nohash',
    `ci:short`,
    `:${h1}`,
    `bad name:${h1}`,
    `ci:${h1}:bad ns`,
    `ci:${h1}::5`,
    `ci:${h1}:ns:-1`,
    `ci:${h1}:ns:many`,
    `ci:${h1}:ns:5:extra`,
    `ci:${h1},ci:${h2}`,
    `a:${h1},b:${h1}`,
    `a:${h1}:ns,b:${h2}:ns`
  ]) {
    assert.throws(() => parseApiKeys(bad), /BROWSERBAY_API_KEYS/, bad)
  }
})

test('API key settings: the plain key and the keyed list combine, and one of them is required', () => {
  const hash = hashToken('s')
  const secrets = { BROWSERBAY_ENROLLMENT_SECRETS: `n:${hash}` }
  const both = parseRelayConfig({
    ...secrets,
    BROWSERBAY_API_KEY: API_KEY,
    BROWSERBAY_API_KEYS: `billing:${hashToken('b')}:billing:2`
  })
  assert.deepEqual(both.apiKeys, [
    { id: 'default', sha256: hashToken(API_KEY) },
    { id: 'billing', sha256: hashToken('b'), namespace: 'billing', maxSlots: 2 }
  ])
  assert.equal(parseRelayConfig({ ...secrets, BROWSERBAY_API_KEYS: `ci:${hashToken('c')}` }).apiKeys.length, 1)
  assert.equal(parseBoxConfig({ BROWSERBAY_API_KEYS: `ci:${hashToken('c')}` }).apiKeys.length, 1)
  assert.throws(() => parseRelayConfig(secrets), /Invalid relay configuration: BROWSERBAY_API_KEY/)
  assert.throws(() => parseBoxConfig({}), /Invalid configuration: BROWSERBAY_API_KEY/)
  assert.throws(
    () => parseBoxConfig({ BROWSERBAY_API_KEY: API_KEY, BROWSERBAY_API_KEYS: `default:${hashToken('x')}` }),
    /same id: default/
  )
  assert.throws(() => parseBoxConfig({ BROWSERBAY_API_KEYS: 'not-a-key' }), /name:sha256hex/)
  // An empty BROWSERBAY_API_KEY (platforms and Compose pass empty variables) is "not set", not a too-short key.
  const keyed = { BROWSERBAY_API_KEY: '', BROWSERBAY_API_KEYS: `ci:${hashToken('c')}:ci:5` }
  assert.deepEqual(parseBoxConfig(keyed).apiKeys, [{ id: 'ci', sha256: hashToken('c'), namespace: 'ci', maxSlots: 5 }])
  assert.deepEqual(parseRelayConfig({ ...keyed, ...secrets }).apiKeys.length, 1)
  assert.throws(() => parseBoxConfig({ BROWSERBAY_API_KEY: '' }), /BROWSERBAY_API_KEY: Required/)
  // The quota rule is the one `browserbay key` uses: a whole number, and a namespace to count in.
  assert.throws(() => parseApiKeys(`ci:${hashToken('c')}:ci:1000000`), /whole number of 0 or more/)
  assert.throws(() => parseApiKeys(`ci:${hashToken('c')}::5`), /needs a namespace/)
  // A quota of 0 is a key for tunnels only; it still needs a namespace, and other spellings of a number are refused.
  assert.deepEqual(parseApiKeys(`ops:${hashToken('o')}:ops:0`), [
    { id: 'ops', sha256: hashToken('o'), namespace: 'ops', maxSlots: 0 }
  ])
  assert.deepEqual(parseApiKeys(`ci:${hashToken('c')}:ci:1`)[0]!.maxSlots, 1)
  assert.throws(() => parseApiKeys(`ops:${hashToken('o')}::0`), /needs a namespace/)
  for (const quota of ['00', '01', '-1', '1.5'])
    assert.throws(() => parseApiKeys(`ci:${hashToken('c')}:ci:${quota}`), /whole number of 0 or more/, quota)
  assert.throws(() => createRelayServer({ enrollmentSecrets: ENROLLMENTS }), /apiKey/)
})

test('API keys: a namespaced key only creates, lists and releases its own namespace’s slots', async () => {
  const { relay, base, wsBase } = await startRelay({ apiKey: API_KEY, apiKeys })
  const node = await connectNode(wsBase, { maxContexts: 10 })
  try {
    await node.welcomed()
    // Outside its namespace, or without one, is refused: the prefix is the whole of the rule.
    for (const runId of ['b:job', 'job', 'a', 'a-job', 'A:job', 'a:b:job'.replace('a:', 'x:')]) {
      assert.equal((await acquireAs(TENANT_A, base, runId)).status, 403, runId)
    }
    const mine = (await (await acquireAs(TENANT_A, base, 'a:job')).json()) as { slotId: string; token: string }
    const theirs = (await (await acquireAs(TENANT_B, base, 'b:job')).json()) as { slotId: string; token: string }
    const unrestricted = (await (await createSlot(base, { runId: 'plain', maxLifetimeSeconds: 600 })).json()) as {
      slotId: string
    }
    assert.ok(mine.slotId && theirs.slotId && unrestricted.slotId)

    const runIdsFor = async (key: string) =>
      ((await (await as(key, base, RELAY_PATHS.slots)).json()) as { slots: Array<{ runId: string }> }).slots
        .map((slot) => slot.runId)
        .sort()
    assert.deepEqual(await runIdsFor(TENANT_A), ['a:job'])
    assert.deepEqual(await runIdsFor(TENANT_B), ['b:job'])
    assert.deepEqual(await runIdsFor(API_KEY), ['a:job', 'b:job', 'plain'], 'an unrestricted key sees everything')

    // Nodes are the operator's: a tenant is told no, the unrestricted key is not.
    assert.equal((await as(TENANT_A, base, RELAY_PATHS.nodes)).status, 403)
    assert.equal((await as(API_KEY, base, RELAY_PATHS.nodes)).status, 200)

    // Releasing another namespace's slot answers like a slot that does not exist, and leaves it alone.
    for (const id of [theirs.slotId, unrestricted.slotId, 'no-such-slot']) {
      assert.equal((await as(TENANT_A, base, RELAY_PATHS.slot(id), { method: 'DELETE' })).status, 204)
    }
    assert.deepEqual(await runIdsFor(API_KEY), ['a:job', 'b:job', 'plain'])
    assert.equal((await as(TENANT_A, base, RELAY_PATHS.slot(mine.slotId), { method: 'DELETE' })).status, 204)
    assert.deepEqual(await runIdsFor(API_KEY), ['b:job', 'plain'])

    // A key cannot be used as a slot token, nor the reverse, and a wrong key is still plainly unauthorized.
    assert.equal((await as('wrong-key-wrong-key-1', base, RELAY_PATHS.slots)).status, 401)
    assert.equal((await as(TENANT_A, base, RELAY_PATHS.slot(theirs.slotId))).status, 404)
  } finally {
    node.close()
    await relay.close()
  }
})

test('API keys: the quota counts a namespace’s live slots, including ones still being created', async () => {
  const { relay, base, wsBase } = await startRelay({ apiKeys, maxAcquireWaitMs: 5000 })
  const node = await connectNode(wsBase, { maxContexts: 10, confirm: false })
  try {
    await node.welcomed()
    // The node has not confirmed anything yet, so both of these are in flight; a third must already be over quota.
    const first = acquireAs(TENANT_A, base, 'a:1')
    const second = acquireAs(TENANT_A, base, 'a:2')
    await until(() => node.held.size === 2, 'both creates to reach the node')
    assert.equal((await acquireAs(TENANT_A, base, 'a:3')).status, 429)
    for (const create of node.held.values())
      node.control.send(JSON.stringify({ t: 'context.created', reqId: create.reqId }))
    const created = await Promise.all([first, second])
    assert.deepEqual(
      created.map((response) => response.status),
      [201, 201]
    )
    assert.equal((await acquireAs(TENANT_A, base, 'a:3')).status, 429, 'two live slots fill a quota of two')

    // Releasing one makes room again.
    const { slotId } = (await created[0]!.json()) as { slotId: string }
    assert.equal((await as(TENANT_A, base, RELAY_PATHS.slot(slotId), { method: 'DELETE' })).status, 204)
    node.held.clear()
    const again = acquireAs(TENANT_A, base, 'a:3')
    await until(() => node.held.size === 1, 'the create to reach the node')
    for (const create of node.held.values())
      node.control.send(JSON.stringify({ t: 'context.created', reqId: create.reqId }))
    assert.equal((await again).status, 201)
  } finally {
    node.close()
    await relay.close()
  }
})

test('a node can say one of its contexts ended, and only its own: the relay drops the slot at once', async () => {
  const { relay, base, wsBase } = await startRelay()
  const one = await connectNode(wsBase, { nodeId: 'n1', maxContexts: 1 })
  const two = await connectNode(wsBase, { nodeId: 'n2', maxContexts: 1 })
  try {
    await Promise.all([one.welcomed(), two.welcomed()])
    const a = (await (await createSlot(base, { runId: 'a', maxLifetimeSeconds: 600 })).json()) as {
      slotId: string
      nodeId: string
    }
    const b = (await (await createSlot(base, { runId: 'b', maxLifetimeSeconds: 600 })).json()) as {
      slotId: string
      nodeId: string
    }
    assert.notEqual(a.nodeId, b.nodeId)
    const [mine, theirs] = a.nodeId === 'n1' ? [one, two] : [two, one]

    // A node cannot end a slot that lives on another node, nor one that does not exist.
    theirs.control.send(JSON.stringify({ t: 'context.ended', slotId: a.slotId, reason: 'not mine' }))
    mine.control.send(JSON.stringify({ t: 'context.ended', slotId: 'no-such-slot', reason: 'x' }))
    await wait(100)
    assert.equal(relay.registry.listSlots().length, 2)

    mine.control.send(JSON.stringify({ t: 'context.ended', slotId: a.slotId, reason: 'its browser ended' }))
    await until(() => relay.registry.listSlots().length === 1, 'the slot to be dropped')
    assert.deepEqual(
      relay.registry.listSlots().map((slot) => slot.slotId),
      [b.slotId]
    )

    // A heartbeat that still mentions it (the node had not caught up) does not bring it back.
    mine.heartbeat([{ slotId: a.slotId, runId: 'a', tokenHash: hashToken('x'), createdAt: new Date().toISOString() }])
    await wait(100)
    assert.deepEqual(
      relay.registry.listSlots().map((slot) => slot.slotId),
      [b.slotId]
    )
    // And the freed place is usable at once.
    assert.equal((await createSlot(base, { runId: 'c', maxLifetimeSeconds: 600 })).status, 201)
  } finally {
    one.close()
    two.close()
    await relay.close()
  }
})

// ---- slot options: what a slot asks of its browser ----------------------------------------------------------------

const PROXY = {
  server: 'http://proxy.example.com:8080',
  username: 'user',
  password: 'hunter2-proxy-password',
  bypass: '*.internal.test'
}

test('a slot can ask for a proxy, a time zone, a language and a node: the node is told, the response says what it has, nothing is logged', async () => {
  const lines: string[] = []
  const { relay, base, wsBase } = await startRelay({
    logger: {
      info: (message, fields) => lines.push(JSON.stringify({ message, fields })),
      warn: (m, f) => lines.push(JSON.stringify({ m, f }))
    }
  })
  const node = await connectNode(wsBase, { features: ['proxy', 'locale'], labels: ['home', 'eu'] })
  try {
    await node.welcomed()
    const response = await createSlot(base, {
      runId: 'run-options',
      maxLifetimeSeconds: 600,
      proxy: PROXY,
      timezone: 'europe/berlin',
      locale: 'de-de',
      nodeLabels: ['home']
    })
    assert.equal(response.status, 201)
    const slot = (await response.json()) as { slotId: string; applied: string[] }
    assert.deepEqual(slot.applied, ['proxy', 'timezone', 'locale', 'nodeLabels'])

    const created = node.received.find((message) => message.t === 'context.create')
    assert.ok(created && created.t === 'context.create')
    assert.deepEqual(
      created.options,
      { proxy: PROXY, timezone: 'Europe/Berlin', locale: 'de-DE' },
      'what the node acts on, checked and in the system’s spelling; the labels are the relay’s own business'
    )
    assert.ok(!('nodeLabels' in created) && !JSON.stringify(created.options).includes('nodeLabels'))

    // The password is in the frame to the node and nowhere else: not in the registry, the listings or the logs.
    const everywhere = [
      JSON.stringify(relay.registry.listSlots()),
      JSON.stringify(relay.registry.getSlot(slot.slotId)),
      JSON.stringify(relay.registry.listNodes()),
      lines.join('\n')
    ].join('\n')
    assert.ok(!everywhere.includes(PROXY.password), 'the relay does not keep or log a proxy password')
  } finally {
    node.close()
    await relay.close()
  }
})

test('a plain slot is as it always was: a frame without options, and nothing applied', async () => {
  const { relay, base, wsBase } = await startRelay()
  const node = await connectNode(wsBase, { features: ['proxy'] })
  try {
    await node.welcomed()
    const response = await createSlot(base)
    assert.equal(response.status, 201)
    assert.deepEqual(((await response.json()) as { applied: string[] }).applied, [])
    const created = node.received.find((message) => message.t === 'context.create')!
    assert.ok(!('options' in created), 'an older node reads this frame as it always did')
  } finally {
    node.close()
    await relay.close()
  }
})

test('a request the relay cannot make sense of is a 400 that says what is wrong, and never repeats a password', async () => {
  const { relay, base } = await startRelay()
  try {
    const base600 = { runId: 'r', maxLifetimeSeconds: 600 }
    for (const [extra, expected] of [
      [{ surprise: true }, /Unknown field "surprise"/],
      [{ proxy: 'http://proxy.example.com:8080' }, /proxy must be an object/],
      [{ proxy: { server: 'http://127.0.0.1:8080', password: PROXY.password, username: 'u' } }, /loopback/],
      [{ proxy: { server: `http://u:${PROXY.password}@proxy.example.com:8080` } }, /proxy\.server must be/],
      [{ proxy: { server: 'http://p.example.com:1', password: PROXY.password } }, /needs proxy\.username/],
      [{ timezone: 'Mars/Olympus' }, /timezone/],
      [{ locale: 'en_US' }, /locale/],
      [{ nodeLabels: 'home' }, /list of labels/],
      [{ nodeLabels: ['a b'] }, /label is letters/]
    ] as const) {
      const response = await createSlot(base, { ...base600, ...extra })
      assert.equal(response.status, 400, JSON.stringify(extra))
      const body = (await response.json()) as { error: string; message: string }
      assert.equal(body.error, 'invalid_request')
      assert.match(body.message, expected)
      assert.ok(!body.message.includes(PROXY.password), 'the message does not repeat a password')
    }
    // The plain mistakes keep their plain answer.
    assert.deepEqual(await (await createSlot(base, { runId: '', maxLifetimeSeconds: 600 })).json(), {
      error: 'invalid_request'
    })
  } finally {
    await relay.close()
  }
})

test('a slot that no connected node could ever serve is 422 at once, and says why; with no node connected it waits as always', async () => {
  const { relay, base, wsBase } = await startRelay({ unsupportedGraceMs: 0 })
  try {
    // Nobody is connected: that is "no capacity" (a node may be on its way), not "unsupported".
    assert.equal((await createSlot(base, { runId: 'a', maxLifetimeSeconds: 600, proxy: PROXY })).status, 503)

    const plain = await connectNode(wsBase, { nodeId: 'old' }) // a node that predates options: no features
    await plain.welcomed()
    const started = Date.now()
    const proxy = await createSlot(base, { runId: 'b', maxLifetimeSeconds: 600, proxy: PROXY, waitMs: 5000 })
    assert.equal(proxy.status, 422)
    assert.ok(Date.now() - started < 1500, 'at once, not after the wait')
    const body = (await proxy.json()) as { error: string; message: string }
    assert.equal(body.error, 'unsupported')
    assert.match(body.message, /No node offers proxy/)
    assert.equal(
      plain.received.filter((message) => message.t === 'context.create').length,
      0,
      'the old node was never asked to make a slot without its proxy'
    )

    const label = await createSlot(base, { runId: 'c', maxLifetimeSeconds: 600, nodeLabels: ['residential'] })
    assert.equal(label.status, 422)
    assert.match(((await label.json()) as { message: string }).message, /No node carries the label residential/)

    // A plain slot is still served by that node.
    assert.equal((await createSlot(base, { runId: 'd', maxLifetimeSeconds: 600 })).status, 201)
    plain.close()
  } finally {
    await relay.close()
  }
})

test('a node that is exclusive takes only the slots that ask for its label', async () => {
  const { relay, base, wsBase } = await startRelay({ unsupportedGraceMs: 0 })
  const home = await connectNode(wsBase, { nodeId: 'home', labels: ['home'], exclusive: true, features: ['proxy'] })
  try {
    await home.welcomed()
    const plain = await createSlot(base, { runId: 'a', maxLifetimeSeconds: 600 })
    assert.equal(plain.status, 422)
    assert.match(
      ((await plain.json()) as { message: string }).message,
      /only takes slots that ask for one of its labels/
    )

    const asked = await createSlot(base, { runId: 'b', maxLifetimeSeconds: 600, nodeLabels: ['home'] })
    assert.equal(asked.status, 201)
    assert.equal(((await asked.json()) as { nodeId: string }).nodeId, 'home')

    // Another node takes the ordinary slots, and the exclusive one is left to the asking.
    const open = await connectNode(wsBase, { nodeId: 'open' })
    await open.welcomed()
    const ordinary = await createSlot(base, { runId: 'c', maxLifetimeSeconds: 600 })
    assert.equal(((await ordinary.json()) as { nodeId: string }).nodeId, 'open')
    open.close()
  } finally {
    home.close()
    await relay.close()
  }
})

const ConfigErrorLike = (error: unknown) => (error as Error).name === 'ConfigError'

test('relay settings: an enrollment secret can carry the labels its nodes may have, and make them exclusive', () => {
  const hash = hashToken('s')
  assert.deepEqual(parseEnrollmentSecrets(`org1:${hash}:site-org1:exclusive, org2:${hash}:site-org2+eu`), [
    { id: 'org1', sha256: hash, labels: ['site-org1'], exclusive: true },
    { id: 'org2', sha256: hash, labels: ['site-org2', 'eu'] }
  ])
  assert.deepEqual(parseEnrollmentSecrets(`open:${hash}:`), [{ id: 'open', sha256: hash }])
  for (const bad of [
    `a:${hash}::exclusive`,
    `a:${hash}:x:sometimes`,
    `a:${hash}:bad label`,
    `a:${hash}:x:exclusive:more`
  ]) {
    assert.throws(() => parseEnrollmentSecrets(bad), ConfigErrorLike, bad)
  }
})

test('a node gets only the labels its enrollment secret carries, so it cannot take another site’s slots', async () => {
  const org1 = 'org1-enrollment-secret-01'
  const org2 = 'org2-enrollment-secret-01'
  const warnings: Array<[string, Record<string, unknown> | undefined]> = []
  const { relay, base, wsBase } = await startRelay({
    unsupportedGraceMs: 0,
    enrollmentSecrets: [
      { id: 'org1', sha256: hashToken(org1), labels: ['site-org1'], exclusive: true },
      { id: 'org2', sha256: hashToken(org2), labels: ['site-org2'], exclusive: true }
    ],
    logger: { warn: (message, fields) => warnings.push([message, fields]) }
  })
  // org2's node claims org1's label as well as its own, and says it is not exclusive.
  const greedy = await connectNode(wsBase, { secret: org2, nodeId: 'org2-node', labels: ['site-org2', 'site-org1'] })
  try {
    await greedy.welcomed()
    const forOrg1 = await createSlot(base, { runId: 'r1', maxLifetimeSeconds: 600, nodeLabels: ['site-org1'] })
    assert.equal(forOrg1.status, 422, 'no node may carry org1’s label')
    assert.ok(
      warnings.some(([message, fields]) => /does not carry/.test(message) && String(fields?.labels) === 'site-org1')
    )
    const plain = await createSlot(base, { runId: 'r2', maxLifetimeSeconds: 600 })
    assert.equal(plain.status, 422, 'the secret makes the node exclusive whatever it says')
    const forOrg2 = await createSlot(base, { runId: 'r3', maxLifetimeSeconds: 600, nodeLabels: ['site-org2'] })
    assert.equal(forOrg2.status, 201)

    // A node that declares no labels gets its secret's.
    const quiet = await connectNode(wsBase, { secret: org1, nodeId: 'org1-node' })
    await quiet.welcomed()
    const node = relay.registry.listNodes().find((entry) => entry.nodeId === 'org1-node')!
    assert.deepEqual([node.labels, node.exclusive], [['site-org1'], true])
    quiet.close()
  } finally {
    greedy.close()
    await relay.close()
  }
})

test('a node whose enrollment secret was revoked cannot join again, and its slots are not adopted', async () => {
  const first = await startRelay()
  const report: NodeContextReport = {
    slotId: 'slot-1',
    runId: 'run-1',
    tokenHash: hashToken('t'),
    createdAt: new Date().toISOString()
  }
  const node = await connectNode(first.wsBase, { contexts: [report] })
  await node.welcomed()
  assert.equal(first.relay.registry.listSlots().length, 1)
  node.close()
  await first.relay.close()

  // The relay starts again without the secret.
  const second = await startRelay({ enrollmentSecrets: [{ id: 'other', sha256: hashToken('another-secret-0001') }] })
  try {
    const again = await connectNode(second.wsBase, { contexts: [report] })
    assert.equal(await again.closed, CLOSE.unauthorized)
    assert.deepEqual(second.relay.registry.listSlots(), [])
  } finally {
    await second.relay.close()
  }
})

test('a slot held to its hosts goes only to a node that can hold it, which is told the list', async () => {
  const { relay, base, wsBase } = await startRelay({ unsupportedGraceMs: 0 })
  const shared = await connectNode(wsBase, { nodeId: 'shared', features: ['proxy'] })
  try {
    await shared.welcomed()
    const refused = await createSlot(base, { runId: 'a', maxLifetimeSeconds: 600, allowHosts: ['portal.example.com'] })
    assert.equal(refused.status, 422)

    const holding = await connectNode(wsBase, { nodeId: 'holding', features: ['proxy', 'locale', 'allow-hosts'] })
    await holding.welcomed()
    const created = await createSlot(base, {
      runId: 'b',
      maxLifetimeSeconds: 600,
      allowHosts: ['portal.example.com', '*.insurer.test', '127.0.0.1:18300']
    })
    assert.equal(created.status, 201)
    const body = (await created.json()) as { nodeId: string; applied: string[] }
    assert.deepEqual([body.nodeId, body.applied], ['holding', ['allowHosts']])
    const asked = holding.received.find((message) => message.t === 'context.create')
    assert.deepEqual(asked && 'options' in asked ? asked.options : undefined, {
      allowHosts: ['portal.example.com', '*.insurer.test', '127.0.0.1:18300']
    })

    const bad = await createSlot(base, { runId: 'c', maxLifetimeSeconds: 600, allowHosts: ['http://x'] })
    assert.equal(bad.status, 400)
    holding.close()
  } finally {
    shared.close()
    await relay.close()
  }
})

test('the node list says what each node can do, what it is called and whether it is kept for its labels', async () => {
  const { relay, base, wsBase } = await startRelay()
  const node = await connectNode(wsBase, {
    nodeId: 'labelled',
    features: ['proxy', 'locale', 'bad feature', 5 as never],
    labels: ['home', 'no good', 'eu'],
    exclusive: true
  })
  const plain = await connectNode(wsBase, { nodeId: 'plain' })
  try {
    await node.welcomed()
    await plain.welcomed()
    const { nodes } = (await (await rest(base, RELAY_PATHS.nodes)).json()) as {
      nodes: Array<{ nodeId: string; features: string[]; labels: string[]; exclusive: boolean }>
    }
    const labelled = nodes.find((entry) => entry.nodeId === 'labelled')!
    assert.deepEqual(labelled.features, ['proxy', 'locale'], 'what is not a feature name is dropped')
    assert.deepEqual(labelled.labels, ['home', 'eu'], 'and what is not a label')
    assert.equal(labelled.exclusive, true)
    const bare = nodes.find((entry) => entry.nodeId === 'plain')!
    assert.deepEqual([bare.features, bare.labels, bare.exclusive], [[], [], false])
  } finally {
    node.close()
    plain.close()
    await relay.close()
  }
})

// ---- Web Bot Auth: the key directory and which nodes sign with it ------------------------------------------------------

const RELAY_KEY = generateSigningKey()
const OTHER_KEY = generateSigningKey()

test('the relay publishes its public key, to anyone, signed over the host that asked, and only when it has a key', async () => {
  const { relay, base } = await startRelay({ webBotAuthKey: RELAY_KEY.privateJwk })
  try {
    // No API key: a site reads this, and a site has none.
    const response = await fetch(`${base}${DIRECTORY_PATH}`, { headers: { host: 'box.example.com' } })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), DIRECTORY_MEDIA_TYPE)
    const body = (await response.json()) as { keys: Array<Record<string, string>> }
    assert.deepEqual(body, { keys: [{ kty: 'OKP', crv: 'Ed25519', x: RELAY_KEY.publicJwk.x, kid: RELAY_KEY.keyid }] })
    assert.ok(!JSON.stringify(body).includes(JSON.parse(RELAY_KEY.privateJwk).d), 'the private half is not in it')
    assert.match(
      response.headers.get('signature-input')!,
      new RegExp(`keyid="${RELAY_KEY.keyid}".*tag="http-message-signatures-directory"`)
    )
    assert.match(response.headers.get('signature')!, /^sig1=:[A-Za-z0-9+/=]+:$/)
    assert.equal(relay.webBotAuthKeyId, RELAY_KEY.keyid)
    // Nothing else is open: the API still wants its key.
    assert.equal((await fetch(`${base}/v1/slots`)).status, 401)
  } finally {
    await relay.close()
  }

  const bare = await startRelay()
  try {
    assert.equal(
      (await fetch(`${bare.base}${DIRECTORY_PATH}`)).status,
      401,
      'no key, no directory: the path is just another one that wants the API key'
    )
    assert.equal(bare.relay.webBotAuthKeyId, undefined)
  } finally {
    await bare.relay.close()
  }
  assert.throws(
    () => createRelayServer({ apiKey: API_KEY, enrollmentSecrets: ENROLLMENTS, webBotAuthKey: 'not a key' }),
    /JSON Web Key/
  )
})

test('a slot that asks to be signed goes only to a node signing with the key the relay publishes; one that asks not to is not put on one that always signs', async () => {
  const { relay, base, wsBase } = await startRelay({ webBotAuthKey: RELAY_KEY.privateJwk, unsupportedGraceMs: 0 })
  const wrongKey = await connectNode(wsBase, {
    nodeId: 'wrong-key',
    features: ['sign', `wba-key:${OTHER_KEY.keyid}`, 'unsigned']
  })
  const unsigned = await connectNode(wsBase, { nodeId: 'unsigned', features: ['unsigned'] })
  try {
    await wrongKey.welcomed()
    await unsigned.welcomed()
    // The only node that signs signs with a key this relay does not publish: its signatures would not verify.
    const refused = await createSlot(base, { runId: 'a', maxLifetimeSeconds: 600, signRequests: true })
    assert.equal(refused.status, 422)
    assert.match(
      ((await refused.json()) as { message: string }).message,
      /No node offers signing with the key this relay publishes/
    )
    assert.equal(wrongKey.received.filter((m) => m.t === 'context.create').length, 0)

    const right = await connectNode(wsBase, { nodeId: 'right', features: ['sign', `wba-key:${RELAY_KEY.keyid}`] })
    await right.welcomed()
    const signed = await createSlot(base, { runId: 'b', maxLifetimeSeconds: 600, signRequests: true })
    assert.equal(signed.status, 201)
    const slot = (await signed.json()) as { nodeId: string; applied: string[] }
    assert.equal(slot.nodeId, 'right')
    assert.deepEqual(slot.applied, ['signRequests'])
    const created = right.received.find((m) => m.t === 'context.create')
    assert.deepEqual(
      created && created.t === 'context.create' ? created.options : null,
      { signRequests: true },
      'the node is told, as an option'
    )

    // `false` goes to a node that can leave a slot unsigned: not the one that always signs.
    const off = await createSlot(base, { runId: 'c', maxLifetimeSeconds: 600, signRequests: false })
    assert.equal(off.status, 201)
    assert.equal(
      ((await off.json()) as { nodeId: string }).nodeId,
      'wrong-key',
      'the least loaded of the nodes that can: right (always) is not one of them'
    )
    right.close()
  } finally {
    wrongKey.close()
    unsigned.close()
    await relay.close()
  }
})

test('without a key of its own a relay asks nothing of a node’s key: any node that signs will do', async () => {
  const { relay, base, wsBase } = await startRelay({ unsupportedGraceMs: 0 })
  const node = await connectNode(wsBase, { nodeId: 'signs', features: ['sign', `wba-key:${OTHER_KEY.keyid}`] })
  try {
    await node.welcomed()
    assert.equal(
      (await createSlot(base, { runId: 'a', maxLifetimeSeconds: 600, signRequests: true })).status,
      201,
      'the directory may be hosted elsewhere'
    )
    const refused = await createSlot(base, { runId: 'b', maxLifetimeSeconds: 600, signRequests: 'yes' })
    assert.equal(refused.status, 400)
    assert.match(((await refused.json()) as { message: string }).message, /signRequests must be true or false/)
  } finally {
    node.close()
    await relay.close()
  }
})

test('relay settings: BROWSERBAY_WEB_BOT_AUTH_KEY is checked at start-up, for the relay and the box, and is optional', () => {
  const env = { BROWSERBAY_API_KEY: 'k'.repeat(16), BROWSERBAY_ENROLLMENT_SECRETS: `n:${'0'.repeat(64)}` }
  assert.equal(parseRelayConfig(env).webBotAuthKey, undefined)
  assert.equal(
    parseRelayConfig({ ...env, BROWSERBAY_WEB_BOT_AUTH_KEY: '  ' }).webBotAuthKey,
    undefined,
    'blank is not set'
  )
  assert.equal(
    parseRelayConfig({ ...env, BROWSERBAY_WEB_BOT_AUTH_KEY: RELAY_KEY.privateJwk }).webBotAuthKey,
    RELAY_KEY.privateJwk
  )
  assert.throws(() => parseRelayConfig({ ...env, BROWSERBAY_WEB_BOT_AUTH_KEY: 'nope' }), /JSON Web Key/)
  assert.throws(
    () =>
      parseRelayConfig({
        ...env,
        BROWSERBAY_WEB_BOT_AUTH_KEY: JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: 'AA' })
      }),
    /private key/
  )
  const box = { BROWSERBAY_API_KEY: 'k'.repeat(16) }
  assert.equal(
    parseBoxConfig({ ...box, BROWSERBAY_WEB_BOT_AUTH_KEY: RELAY_KEY.privateJwk }).webBotAuthKey,
    RELAY_KEY.privateJwk
  )
  assert.equal(parseBoxConfig(box).webBotAuthKey, undefined)
})

test('a node that refuses a slot is a 422 at once, with its words quoted in the relay’s own sentence; a node that is only full is not', async () => {
  const { relay, base, wsBase } = await startRelay({ unsupportedGraceMs: 0 })
  const node = await connectNode(wsBase, { refuse: 'This node does not have that time zone' })
  try {
    await node.welcomed()
    const started = Date.now()
    const response = await createSlot(base, { runId: 'zone', maxLifetimeSeconds: 600, waitMs: 5000 })
    assert.equal(response.status, 422)
    assert.deepEqual(await response.json(), {
      error: 'unsupported',
      message: 'A node cannot make this slot as asked: "This node does not have that time zone"'
    })
    assert.ok(Date.now() - started < 2000, 'not after the wait')
    assert.equal(relay.registry.listSlots().length, 0)
  } finally {
    node.close()
    await relay.close()
  }
})
