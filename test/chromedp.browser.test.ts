/**
 * chromedp against real Chromium and the whole path (client, relay, node), on both isolations. chromedp sends
 * `Target.setDiscoverTargets` on every page session while it sets up a tab, and waits for a popup through the target events on
 * that session. The Go program is test/chromedp. Needs Go; skipped without it, except in CI. Skipped unless
 * PLAYWRIGHT_BROWSER_TESTS=1.
 */
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { enabled, serve, startBox } from './support.js'

const PROGRAM = fileURLToPath(new URL('./chromedp/', import.meta.url))

const hasGo = (() => {
  try {
    execFileSync('go', ['version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()
if (enabled && !hasGo && process.env.CI) throw new Error('The chromedp browser test needs Go in CI')

/** A page with a title and a link that opens a popup, as a portal opens a document in a new tab. */
async function site() {
  return serve((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end(
      request.url === '/popup'
        ? '<!doctype html><title>the popup</title><body>popup</body>'
        : '<!doctype html><title>reached by chromedp</title><a id="popup" href="/popup" target="_blank">open</a>'
    )
  })
}

function runChromedp(binary: string, cdpUrl: string, pageUrl: string, token: string) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    execFile(
      binary,
      [cdpUrl, pageUrl],
      { env: { ...process.env, BROWSERBAY_TOKEN: token }, timeout: 90_000 },
      (error, stdout, stderr) => resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr })
    )
  })
}

for (const isolation of ['context', 'process'] as const) {
  test(
    `chromedp drives a slot (${isolation} isolation): it navigates, reads the title, and follows a popup`,
    { skip: !enabled || !hasGo },
    async () => {
      const build = await mkdtemp(join(tmpdir(), 'browserbay-chromedp-'))
      const binary = join(build, 'chromedp')
      execFileSync('go', ['build', '-o', binary, '.'], { cwd: PROGRAM, stdio: 'inherit' })
      const box = await startBox({ isolation })
      const { server, origin } = await site()
      try {
        const slot = await box.acquire(`chromedp-${isolation}`)
        // Another run on the same box: chromedp must never be told of its tab.
        const other = await box.acquire(`other-${isolation}`)
        const result = await runChromedp(binary, slot.cdpUrl, `${origin}/`, slot.token)
        assert.equal(result.code, 0, result.stderr)
        assert.deepEqual(result.stdout.trim().split('\n'), ['reached by chromedp', 'the popup'])
        assert.ok(!box.logs.some((line) => line.startsWith('A session-level command was refused')), box.logs.join('\n'))
        await other.release()
        await slot.release()
      } finally {
        server.close()
        await box.close()
        await rm(build, { recursive: true, force: true })
      }
    }
  )
}
