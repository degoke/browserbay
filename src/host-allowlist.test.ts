import assert from 'node:assert/strict'
import test from 'node:test'
import { allows, canonicalHost, parseAllowEntry, type AllowEntry } from './host-allowlist.js'

const list = (...entries: string[]) => entries.map((entry) => parseAllowEntry(entry)!) as AllowEntry[]

test('allowlist entries: names, *.domains and addresses, with or without a port, in one spelling', () => {
  assert.deepEqual(parseAllowEntry('Portal.Hygeia.NG'), { kind: 'name', host: 'portal.hygeia.ng' })
  assert.deepEqual(parseAllowEntry('*.leadway.example:443'), { kind: 'suffix', host: 'leadway.example', port: 443 })
  assert.deepEqual(parseAllowEntry('127.1:18300'), { kind: 'ip', host: '127.0.0.1', port: 18300 })
  assert.deepEqual(parseAllowEntry('[::1]:80'), { kind: 'ip', host: '::1', port: 80 })
  assert.deepEqual(parseAllowEntry('0:0:0:0:0:0:0:1'), { kind: 'ip', host: '::1' })
  for (const bad of [
    '',
    '*',
    '*.com.',
    'a b',
    'http://a.b',
    'a.b/x',
    'a.b:0',
    'a.b:70000',
    '*.10.0.0.1',
    'user@a.b',
    '[::1'
  ]) {
    assert.equal(parseAllowEntry(bad), undefined, bad)
  }
})

test('allowlist matching: a name as written, a wildcard below its domain, an address only as an address', () => {
  const entries = list('portal.hygeia.ng', '*.leadway.example', '127.0.0.1:18300', '2001:db8::1')
  assert.equal(allows(entries, 'portal.hygeia.ng', 443), true)
  assert.equal(allows(entries, 'evil.portal.hygeia.ng', 443), false)
  assert.equal(allows(entries, 'a.b.leadway.example', 8443), true)
  assert.equal(allows(entries, 'leadway.example', 443), false, 'a wildcard is below the domain, not the domain')
  assert.equal(allows(entries, 'leadway.example.evil.com', 443), false)
  assert.equal(allows(entries, '127.0.0.1', 18300), true)
  assert.equal(allows(entries, '127.0.0.1', 18301), false, 'the port is part of the entry')
  assert.equal(allows(entries, canonicalHost('2001:0db8:0:0:0:0:0:1')!, 1), true)
  assert.equal(canonicalHost('0x7f000001'), '127.0.0.1')
  assert.equal(canonicalHost('A.B.'), 'a.b')
})
