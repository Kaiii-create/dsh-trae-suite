/**
 * Which models the picker offers.
 *
 * THE PROBLEM: the Trae directory holds ~90 models. A picker that opens with 90
 * rows is not a feature, it is a wall — the useful ones are buried, and every
 * choice costs a scroll. The user picks a handful and works from that.
 *
 * THREE STATES, each deliberate:
 *
 * - `enabledModelIds` is EMPTY: the user has not chosen yet. The adapter offers a
 *   small curated set instead of everything. A first run must not start at 90.
 * - `enabledModelIds` is NON-EMPTY: exactly those rows, in directory order. A
 *   model that left the directory is simply absent — the stored id is kept so
 *   re-enabling after the directory returns is free, but it is not offered.
 * - `catalogVisible` is false: nothing is offered at all (the user can turn the
 *   provider off without disabling the plugin, which keeps authorization alive).
 */

/**
 * The set a fresh install offers.
 *
 * Chosen for breadth of capability rather than for being new: a flash tier, a
 * strong general tier, a coding tier, and a big-context tier. Matched by exact id
 * and dropped silently when the directory does not serve it, because a curated
 * id that upstream retired must not leave a blank picker.
 */
export const COMMON_MODEL_IDS = [
  'glm-5.3-flash',
  'deepseek-v4.1-flash',
  'DeepSeek-V4-Pro',
  'glm-5.2',
  'kimi-k2.5',
  'Doubao-Seed-Code',
  'qwen-3.6-plus',
  'minimax-m2.7',
]

/**
 * The models to offer, given the roster and the saved selection.
 *
 * `models` is the directory order: filtering preserves it, so the picker shows
 * the provider's own ordering rather than one this code invents.
 */
export function selectModels(models, config = {}) {
  const enabled = Array.isArray(config.enabledModelIds) ? config.enabledModelIds : []
  if (config.catalogVisible === false) return []
  if (enabled.length > 0) {
    const wanted = new Set(enabled)
    const chosen = models.filter((model) => wanted.has(model.id))
    // A selection that matches nothing (every chosen id retired upstream) falls
    // back to the common set rather than an empty picker: an empty picker reads
    // as "the plugin is broken".
    if (chosen.length > 0) return chosen
  }
  const common = new Set(COMMON_MODEL_IDS)
  const curated = models.filter((model) => common.has(model.id))
  return curated.length > 0 ? curated : models.slice(0, COMMON_MODEL_IDS.length)
}

/** Whether a model is offered under the current selection. */
export function isModelOffered(modelId, models, config = {}) {
  return selectModels(models, config).some((model) => model.id === modelId)
}

/**
 * The full catalog, shaped for the settings page.
 *
 * Each row carries whether it is currently offered, so the page can render a
 * checkbox list without re-implementing the selection rule. `selected` says
 * whether the user has made an explicit choice (as opposed to the curated
 * default), which the page shows as a hint.
 */
export function catalogForPage(models, config = {}) {
  const offered = new Set(selectModels(models, config).map((model) => model.id))
  const explicit = Array.isArray(config.enabledModelIds) && config.enabledModelIds.length > 0
  return {
    explicit,
    rows: models.map((model) => ({
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      creditMultiplier: model.creditMultiplier,
      multimodal: model.multimodal,
      function: model.function,
      offered: offered.has(model.id),
    })),
  }
}
