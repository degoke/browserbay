/**
 * Plain TCP tunnels a node opens for the relay (BROWSERBAY_TUNNEL_ALLOW), so one install at a site serves its browsers and a
 * service's HTTPS to a host on the site's network.
 *
 * The node's operator lists the targets, each with a port. A target that is not on the list is refused. A name on the list is
 * resolved here, and an address it resolves to that is loopback, link-local or a metadata service (169.254.169.254,
 * fd00:ec2::254, 100.100.100.200) is refused, so a name cannot be pointed at the node itself or at its cloud's credentials. A private address is allowed: a host on the site's network is what a tunnel is for. An
 * address the list names itself is connected to as named.
 */
import { lookup as dnsLookup } from 'node:dns/promises'
import { connect, isIP, type Socket } from 'node:net'
import { allows, canonicalHost, parseAllowEntry, type AllowEntry } from '../host-allowlist.js'
import { isRefusedForTunnel } from '../proxy-address.js'

/** The target is not one this node opens tunnels to: asking again will not help. */
export class TunnelRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TunnelRefusedError'
  }
}

export interface TunnelHost {
  /** A connected socket to `host:port`, or a TunnelRefusedError, or an Error when it cannot be reached. */
  open(host: string, port: number): Promise<Socket>
}

export interface TunnelHostOptions {
  /** The operator's list: `name:port`, `*.domain:port` or `address:port`. */
  allow: string[]
  connectTimeoutMs?: number
  /** For tests: how a name becomes addresses. */
  lookup?: (host: string) => Promise<string[]>
  /** For tests: which resolved addresses are refused. Defaults to loopback, unspecified, link-local and metadata. */
  isForbidden?: (ip: string) => boolean
}

/** BROWSERBAY_TUNNEL_ALLOW, read: each entry must have a port. Throws an Error that says what to fix. */
export function parseTunnelAllow(text: string | undefined): string[] {
  const entries = (text ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  for (const entry of entries) {
    const parsed = parseAllowEntry(entry)
    if (!parsed || parsed.port === undefined) {
      throw new Error(
        `BROWSERBAY_TUNNEL_ALLOW: "${entry.slice(0, 60)}" is not a target: use host:port, *.domain:port or address:port`
      )
    }
  }
  return [...new Set(entries)]
}

const defaultLookup = async (host: string) =>
  (await dnsLookup(host, { all: true, verbatim: true })).map((entry) => entry.address)

export function createTunnelHost(options: TunnelHostOptions): TunnelHost {
  const { connectTimeoutMs = 10_000, lookup = defaultLookup, isForbidden = isRefusedForTunnel } = options
  const entries: AllowEntry[] = parseTunnelAllow(options.allow.join(',')).map((entry) => parseAllowEntry(entry)!)

  return {
    async open(requestedHost: string, port: number) {
      const host = canonicalHost(requestedHost)
      if (!host || !Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new TunnelRefusedError('The target is not a host and port')
      }
      if (!allows(entries, host, port)) throw new TunnelRefusedError('This node opens no tunnel to that target')
      let address = host
      if (!isIP(host)) {
        const addresses = await lookup(host).catch(() => [] as string[])
        if (addresses.length === 0) throw new Error('The target could not be found')
        const usable = addresses.find((candidate) => !isForbidden(candidate))
        if (!usable) throw new TunnelRefusedError('The target resolves to an address a tunnel may not use')
        address = usable
      }
      return new Promise<Socket>((resolve, reject) => {
        const socket = connect({ host: address, port })
        const timer = setTimeout(() => {
          socket.destroy()
          reject(new Error('The target did not accept the connection in time'))
        }, connectTimeoutMs)
        socket.once('connect', () => {
          clearTimeout(timer)
          socket.setNoDelay(true)
          resolve(socket)
        })
        socket.once('error', () => {
          clearTimeout(timer)
          reject(new Error('Could not connect to the target'))
        })
      })
    }
  }
}
