/** ATRAC3plus gain-record planning and validation. */

import { GAIN_SLOT_COUNT } from '../../core/constants.js'

/**
 * Whether one coded gain record contains at least one transition.
 *
 * @param {object} record Record to inspect.
 * @returns {boolean} Whether the record is active.
 */
export function gainRecordIsActive(record) {
  return record.entries !== 0
}

/**
 * Whether either half of an adjacent-frame gain pair is active.
 *
 * @param {object} previous Previous-frame record.
 * @param {object} current Current-frame record.
 * @returns {boolean} Whether either record is active.
 */
export function gainRecordPairIsActive(previous, current) {
  return gainRecordIsActive(previous) || gainRecordIsActive(current)
}

/**
 * Delete one gain point in place while keeping the remaining fields compact.
 *
 * @param {object} record
 * @param {number} index
 * @param {number} count
 * @returns {number}
 */
function removeGainRecordEntry(record, index, count) {
  for (let source = index + 1; source < count; source++) {
    record.locations[source - 1] = record.locations[source]
    record.levels[source - 1] = record.levels[source]
  }
  record.entries = count - 1
  return count - 1
}

/**
 * Remove adjacent gain points whose selected field carries the same value.
 *
 * @param {object} record
 * @param {number} count
 * @param {string} field
 * @returns {number}
 */
function collapseAdjacentEqualGainField(record, count, field) {
  let index = 0
  while (index + 1 < count) {
    if (record[field][index] === record[field][index + 1]) {
      count = removeGainRecordEntry(record, index, count)
    } else {
      index++
    }
  }
  return count
}

/**
 * Canonicalize one record while preserving its profile-local carry.
 *
 * @param {object} record Record to normalize in place.
 * @param {number} defaultTailLevel Profile's implicit terminal level.
 * @param {boolean} clearInactiveSlots Whether to zero unused fixed slots.
 * @returns {object} The normalized record.
 */
export function normalizeGainRecord(
  record,
  defaultTailLevel,
  clearInactiveSlots
) {
  let count = Math.min(record.entries, GAIN_SLOT_COUNT)
  count = collapseAdjacentEqualGainField(record, count, 'levels')
  while (count > 0 && record.levels[count - 1] === defaultTailLevel) {
    count--
  }
  record.entries = count
  count = collapseAdjacentEqualGainField(record, count, 'locations')
  if (clearInactiveSlots) {
    record.locations.fill(0, count)
    record.levels.fill(0, count)
  }
  return record
}

/**
 * Return the common close-shape entry count, or `null` when not mergeable.
 *
 * @param {object} first First candidate record.
 * @param {object} second Second candidate record.
 * @param {number} maximumLocationDelta Allowed per-slot location delta.
 * @param {number} maximumLevelDelta Allowed per-slot level delta.
 * @returns {number|null} Common entry count when mergeable.
 */
export function closeGainRecordMergeCount(
  first,
  second,
  maximumLocationDelta,
  maximumLevelDelta
) {
  if (first.codedEquals(second)) return null
  const count = first.entries
  if (count === 0 || count !== second.entries || count > GAIN_SLOT_COUNT) {
    return null
  }
  for (let index = 0; index < count; index++) {
    if (
      Math.abs(first.locations[index] - second.locations[index]) >
        maximumLocationDelta ||
      Math.abs(first.levels[index] - second.levels[index]) > maximumLevelDelta
    ) {
      return null
    }
  }
  return count
}

/**
 * Merge slots into one earliest-location/highest-level record.
 *
 * @param {object} destination Record to update.
 * @param {object} source Peer record to merge.
 * @param {number} count Number of corresponding slots.
 * @returns {object} The updated destination.
 */
export function mergeGainRecordMinLocationMaxLevel(destination, source, count) {
  const limit = Math.min(count, GAIN_SLOT_COUNT)
  for (let index = 0; index < limit; index++) {
    destination.locations[index] = Math.min(
      destination.locations[index],
      source.locations[index]
    )
    destination.levels[index] = Math.max(
      destination.levels[index],
      source.levels[index]
    )
  }
  return destination
}

/**
 * Apply the same earliest-location/highest-level merge to both records.
 *
 * @param {object} first First record to update.
 * @param {object} second Second record to update.
 * @param {number} count Number of corresponding slots.
 * @returns {void}
 */
export function mergeGainRecordPairMinLocationMaxLevel(first, second, count) {
  mergeGainRecordMinLocationMaxLevel(first, second, count)
  const limit = Math.min(count, GAIN_SLOT_COUNT)
  for (let index = 0; index < limit; index++) {
    second.locations[index] = first.locations[index]
    second.levels[index] = first.levels[index]
  }
}

/**
 * Copy a longer peer location shape when all shared endpoints and drops agree.
 * `sourceIndices` is seven-entry caller-owned scratch.
 *
 * @param {object} destination Shorter record to update.
 * @param {object} source Longer peer record.
 * @param {number} maximumEndpointLevelDelta Allowed endpoint level delta.
 * @param {number} maximumAdjacentDropDelta Allowed adjacent-drop delta.
 * @param {Int32Array} sourceIndices Caller-owned match-index scratch.
 * @returns {boolean} Whether the source shape was copied.
 */
export function copyGainRecordLocationSupersetIfLevelShapeClose(
  destination,
  source,
  maximumEndpointLevelDelta,
  maximumAdjacentDropDelta,
  sourceIndices
) {
  const sourceCount = Math.min(source.entries, GAIN_SLOT_COUNT)
  const destinationCount = Math.min(destination.entries, GAIN_SLOT_COUNT)
  if (
    !(sourceIndices instanceof Int32Array) ||
    sourceIndices.length < GAIN_SLOT_COUNT
  ) {
    throw new RangeError('gain-record merge scratch must contain seven indices')
  }
  if (sourceCount <= destinationCount || destinationCount === 0) return false

  sourceIndices.fill(-1)
  let matchedCount = 0
  for (
    let destinationIndex = 0;
    destinationIndex < destinationCount;
    destinationIndex++
  ) {
    for (let sourceIndex = 0; sourceIndex < sourceCount; sourceIndex++) {
      if (
        source.locations[sourceIndex] ===
        destination.locations[destinationIndex]
      ) {
        if (matchedCount < GAIN_SLOT_COUNT) {
          sourceIndices[matchedCount] = sourceIndex
        }
        matchedCount++
      }
    }
  }

  const adjacentPairs = Math.max(0, matchedCount - 1)
  let matchingDrops = 0
  for (let index = 0; index < adjacentPairs; index++) {
    const sourceIndex = sourceIndices[index]
    const nextSourceIndex = sourceIndices[index + 1]
    if (
      sourceIndex < 0 ||
      nextSourceIndex < 0 ||
      sourceIndex >= sourceCount ||
      nextSourceIndex >= sourceCount ||
      index + 1 >= destinationCount
    ) {
      continue
    }
    const destinationDrop =
      destination.levels[index] - destination.levels[index + 1]
    const sourceDrop =
      source.levels[sourceIndex] - source.levels[nextSourceIndex]
    if (Math.abs(destinationDrop - sourceDrop) <= maximumAdjacentDropDelta) {
      matchingDrops++
    }
  }

  const firstDelta = Math.abs(source.levels[0] - destination.levels[0])
  const lastDelta = Math.abs(
    source.levels[sourceCount - 1] - destination.levels[destinationCount - 1]
  )
  if (
    firstDelta > maximumEndpointLevelDelta ||
    matchedCount <= 1 ||
    lastDelta > maximumEndpointLevelDelta ||
    matchingDrops !== adjacentPairs ||
    matchedCount !== sourceCount - 1
  ) {
    return false
  }
  destination.entries = sourceCount
  for (let index = 0; index < sourceCount; index++) {
    destination.locations[index] = source.locations[index]
    destination.levels[index] = source.levels[index]
  }
  return true
}

/**
 * Insert a transition into a bounded record.
 *
 * @param {object} record Record to update.
 * @param {number} index Insertion index.
 * @param {number} location Encoded transition location.
 * @param {number} level Encoded transition level.
 * @returns {boolean} Whether the transition fit in the record.
 */
export function insertGainRecordEntry(record, index, location, level) {
  const count = Math.min(record.entries, GAIN_SLOT_COUNT)
  if (count >= GAIN_SLOT_COUNT || index < 0 || index > count) return false
  for (let source = count - 1; source >= index; source--) {
    record.locations[source + 1] = record.locations[source]
    record.levels[source + 1] = record.levels[source]
  }
  record.locations[index] = location >>> 0
  record.levels[index] = level >>> 0
  record.entries = count + 1
  return true
}

/**
 * Return one saturating incremented level for an active entry.
 *
 * @param {object} record Record to inspect.
 * @param {number} index Entry index.
 * @param {number} maximumLevel Saturation ceiling.
 * @returns {number|null} Incremented level, or `null` for an inactive index.
 */
export function gainRecordIncrementedLevel(record, index, maximumLevel) {
  const count = Math.min(record.entries, GAIN_SLOT_COUNT)
  return index >= 0 && index < count
    ? Math.min(record.levels[index] + 1, maximumLevel)
    : null
}

/**
 * Initial record level relative to the profile's implicit tail level.
 *
 * @param {object} record Record to inspect.
 * @param {number} defaultTailLevel Profile's implicit terminal level.
 * @returns {number} Signed initial-level delta.
 */
export function gainRecordInitialLevelDelta(record, defaultTailLevel) {
  return record.entries === 0 ? 0 : record.levels[0] - defaultTailLevel
}

/**
 * Select the largest record transition into caller-owned result storage.
 *
 * @param {object} record Record to inspect.
 * @param {number} defaultTailLevel Profile's implicit terminal level.
 * @param {object} result Caller-owned transition result.
 * @returns {boolean} Whether an active transition was found.
 */
export function gainRecordBestLevelTransition(
  record,
  defaultTailLevel,
  result
) {
  const count = Math.min(record.entries, GAIN_SLOT_COUNT)
  if (count === 0) return false
  let bestDrop = Number.NEGATIVE_INFINITY
  for (let entry = 0; entry < count; entry++) {
    const levelBefore = record.levels[entry]
    const levelAfter =
      entry + 1 < count ? record.levels[entry + 1] : defaultTailLevel
    const drop = levelBefore - levelAfter
    if (drop > bestDrop) {
      bestDrop = drop
      result.entry = entry
      result.location = record.locations[entry]
      result.levelBefore = levelBefore
      result.levelAfter = levelAfter
      result.drop = drop
    }
  }
  return true
}

/**
 * Whether any transition lies within an inclusive absolute location delta.
 *
 * @param {object} record Record to inspect.
 * @param {number} target Target location.
 * @param {number} maximumDelta Inclusive location tolerance.
 * @returns {boolean} Whether a nearby transition exists.
 */
export function gainRecordHasLocationNear(record, target, maximumDelta) {
  const count = Math.min(record.entries, GAIN_SLOT_COUNT)
  for (let index = 0; index < count; index++) {
    if (Math.abs(record.locations[index] - target) <= maximumDelta) return true
  }
  return false
}
