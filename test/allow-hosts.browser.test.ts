/**
 * `allowHosts` against real Chromium and the whole path (client, relay, node, forwarder). Skipped unless PLAYWRIGHT_BROWSER_TESTS=1.
 *
 * The allowed host is an address the list names itself (127.0.0.1 with a port), which is reached as named. Everything else on
 * the same machine is what a slot must not reach: another port, a name (`localhost`) that resolves to loopback, a host that
 * exists nowhere.
 */
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import { UnsupportedError } from '../src/client/index.js'
import { connect, enabled, serve, startBox } from './support.js'

/** A page that answers anyone, with CORS open, so a refused fetch is the slot's refusal and not the page's. */
const open = () =>
  serve((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html', 'access-control-allow-origin': '*' })
    response.end('<!doctype html><title>reachable</title>')
  })

test(
  'a slot held to its hosts reaches them and nothing else: no fetch, WebSocket or name',
  { skip: !enabled },
  async () => {
    const allowed = await open()
    const other = await open()
    const sockets = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise((resolve) => sockets.once('listening', resolve))
    const wsPort = (sockets.address() as AddressInfo).port
    const allowedPort = new URL(allowed.origin).port
    const otherPort = new URL(other.origin).port
    const pool = await startBox({ isolation: 'process' })
    try {
      const slot = await pool.acquire('held', { allowHosts: [`127.0.0.1:${allowedPort}`, `localhost:${otherPort}`] })
      const session = await connect(slot.cdpUrl, { headers: slot.headers })
      await session.page.goto(allowed.origin, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      assert.equal(await session.page.title(), 'reachable')

      const reaches = (url: string) =>
        session.page.evaluate(
          (target) =>
            fetch(target, { cache: 'no-store' }).then(
              () => true,
              () => false
            ),
          url
        )
      assert.equal(await reaches(`${allowed.origin}/again`), true, 'the allowed host, from the page')
      assert.equal(await reaches(other.origin), false, 'another port of the same address')
      assert.equal(await reaches(`http://localhost:${otherPort}/`), false, 'an allowed name that resolves to loopback')
      assert.equal(await reaches('http://nowhere.example.test/'), false, 'a name that is not on the list')

      const opens = await session.page.evaluate(
        (url) =>
          new Promise<boolean>((resolve) => {
            const socket = new WebSocket(url)
            socket.onopen = () => resolve(true)
            socket.onerror = () => resolve(false)
          }),
        `ws://127.0.0.1:${wsPort}/`
      )
      assert.equal(opens, false, 'a WebSocket to a host that is not on the list')
      assert.equal(sockets.clients.size, 0)

      // A context the client makes is held too, and may not name a proxy of its own.
      const extra = await session.browser.newContext()
      const page = await extra.newPage()
      await page.goto(allowed.origin, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      assert.equal(
        await page.evaluate(
          (url) =>
            fetch(url).then(
              () => true,
              () => false
            ),
          other.origin
        ),
        false,
        'a second context of the slot'
      )
      await assert.rejects(session.browser.newContext({ proxy: { server: 'direct://' } }), /allowed hosts/)
      await session.detach()
      await slot.release()
    } finally {
      await pool.close()
      allowed.server.close()
      other.server.close()
      sockets.close()
    }
  }
)

test('a node with a shared Chromium cannot hold a slot to its hosts, and says so', { skip: !enabled }, async () => {
  const pool = await startBox({ isolation: 'context' })
  try {
    await assert.rejects(pool.acquire('held', { allowHosts: ['example.com'] }), UnsupportedError)
  } finally {
    await pool.close()
  }
})
