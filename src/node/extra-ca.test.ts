import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromiumArgs } from './chromium.js'
import { readExtraCa, spkiHashes } from './extra-ca.js'
import { parseNodeSettings } from './main.js'

/** A test authority, and its SPKI hash as `openssl x509 -pubkey | openssl pkey -pubin -outform der | sha256 | base64` gives it. */
const CA = `-----BEGIN CERTIFICATE-----
MIIBnjCCAUWgAwIBAgIUaRv/NXhkTNdfpTQnhstfpHc1elcwCgYIKoZIzj0EAwIw
HTEbMBkGA1UEAwwSYnJvd3NlcmJheSB0ZXN0IENBMB4XDTI2MTIyMDEzMDE1MFoX
DTM2MTIxNzEzMDE1MFowHTEbMBkGA1UEAwwSYnJvd3NlcmJheSB0ZXN0IENBMFkw
EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE5C1+Epr2w7CZ2PNoxWr+sg1spdyx10Z7
SHyTeiCZbTXHEWFyr+mVzNakAhp7Ti3sTEDRdQhAllREP4aO7V8jWqNjMGEwHQYD
VR0OBBYEFMzVOauia/EvTwYgXCPfD75ess8DMB8GA1UdIwQYMBaAFMzVOauia/Ev
TwYgXCPfD75ess8DMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgIEMAoG
CCqGSM49BAMCA0cAMEQCIDP0ruZ/MKHmkwbJblh65oNS0qqxH9MBXU4LJvCSolNj
AiAvXw5JvjgCYMF0SmH+DG5smC14GD501s1VIk14la/s8Q==
-----END CERTIFICATE-----`
const CA_SPKI = 'ml0FuI+aBrm1Y5xiOxPqo2dFiMON3EQPfXQaYuzaMWU='

test('extra CA: the SPKI hash of each certificate in a PEM file, as Chromium spells it', () => {
  assert.deepEqual(spkiHashes(CA), [CA_SPKI])
  assert.deepEqual(spkiHashes(`${CA}\n${CA}\n`), [CA_SPKI], 'once each')
  assert.throws(() => spkiHashes('not a certificate'), /no PEM certificate/)
  assert.throws(() => spkiHashes('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----'))
})

test('extra CA: BROWSERBAY_EXTRA_CA_FILE is read at start-up, and a file that is missing or bad stops the node', () => {
  const dir = mkdtempSync(join(tmpdir(), 'browserbay-ca-'))
  const good = join(dir, 'ca.pem')
  const bad = join(dir, 'bad.pem')
  writeFileSync(good, CA)
  writeFileSync(bad, 'nothing here')
  assert.deepEqual(readExtraCa(undefined), [])
  assert.deepEqual(readExtraCa(' '), [])
  assert.deepEqual(parseNodeSettings({ BROWSERBAY_EXTRA_CA_FILE: good }).trustedSpki, [CA_SPKI])
  assert.deepEqual(parseNodeSettings({}).trustedSpki, [])
  assert.throws(() => parseNodeSettings({ BROWSERBAY_EXTRA_CA_FILE: join(dir, 'missing.pem') }), /cannot be read/)
  assert.throws(() => parseNodeSettings({ BROWSERBAY_EXTRA_CA_FILE: bad }), /not usable/)
})

test('extra CA: Chromium is told the hashes, and nothing when there are none', () => {
  const args = chromiumArgs({ profileDir: '/p', trustedSpki: [CA_SPKI, 'other='] })
  assert.ok(args.includes(`--ignore-certificate-errors-spki-list=${CA_SPKI},other=`))
  assert.ok(!chromiumArgs({ profileDir: '/p' }).some((arg) => arg.startsWith('--ignore-certificate-errors')))
})
