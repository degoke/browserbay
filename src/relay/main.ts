import { jsonLog as log } from '../log.js'
import { parseRelayConfig } from './config.js'
import { createRelayServer } from './server.js'

/**
 * Runs the relay as a process: `browserbay relay`. It needs no database, cache or browser, only BROWSERBAY_API_KEY and
 * BROWSERBAY_ENROLLMENT_SECRETS (and PORT and BROWSERBAY_HOST). Run it as a single instance: the nodes' sockets live in this process.
 */
export async function runRelay(env: NodeJS.ProcessEnv = process.env) {
  const config = parseRelayConfig(env)
  const relay = createRelayServer({
    apiKeys: config.apiKeys,
    enrollmentSecrets: config.enrollmentSecrets,
    maxAcquireWaitMs: config.maxAcquireWaitMs,
    tunnelKeys: config.tunnelKeys,
    webBotAuthKey: config.webBotAuthKey,
    logger: { info: log('info'), warn: log('warn') }
  })
  const port = await relay.listen(config.port, config.host)
  log('info')('browserbay relay listening', {
    port,
    ...(config.host ? { host: config.host } : {}),
    enrollments: config.enrollmentSecrets.map((entry) => entry.id),
    ...(relay.webBotAuthKeyId ? { webBotAuthKeyId: relay.webBotAuthKeyId } : {})
  })

  const shutdown = async () => {
    await relay.close()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
  return relay
}
