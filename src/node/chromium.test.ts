import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromiumArgs, chromiumEnv, findChromium, slotBrowser } from './chromium.js'

test('chromium environment: what a browser needs passes, the box’s and the platform’s secrets do not', () => {
  const env = chromiumEnv({
    PATH: '/usr/bin',
    HOME: '/home/node',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'C.UTF-8',
    LC_TIME: 'en_GB',
    TZ: 'Europe/London',
    DISPLAY: ':99',
    LD_LIBRARY_PATH: '/usr/lib',
    HTTPS_PROXY: 'http://proxy:3128',
    no_proxy: 'localhost',
    // none of these
    BROWSERBAY_API_KEY: 'the-api-key-0123456789',
    BROWSERBAY_ENROLLMENT_SECRET: 'the-enrollment-secret',
    BROWSERBAY_ENROLLMENT_SECRETS: 'a:00',
    DATABASE_URL: 'postgres://user:password@host/db',
    AWS_SECRET_ACCESS_KEY: 'aws',
    RAILWAY_TOKEN: 'railway',
    FLY_API_TOKEN: 'fly',
    NODE_OPTIONS: '--require /x.js',
    PLAYWRIGHT_BROWSERS_PATH: '/ms-playwright'
  })
  assert.deepEqual(Object.keys(env).sort(), [
    'DISPLAY',
    'HOME',
    'HTTPS_PROXY',
    'LANG',
    'LC_ALL',
    'LC_TIME',
    'LD_LIBRARY_PATH',
    'PATH',
    'TZ',
    'no_proxy'
  ])
  assert.ok(!JSON.stringify(env).includes('0123456789') && !JSON.stringify(env).includes('password'))
  assert.deepEqual(chromiumEnv({}), {}, 'nothing in, nothing out')
})

test('chromium environment: an operator can pass named variables through, but never the box’s own', () => {
  const env = chromiumEnv({
    PATH: '/usr/bin',
    LIBGL_ALWAYS_SOFTWARE: '1',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    CUSTOM_CA_BUNDLE: '/etc/ca.pem',
    DATABASE_URL: 'postgres://user:password@host/db',
    BROWSERBAY_API_KEY: 'the-api-key-0123456789',
    BROWSERBAY_ENROLLMENT_SECRET: 'the-enrollment-secret',
    BROWSERBAY_CHROMIUM_ENV_PASSTHROUGH:
      ' LIBGL_ALWAYS_SOFTWARE, DBUS_SESSION_BUS_ADDRESS ,CUSTOM_CA_BUNDLE,BROWSERBAY_API_KEY,BROWSERBAY_ENROLLMENT_SECRET,not a name,'
  })
  assert.deepEqual(Object.keys(env).sort(), [
    'CUSTOM_CA_BUNDLE',
    'DBUS_SESSION_BUS_ADDRESS',
    'LIBGL_ALWAYS_SOFTWARE',
    'PATH'
  ])
  assert.ok(!JSON.stringify(env).includes('0123456789'), 'the API key is never passed, even when it is listed')
  assert.ok(!('DATABASE_URL' in env), 'and what is not listed stays out')
  assert.deepEqual(
    chromiumEnv({ BROWSERBAY_CHROMIUM_ENV_PASSTHROUGH: 'X' }),
    {},
    'a listed name that is not set adds nothing'
  )
})

test('chromium command line: DevTools on a pipe, no port; sandbox and display as asked', () => {
  const args = chromiumArgs({ profileDir: '/p' })
  assert.ok(args.includes('--remote-debugging-pipe'))
  assert.ok(!args.some((arg) => arg.startsWith('--remote-debugging-port')), 'no DevTools port for anything to reach')
  assert.ok(args.includes('--user-data-dir=/p'))
  assert.ok(args.includes('--headless=new'), 'headless unless told otherwise')
  assert.ok(args.includes('--no-sandbox'), 'a container rarely allows the sandbox, so it is off unless asked for')
  assert.equal(args.at(-1), 'about:blank')

  assert.ok(!chromiumArgs({ profileDir: '/p', sandbox: true }).includes('--no-sandbox'))
  for (const display of ['host', 'xvfb'] as const) {
    assert.ok(!chromiumArgs({ profileDir: '/p', display }).some((arg) => arg.startsWith('--headless')), display)
  }
})

test('chromium command line: what each display mode asks for', () => {
  const headless = chromiumArgs({ profileDir: '/p', display: 'headless' })
  assert.ok(headless.includes('--screen-info={1920x1080}'), 'a headless screen is not 800x600 inside a bigger window')
  assert.ok(
    !headless.includes('--disable-renderer-backgrounding'),
    'every headless page renders: nothing to keep awake'
  )
  assert.ok(!headless.includes('--ozone-platform=x11'))

  const xvfb = chromiumArgs({ profileDir: '/p', display: 'xvfb' })
  assert.ok(!xvfb.some((arg) => arg.startsWith('--screen-info')), 'a real (virtual) display has its own size')
  assert.ok(xvfb.includes('--ozone-platform=x11'), 'the virtual display, never the host compositor')
  for (const flag of [
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows'
  ]) {
    assert.ok(xvfb.includes(flag), `a headful tab that is not in front keeps painting: ${flag}`)
  }

  assert.ok(
    xvfb.includes('--enable-unsafe-swiftshader'),
    'a headful Chromium with no GPU has no WebGL at all without the software renderer'
  )
  assert.ok(!headless.includes('--enable-unsafe-swiftshader'), 'a headless one has software WebGL already')

  const host = chromiumArgs({ profileDir: '/p', display: 'host' })
  assert.ok(host.includes('--disable-renderer-backgrounding'))
  assert.ok(!host.includes('--enable-unsafe-swiftshader'), 'on the host’s own display software GL is the host’s call')
  assert.ok(!host.includes('--ozone-platform=x11'), 'on the host’s own display it is the host’s call')
})

test('chromium command line: navigator.webdriver is turned off unless the operator asks to keep it', () => {
  for (const display of ['headless', 'host', 'xvfb'] as const) {
    assert.ok(
      chromiumArgs({ profileDir: '/p', display }).includes('--disable-blink-features=AutomationControlled'),
      display
    )
    assert.ok(
      !chromiumArgs({ profileDir: '/p', display, hideWebdriver: false }).some((arg) =>
        arg.startsWith('--disable-blink-features')
      ),
      display
    )
  }
  assert.ok(
    !chromiumArgs({ profileDir: '/p' }).some((arg) => arg.startsWith('--user-agent')),
    'the user agent is never faked'
  )
})

test('chromium environment: a virtual display replaces the node’s own and drops the Wayland socket', () => {
  const env = { PATH: '/bin', DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XAUTHORITY: '/home/me/.Xauthority' }
  assert.deepEqual(chromiumEnv(env), env, 'without a virtual display the node’s own is what the browser gets')
  assert.deepEqual(chromiumEnv(env, { DISPLAY: ':7', XAUTHORITY: '/tmp/x/Xauthority' }), {
    PATH: '/bin',
    DISPLAY: ':7',
    XAUTHORITY: '/tmp/x/Xauthority'
  })
  assert.ok(!('WAYLAND_DISPLAY' in chromiumEnv({ WAYLAND_DISPLAY: 'wayland-0' }, { DISPLAY: ':7', XAUTHORITY: '/x' })))
})

test('finding Chromium: an explicit path wins, then the image’s Playwright directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browserbay-find-'))
  try {
    assert.equal(
      findChromium({ BROWSERBAY_CHROMIUM_EXECUTABLE: '/custom/chrome', PLAYWRIGHT_BROWSERS_PATH: root }),
      '/custom/chrome'
    )
    assert.equal(findChromium({ PLAYWRIGHT_BROWSERS_PATH: root }), null, 'nothing installed')
    assert.equal(findChromium({ PLAYWRIGHT_BROWSERS_PATH: join(root, 'missing') }), null, 'no such directory')

    // Playwright's layout: <root>/chromium-<revision>/chrome-linux*/chrome. Other browsers in the directory are not it.
    for (const entry of [
      'chromium_headless_shell-1234/chrome-linux',
      'firefox-1/firefox',
      'chromium-1234/chrome-linux64'
    ]) {
      await mkdir(join(root, entry), { recursive: true })
    }
    await writeFile(join(root, 'chromium_headless_shell-1234/chrome-linux/chrome'), '')
    assert.equal(
      findChromium({ PLAYWRIGHT_BROWSERS_PATH: root }),
      null,
      'the headless shell is not the browser this wants'
    )
    await writeFile(join(root, 'chromium-1234/chrome-linux64/chrome'), '')
    await chmod(join(root, 'chromium-1234/chrome-linux64/chrome'), 0o755)
    assert.equal(findChromium({ PLAYWRIGHT_BROWSERS_PATH: root }), join(root, 'chromium-1234/chrome-linux64/chrome'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a slot held to its allowed hosts: its whole browser goes through the forwarder, and resolves no name itself', () => {
  const { args } = slotBrowser({ heldTo: 'socks5://127.4.5.6:4000' })
  assert.deepEqual(args, [
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--proxy-server=socks5://127.4.5.6:4000',
    '--proxy-bypass-list=<-loopback>',
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.4.5.6'
  ])
  assert.deepEqual(slotBrowser({}).args, [])
})
