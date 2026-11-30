/**
 * Plugin configuration.
 *
 * `engineEnabled` is the only volatile field: DSH projects volatile fields into the
 * Plugins form and into the composer switch, and reading it on every use is
 * what makes the switch take effect immediately instead of remounting.
 *
 * Everything else mirrors the keys the bundle row already sets, so the loader
 * validates them instead of dropping them.
 */
import Schema from '@deepseek-ai/schemastery'

const ReviewChainEntry = Schema.object({
  provider: Schema.string(),
  model: Schema.string(),
  reasoningEffort: Schema.string(),
})

export const Config = Schema.object({
  /** Evolution Engine master switch. Off means stock DSH behaviour. */
  // Named apart from the loader's own `enabled` so toggling the plugin in
  // Plugin Manager cannot flip the user's EE switch as a side effect.
  engineEnabled: Schema.boolean().default(true).volatile(),

  /** `full` keeps each rule verbatim; `summary` keeps its first sentence. */
  promptStyle: Schema.string().default('full'),

  /** Resident process. Off on a fresh install: a stranger should opt in. */
  daemon: Schema.boolean().default(false),
  daemonIntervalMs: Schema.number().default(15000),
  daemonMaxRestarts: Schema.number().default(5),

  /** Rewrite each user instruction once before the agent reads it. */
  // Off on a fresh install: the rewriter is personal, not the product.
  strengthen: Schema.string().default('off'),
  /** `task` rewrites only instructions; `all` rewrites discussion too. */
  strengthenMode: Schema.string().default('task'),
  /** Shorter messages (acks, one-liners) go through untouched. */
  strengthenMinChars: Schema.number().default(12),
  /** Cap the strengthened instruction, not the user's original. */
  strengthenMaxChars: Schema.number().default(700),
  /** The filter must never stall a turn. */
  strengthenTimeoutMs: Schema.number().default(12000),

  /** observe records and reviews but installs nothing; auto installs. */
  mode: Schema.string().default('auto'),
  policy: Schema.string().default('b'),
  maxActivePatches: Schema.number().default(6),
  maxPromptPatches: Schema.number().default(3),
  maxPromptChars: Schema.number().default(400),
  persist: Schema.boolean().default(true),
  watchCalls: Schema.number().default(8),
  // A session rule must not become a machine-wide rule without a human click.
  autoPromote: Schema.boolean().default(false),
  autoPromoteAfter: Schema.number().default(2),
  globalPromote: Schema.boolean().default(false),
  globalPromoteAfter: Schema.number().default(2),

  review: Schema.object({
    chain: Schema.array(ReviewChainEntry).default([
      { provider: 'siliconflow', model: 'deepseek-ai/DeepSeek-V4.1-Flash', reasoningEffort: 'low' },
      { provider: 'deepseek-account', model: 'deepseek-flash' },
    ]),
    maxTokens: Schema.number().default(800),
    timeoutMs: Schema.number().default(20000),
    maxSignalRows: Schema.number().default(12),
  }).default({}),
})
