/**
 * Turn Guard: count durable assistant model turns per live session and run a
 * manual compaction shortly before a provider-side turn limit rejects the next
 * request. The count derives only from committed `assistant/message` events, so
 * it survives restart and matches what the provider counts. Per-provider
 * overrides decide whether and where guarding applies. Providers default to
 * OFF; the settings page turns them on.
 *
 * Diagnostics go to the session log through appendPluginRecord so they are
 * observable in the UI, not only to a possibly-unredirected stdout logger.
 */

import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Resolve an engine-owned package from the running host, not the plugin dir. */
function hostModuleEntry(name) {
  const anchors = [process.argv[1], import.meta.url].filter((anchor) => anchor && (isAbsolute(anchor) || anchor.startsWith('file:')))
  for (const anchor of anchors) {
    const resolver = createRequire(anchor)
    const candidates = [resolver]
    try { candidates.push(createRequire(resolver.resolve('@deepseek-ai/dsh-base/package.json'))) } catch {}
    for (const candidate of candidates) {
      let entry
      try { entry = candidate.resolve('@deepseek-ai/' + name) } catch { continue }
      return entry
    }
  }
}

const entry = hostModuleEntry('schemastery')
const Schema = entry ? (await import(pathToFileURL(entry).href)).default : undefined

// The settings service publishes this Host config as a writable Remote
// namespace. Without registering it, the Client page exists but describe()
// cannot find `turn-guard`.
export const inject = ['settings']

/** One provider route's guard policy. */
function editable(schema) {
  return typeof schema?.volatile === 'function' ? schema.volatile() : schema
}

function routePolicySchema() {
  return Schema.object({
    enabled: Schema.boolean().description('Whether guarding applies to this provider.').default(false),
    turnLimit: Schema.natural().description('Turn count that triggers one compaction for this provider.').default(90),
  })
}

export const Config = Schema
  ? Schema.object({
      enabled: editable(Schema.boolean().description('Master switch for the whole plugin.').default(true)),
      turnLimit: editable(Schema.natural().description('Default turn count that triggers one compaction.').default(90)),
      rearmAfter: editable(Schema.natural().description('Further turns after a compaction before guarding again.').default(20)),
      minTurns: editable(Schema.natural().description('Skip sessions younger than this many turns.').default(10)),
      // Mark the whole map editable so the page can add/remove provider keys
      // and update a provider policy in one atomic settings.update patch.
      providers: editable(Schema.dict(routePolicySchema()).description('Per-provider switches and limits; a provider absent from the map is NOT guarded.').default({})),
    })
  : undefined

/** Read the current provider route of one session from its latest durable header. */
function routeOf(session) {
  try {
    const context = session.requestContext()
    if (context?.provider) return { provider: String(context.provider), model: context.model ? String(context.model) : '' }
  } catch {}
  return { provider: '', model: '' }
}

export function apply(ctx, config) {
  let effectiveConfig = {
    enabled: config?.enabled !== false,
    turnLimit: config?.turnLimit ?? 90,
    rearmAfter: config?.rearmAfter ?? 20,
    minTurns: config?.minTurns ?? 10,
    providers: config?.providers && typeof config.providers === 'object' ? config.providers : {},
  }

  // Register the namespace used by the settings page and keep the live guard
  // policy in sync with edits made there. The fallback branch keeps this plugin
  // compatible with older settings-service builds that only expose configure.
  ctx.inject(['settings'], (sctx) => {
    const settings = sctx?.settings
    if (!settings) return
    try {
      if (typeof settings.register === 'function') {
        const scope = settings.register('turn-guard', Config, {
          base: { ...effectiveConfig },
        })
        const sync = (next) => {
          if (!next || typeof next !== 'object') return
          effectiveConfig = {
            ...effectiveConfig,
            ...next,
            providers: next.providers && typeof next.providers === 'object'
              ? next.providers
              : effectiveConfig.providers,
          }
        }
        sync(scope.get())
        scope.watch(sync)
      } else if (typeof settings.configure === 'function') {
        sctx.effect(() => settings.configure({ auto: false }, ctx.fiber))
      }
    } catch (error) {
      ctx.logger.warn('turn-guard: settings namespace registration failed: %s', error)
    }
  })

  /** session id -> count of durable assistant turns */
  const counts = new Map()
  /** session id -> turn count at the last successful compaction */
  const compactedAt = new Map()
  /** session ids whose threshold crossing is already queued */
  const pending = new Set()

  /** Resolve the effective policy for one session's current provider route. */
  function policyFor(session) {
    if (effectiveConfig.enabled === false) return null
    const route = routeOf(session)
    if (!route.provider) return null
    const override = effectiveConfig.providers?.[route.provider]
    // Default OFF: only providers explicitly enabled are guarded.
    if (!override || override.enabled !== true) return null
    const turnLimit = override.turnLimit ?? effectiveConfig.turnLimit
    if (turnLimit <= 0) return null
    return { provider: route.provider, turnLimit }
  }

  /** Whether the counted turns cross the guard threshold. */
  function crossesThreshold(sessionId, session) {
    const next = counts.get(sessionId) ?? 0
    const policy = policyFor(session)
    if (!policy) return false
    if (next < Math.max(effectiveConfig.minTurns, policy.turnLimit)) return false
    if (pending.has(sessionId)) return false
    const last = compactedAt.get(sessionId)
    if (last !== undefined && next - last < effectiveConfig.rearmAfter) return false
    return true
  }

  const disposeStatusListener = ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle') return
    const sessionId = String(agent.session?.id ?? '')
    if (!sessionId) return
    if (!crossesThreshold(sessionId, agent.session)) return
    pending.add(sessionId)
    void compact(agent, counts.get(sessionId) ?? 0)
  })

  const disposeSessionEventListener = ctx.on('session/event', (session, event) => {
    if (event?.type !== 'assistant/message') return
    counts.set(String(session.id), (counts.get(String(session.id)) ?? 0) + 1)
  })

  async function compact(agent, atTurn) {
    const sessionId = String(agent.session.id)
    const controller = new AbortController()
    try {
      const compaction = ctx.get('compaction')
      if (!compaction) {
        ctx.logger.warn('turn-guard: no compaction service mounted')
        return
      }
      const result = await compaction.compactNow(agent, controller.signal)
      if (result !== null) {
        compactedAt.set(sessionId, atTurn)
        ctx.logger.info('turn-guard compacted session %s at turn %d (%d items, ~%d tokens)', sessionId, atTurn, result.shadowedSeqs.length, result.shadowedTokenCount)
      } else {
        ctx.logger.info('turn-guard reached turn %d of session %s but found no compactable history', atTurn, sessionId)
      }
    } catch (error) {
      ctx.logger.warn('turn-guard compaction failed for session %s: %s', sessionId, error)
    } finally {
      pending.delete(sessionId)
    }
  }

  ctx.effect(() => {
    disposeStatusListener()
    disposeSessionEventListener()
  }, 'turn-guard lifecycle')
}
