import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { z } from 'zod'
import { ConfigError, LABEL_LIMITS, NAME_PATTERN, quotaProblem } from '../protocol.js'
import { parseSigningKey } from '../web-bot-auth.js'
import type { ApiKeyEntry, EnrollmentSecret } from './server.js'

/**
 * `name:sha256hex[:labels[:exclusive]]`, comma-separated: one per node (or group of nodes) allowed to join. Generate an entry
 * with `browserbay secret` and give the node the secret and the relay the hash.
 *
 * `labels` (joined with `+`) are the only labels a node with this secret may carry, and `exclusive` makes it take only slots
 * that ask for one of them. An entry without labels lets the node carry the labels it declares.
 *
 * `allowEmpty` is for a box that runs its own node and has no remote ones; a standalone relay needs at least one.
 */
export function parseEnrollmentSecrets(value: string, { allowEmpty = false } = {}): EnrollmentSecret[] {
  const bad = (why: string) =>
    new ConfigError(
      `BROWSERBAY_ENROLLMENT_SECRETS must be comma-separated name:sha256hex[:label+label[:exclusive]] entries (${why})`
    )
  const entries = value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part): EnrollmentSecret => {
      const [id = '', sha256 = '', labelText = '', flag = '', ...extra] = part.split(':').map((field) => field.trim())
      if (extra.length > 0) throw bad(`too many fields in "${id}"`)
      if (!NAME_PATTERN.test(id)) throw bad(`"${id}" is not a valid name`)
      if (!/^[0-9a-f]{64}$/i.test(sha256)) throw bad(`the hash for "${id}" is not a sha256 in hex`)
      const labels = labelText
        .split('+')
        .map((label) => label.trim())
        .filter(Boolean)
      if (labels.length > LABEL_LIMITS.maxPerNode)
        throw bad(`"${id}" names more than ${LABEL_LIMITS.maxPerNode} labels`)
      const badLabel = labels.find((label) => label.length > LABEL_LIMITS.maxLength || !NAME_PATTERN.test(label))
      if (badLabel !== undefined) throw bad(`"${badLabel}" is not a valid label`)
      if (flag && flag !== 'exclusive') throw bad(`"${flag}" is not "exclusive"`)
      if (flag && labels.length === 0) throw bad(`"${id}" is exclusive but names no label`)
      return {
        id,
        sha256: sha256.toLowerCase(),
        ...(labels.length > 0 ? { labels: [...new Set(labels)] } : {}),
        ...(flag ? { exclusive: true } : {})
      }
    })
  if (entries.length === 0 && !allowEmpty)
    throw new ConfigError('BROWSERBAY_ENROLLMENT_SECRETS needs at least one entry')
  return entries
}

/**
 * `name:sha256hex[:namespace[:quota]]`, comma-separated: one per service allowed to create browsers. Make an entry with
 * `browserbay key <name>`. A key with a `namespace` can only create, see and release slots whose run id starts with
 * `<namespace>:`; `quota` caps how many slots that namespace holds at once, so it needs a namespace to count in
 * (`name:hash::5` is refused). A quota of `0` is a key for tunnels only (BROWSERBAY_TUNNEL_KEYS): it acquires no slot. Names, hashes and namespaces must each be unique across the entries.
 */
export function parseApiKeys(value: string): ApiKeyEntry[] {
  const bad = (why: string) =>
    new ConfigError(`BROWSERBAY_API_KEYS must be comma-separated name:sha256hex[:namespace[:quota]] entries (${why})`)
  const entries = value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part): ApiKeyEntry => {
      const [id = '', sha256 = '', namespace = '', quota = '', ...extra] = part.split(':').map((field) => field.trim())
      if (extra.length > 0) throw bad(`too many fields in "${id}"`)
      if (!NAME_PATTERN.test(id)) throw bad(`"${id}" is not a valid name`)
      if (!/^[0-9a-f]{64}$/i.test(sha256)) throw bad(`the hash for "${id}" is not a sha256 in hex`)
      if (namespace && !NAME_PATTERN.test(namespace)) throw bad(`"${namespace}" is not a valid namespace`)
      const quotaIssue = quota ? quotaProblem(quota, namespace) : undefined
      if (quotaIssue) throw bad(`"${id}": ${quotaIssue}`)
      return {
        id,
        sha256: sha256.toLowerCase(),
        ...(namespace ? { namespace } : {}),
        ...(quota ? { maxSlots: Number(quota) } : {})
      }
    })
  assertDistinct(entries)
  return entries
}

/** Two keys with the same name, hash or namespace could not be told apart in logs, quotas or access checks. */
function assertDistinct(entries: ApiKeyEntry[]) {
  for (const field of ['id', 'sha256', 'namespace'] as const) {
    const seen = new Set<string>()
    for (const entry of entries) {
      const value = entry[field]
      if (value === undefined) continue
      if (seen.has(value))
        throw new ConfigError(`BROWSERBAY_API_KEYS: more than one entry has the same ${field}: ${value}`)
      seen.add(value)
    }
  }
}

export interface TunnelGrant {
  /** The name of an API key (`default` for BROWSERBAY_API_KEY). */
  key: string
  /** The node labels it may open tunnels through. */
  labels: string[]
}

/**
 * `keyname:label+label`, comma-separated: which API keys may open tunnels, and through nodes with which labels. A key that is not
 * listed opens none. Each key name must be one the relay has.
 */
export function parseTunnelKeys(value: string, keys: ApiKeyEntry[]): TunnelGrant[] {
  const bad = (why: string) =>
    new ConfigError(`BROWSERBAY_TUNNEL_KEYS must be comma-separated keyname:label+label entries (${why})`)
  const grants = value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part): TunnelGrant => {
      const [key = '', labelText = '', ...extra] = part.split(':').map((field) => field.trim())
      if (extra.length > 0) throw bad(`too many fields in "${key}"`)
      if (!keys.some((entry) => entry.id === key)) throw bad(`"${key}" is not the name of an API key`)
      const labels = labelText
        .split('+')
        .map((label) => label.trim())
        .filter(Boolean)
      if (labels.length === 0) throw bad(`"${key}" names no label`)
      const badLabel = labels.find((label) => label.length > LABEL_LIMITS.maxLength || !NAME_PATTERN.test(label))
      if (badLabel !== undefined) throw bad(`"${badLabel}" is not a valid label`)
      return { key, labels: [...new Set(labels)] }
    })
  const seen = new Set<string>()
  for (const grant of grants) {
    if (seen.has(grant.key)) throw bad(`"${grant.key}" is listed more than once`)
    seen.add(grant.key)
  }
  return grants
}

const NO_KEY_PROBLEM = 'BROWSERBAY_API_KEY: Required (or BROWSERBAY_API_KEYS, to give each service its own)'

/**
 * Every key the relay accepts: BROWSERBAY_API_KEY (unrestricted, named `default`) and the BROWSERBAY_API_KEYS entries.
 * `prefix` is how the caller's error message starts, so each command words a missing setting the way it always did.
 */
function collectApiKeys(data: { BROWSERBAY_API_KEY?: string; BROWSERBAY_API_KEYS: string }, prefix: string) {
  const keys = parseApiKeys(data.BROWSERBAY_API_KEYS)
  if (data.BROWSERBAY_API_KEY) {
    keys.unshift({ id: 'default', sha256: createHash('sha256').update(data.BROWSERBAY_API_KEY).digest('hex') })
    assertDistinct(keys)
  }
  if (keys.length === 0) {
    throw new ConfigError(`${prefix}: ${NO_KEY_PROBLEM}`)
  }
  return keys
}

/** What is wrong, as one line. A missing API key comes first: it is the setting everyone has to make. */
function problemsOf(error: z.ZodError, env: NodeJS.ProcessEnv) {
  const problems = error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)
  if (!env.BROWSERBAY_API_KEY && !env.BROWSERBAY_API_KEYS?.trim()) problems.unshift(NO_KEY_PROBLEM)
  return problems.join('; ')
}

const relayEnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8788),
  /** The address to listen on. Empty means every interface. */
  BROWSERBAY_HOST: z.string().default(''),
  /** Optional on its own: BROWSERBAY_API_KEYS may be all there is. At least one of the two is checked after parsing. */
  BROWSERBAY_API_KEY: z.preprocess((value) => (value === '' ? undefined : value), z.string().min(16).optional()),
  BROWSERBAY_API_KEYS: z.string().default(''),
  BROWSERBAY_ENROLLMENT_SECRETS: z.string().min(1),
  BROWSERBAY_MAX_ACQUIRE_WAIT_MS: z.coerce.number().int().min(0).max(300_000).default(60_000),
  /** The private key (a JWK) whose public half the relay publishes for Web Bot Auth. Empty means it publishes none. */
  BROWSERBAY_WEB_BOT_AUTH_KEY: z.string().default(''),
  /** Which API keys may open tunnels, through nodes with which labels. Empty: none may. */
  BROWSERBAY_TUNNEL_KEYS: z.string().default('')
})

/** The listen address: an IP address or `localhost`, or undefined for every interface. */
function hostOf(text: string) {
  const host = text.trim().replace(/^\[(.*)\]$/, '$1')
  if (!host) return undefined
  if (host !== 'localhost' && isIP(host) === 0) {
    throw new ConfigError('BROWSERBAY_HOST must be an IP address (such as 127.0.0.1 or ::1) or localhost')
  }
  return host
}

/** The Web Bot Auth key, checked now so a bad one stops the process at start-up, or undefined for none. */
function webBotAuthKeyOf(text: string) {
  const key = text.trim()
  if (!key) return undefined
  parseSigningKey(key)
  return key
}

/** The relay's own settings. It has no database, cache or auth of its own: only these. */
export function parseRelayConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = relayEnvSchema.safeParse(env)
  if (!parsed.success) throw new ConfigError(`Invalid relay configuration: ${problemsOf(parsed.error, env)}`)
  const apiKeys = collectApiKeys(parsed.data, 'Invalid relay configuration')
  return {
    port: parsed.data.PORT,
    host: hostOf(parsed.data.BROWSERBAY_HOST),
    apiKeys,
    tunnelKeys: parseTunnelKeys(parsed.data.BROWSERBAY_TUNNEL_KEYS, apiKeys),
    enrollmentSecrets: parseEnrollmentSecrets(parsed.data.BROWSERBAY_ENROLLMENT_SECRETS),
    maxAcquireWaitMs: parsed.data.BROWSERBAY_MAX_ACQUIRE_WAIT_MS,
    webBotAuthKey: webBotAuthKeyOf(parsed.data.BROWSERBAY_WEB_BOT_AUTH_KEY)
  }
}

const boxEnvSchema = relayEnvSchema.extend({
  /** Optional here: a box has its own node, so remote nodes are an extra, not a requirement. */
  BROWSERBAY_ENROLLMENT_SECRETS: z.string().default('')
})

/** The all-in-one box's relay settings: the relay's, with remote nodes optional (`browserbay start`). */
export function parseBoxConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = boxEnvSchema.safeParse(env)
  if (!parsed.success) throw new ConfigError(`Invalid configuration: ${problemsOf(parsed.error, env)}`)
  const apiKeys = collectApiKeys(parsed.data, 'Invalid configuration')
  return {
    port: parsed.data.PORT,
    host: hostOf(parsed.data.BROWSERBAY_HOST),
    apiKeys,
    tunnelKeys: parseTunnelKeys(parsed.data.BROWSERBAY_TUNNEL_KEYS, apiKeys),
    remoteEnrollmentSecrets: parseEnrollmentSecrets(parsed.data.BROWSERBAY_ENROLLMENT_SECRETS, { allowEmpty: true }),
    maxAcquireWaitMs: parsed.data.BROWSERBAY_MAX_ACQUIRE_WAIT_MS,
    webBotAuthKey: webBotAuthKeyOf(parsed.data.BROWSERBAY_WEB_BOT_AUTH_KEY)
  }
}
