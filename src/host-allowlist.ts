/**
 * The hosts a slot may reach (`allowHosts`), and the one place that says what an entry is and what it matches.
 *
 * An entry is `name`, `*.domain` (any name under it, not the domain itself), an IP address, or any of those with `:port`. Without a
 * port, every port matches. A name is matched as written, in lower case; an address only as an address, so `127.1` and
 * `127.0.0.1` are the same entry and a name that resolves to an address does not match the address's entry.
 */
import { isIP } from 'node:net'

export const ALLOW_HOSTS_LIMITS = { maxEntries: 64, maxLength: 260 } as const

export interface AllowEntry {
  kind: 'name' | 'suffix' | 'ip'
  /** Lower case. An IPv6 address without brackets, in the URL parser's spelling. */
  host: string
  port?: number
}

const ENTRY = /^(\*\.)?(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?)(?::(\d{1,5}))?$/

/** A host as a URL parser reads it (lower case, punycode, an address in its one spelling), or undefined when it is not one. */
export function canonicalHost(host: string): string | undefined {
  const text = isIP(host) === 6 ? `[${host}]` : host
  let parsed: URL
  try {
    parsed = new URL(`http://${text}/`)
  } catch {
    return undefined
  }
  if (parsed.port || parsed.username || parsed.password) return undefined
  const name = parsed.hostname.replace(/\.$/, '')
  return name.startsWith('[') ? name.slice(1, -1) : name
}

/** One entry, or undefined when it is not one. */
export function parseAllowEntry(text: string): AllowEntry | undefined {
  if (typeof text !== 'string' || text.length === 0 || text.length > ALLOW_HOSTS_LIMITS.maxLength) return undefined
  const bareIPv6 = isIP(text) === 6
  const match = bareIPv6 ? undefined : ENTRY.exec(text)
  if (!bareIPv6 && !match) return undefined
  const wildcard = Boolean(match?.[1])
  const host = canonicalHost(bareIPv6 ? text : match![2]!)
  if (!host) return undefined
  const port = match?.[3] === undefined ? undefined : Number(match[3])
  if (port !== undefined && (port < 1 || port > 65_535)) return undefined
  const ip = isIP(host) !== 0
  if (wildcard && (ip || !host.includes('.'))) return undefined
  return { kind: ip ? 'ip' : wildcard ? 'suffix' : 'name', host, ...(port === undefined ? {} : { port }) }
}

/** Whether a destination (a host as a URL parser reads it, and a port) is one the entries allow. */
export function allows(entries: AllowEntry[], host: string, port: number): boolean {
  const ip = isIP(host) !== 0
  return entries.some((entry) => {
    if (entry.port !== undefined && entry.port !== port) return false
    if (entry.kind === 'ip') return ip && entry.host === host
    if (ip) return false
    return entry.kind === 'name' ? entry.host === host : host.endsWith(`.${entry.host}`)
  })
}
