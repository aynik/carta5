/** ATRAC3plus gain syntax capture, exact pricing, and mode selection. */

import { packableSymbolBits, writeCanonicalSymbolOrThrow } from '../entropy.js'
import {
  GAIN_POINT_COUNT_CODEBOOK_A_CODE_LENGTHS,
  GAIN_POINT_COUNT_CODEBOOK_B_CODE_LENGTHS,
  LEVEL_CODE_LENGTHS,
  LOCATION_CODE_LENGTHS,
} from '../../core/tables.js'
import {
  CODING_UNIT_MAX_CHANNELS,
  GAIN_LEVEL_DEFAULT,
  GAIN_LEVEL_MAX,
  GAIN_LOCATION_MAX,
  GAIN_SLOT_COUNT,
  GAIN_MODE_FORBIDDEN_BITS,
  GAIN_POINT_COUNT_MAXIMUM,
  GAIN_ROLE,
  LOCATION_CODEBOOK,
  GAIN_RECORDS,
} from '../../core/constants.js'
import {
  GainCodingPlan,
  GainSyntaxModeProfile,
} from '../../state/gain/coding.js'

/**
 * Measure or emit one canonical gain symbol.
 *
 * @param {Uint8Array} table
 * @param {number} symbol
 * @param {BitWriter|BitCounter|null} sink
 * @param {string} field
 * @returns {number}
 */
function emitGainCanonical(table, symbol, sink, field) {
  if (sink !== null) {
    writeCanonicalSymbolOrThrow(
      table,
      symbol,
      sink,
      `ATRAC3plus gain ${field} symbol is not packable`
    )
    return 0
  }
  const bits = packableSymbolBits(table, symbol)
  return bits === null ? GAIN_MODE_FORBIDDEN_BITS : bits
}

/**
 * Measure or emit one gain point-count symbol from the absolute or delta codebook.
 *
 * @param {boolean} delta
 * @param {number} symbol
 * @param {BitWriter|BitCounter|null} sink
 * @returns {number}
 */
function emitPointCountSymbol(delta, symbol, sink) {
  return emitGainCanonical(
    delta
      ? GAIN_POINT_COUNT_CODEBOOK_B_CODE_LENGTHS
      : GAIN_POINT_COUNT_CODEBOOK_A_CODE_LENGTHS,
    symbol,
    sink,
    'point-count'
  )
}

/**
 * Measure or emit one gain-level symbol from the selected canonical codebook.
 *
 * @param {number} codebook
 * @param {number} symbol
 * @param {BitWriter|BitCounter|null} sink
 * @returns {number}
 */
function emitLevelSymbol(codebook, symbol, sink) {
  return emitGainCanonical(LEVEL_CODE_LENGTHS[codebook], symbol, sink, 'level')
}

/**
 * Measure or emit one gain-location symbol from the selected attack/release codebook.
 *
 * @param {number} codebook
 * @param {number} symbol
 * @param {BitWriter|BitCounter|null} sink
 * @returns {number}
 */
function emitLocationSymbol(codebook, symbol, sink) {
  return emitGainCanonical(
    LOCATION_CODE_LENGTHS[codebook],
    symbol,
    sink,
    'location'
  )
}

/**
 * Accumulate a candidate field width while propagating the forbidden-syntax sentinel.
 *
 * @param {number} total
 * @param {number} bits
 * @returns {number}
 */
function addMeasuredBits(total, bits) {
  return total >= GAIN_MODE_FORBIDDEN_BITS || bits >= GAIN_MODE_FORBIDDEN_BITS
    ? GAIN_MODE_FORBIDDEN_BITS
    : total + bits
}

/**
 * Wrap a predictor-relative gain value into its finite syntax alphabet.
 *
 * @param {number} current
 * @param {number} base
 * @param {number} mask
 * @returns {number}
 */
function moduloDelta(current, base, mask) {
  return (current - base) & mask
}

/**
 * Return the minimum unsigned width needed to represent a syntax value.
 *
 * @param {number} value
 * @returns {number}
 */
function bitWidth(value) {
  return value === 0 ? 0 : 32 - Math.clz32(value)
}

/**
 * Resolve whether a channel is independent, primary, or secondary for gain prediction.
 *
 * @param {number} channelOrdinal
 * @returns {number}
 */
function channelRole(channelOrdinal) {
  return channelOrdinal & 1 ? GAIN_ROLE.SECONDARY : GAIN_ROLE.PRIMARY
}

/**
 * Count consecutive active records from the start of a gain sidechain.
 *
 * @param {object[]} records
 * @param {number} recordCount
 * @returns {number}
 */
function activePrefixCount(records, recordCount) {
  let count = Math.min(recordCount, records.length)
  while (count > 0 && records[count - 1].entries === 0) count--
  return count
}

/**
 * Count the nonrepeating prefix shared by predictor-relative gain syntax.
 *
 * @param {object[]} records
 * @param {number} recordCount
 * @returns {number}
 */
function uniquePrefixCount(records, recordCount) {
  let count = Math.min(recordCount, records.length)
  while (count > 1 && records[count - 1].codedEquals(records[count - 2])) {
    count--
  }
  return count
}

/**
 * Derive effective and transmitted gain-record counts before comparing syntax modes.
 *
 * @param {GainCodingChannel} channel
 * @param {number} recordCount
 */
function prepareSyntaxCounts(channel, recordCount) {
  const effective = activePrefixCount(channel.records, recordCount)
  const transmitted =
    effective < 2 ? effective : uniquePrefixCount(channel.records, effective)
  const syntax = channel.syntax
  syntax.hasData = effective === 0 ? 0 : 1
  syntax.transmittedCount = transmitted
  syntax.hasDelta = effective === transmitted ? 0 : 1
  syntax.effectiveCount = effective
}

/**
 * Return a gain-point level or the neutral level used beyond the active record prefix.
 *
 * @param {object} record
 * @param {number} entry
 * @returns {number}
 */
function gainRecordLevelOrDefault(record, entry) {
  return entry < record.entries ? record.levels[entry] : GAIN_LEVEL_DEFAULT
}

/**
 * Report whether two gain records contain the same number of active points.
 *
 * @param {GainCodingChannel} channel
 * @param {GainCodingChannel} base
 * @returns {boolean}
 */
function recordsHaveEqualCounts(channel, base) {
  const count = channel.syntax.transmittedCount
  for (let record = 0; record < count; record++) {
    if (channel.records[record].entries !== base.records[record].entries) {
      return false
    }
  }
  return true
}

/**
 * Compare a gain record's active levels with the selected predictor record.
 *
 * @param {object} record
 * @param {object} base
 * @returns {boolean}
 */
function recordLevelsEqualToBase(record, base) {
  for (let entry = 0; entry < record.entries; entry++) {
    if (record.levels[entry] !== gainRecordLevelOrDefault(base, entry)) {
      return false
    }
  }
  return true
}

/**
 * Compare corresponding active gain levels across two records.
 *
 * @param {GainCodingChannel} channel
 * @param {GainCodingChannel} base
 * @returns {boolean}
 */
function recordsHaveEqualLevels(channel, base) {
  const count = channel.syntax.transmittedCount
  for (let record = 0; record < count; record++) {
    if (
      !recordLevelsEqualToBase(channel.records[record], base.records[record])
    ) {
      return false
    }
  }
  return true
}

/**
 * Compare a gain record's active locations with the selected predictor record.
 *
 * @param {object} record
 * @param {object} base
 * @returns {boolean}
 */
function recordLocationsEqualToBase(record, base) {
  if (record.entries > base.entries) return false
  for (let entry = 0; entry < record.entries; entry++) {
    if (record.locations[entry] !== base.locations[entry]) return false
  }
  return true
}

/**
 * Compare the predictor-covered prefix of two gain-location arrays.
 *
 * @param {GainCodingChannel} channel
 * @param {GainCodingChannel} base
 * @returns {boolean}
 */
function recordsHaveEqualLocationPrefixes(channel, base) {
  const count = channel.syntax.transmittedCount
  for (let record = 0; record < count; record++) {
    const current = channel.records[record]
    const primary = base.records[record]
    const prefix = Math.min(current.entries, primary.entries, GAIN_SLOT_COUNT)
    for (let entry = 0; entry < prefix; entry++) {
      if (current.locations[entry] !== primary.locations[entry]) return false
    }
  }
  return true
}

/**
 * Measure or emit one point-count mode, populating fixed-width header fields during measurement.
 *
 * @param {GainCodingChannel} channel
 * @param {GainCodingChannel|null} base
 * @param {number} role
 * @param {number} mode
 * @param {number} coreMode
 * @param {BitWriter|BitCounter|null} sink
 * @returns {number}
 */
function emitPointCounts(channel, base, role, mode, coreMode, sink) {
  const syntax = channel.syntax
  const count = syntax.transmittedCount
  if (sink === null) {
    syntax.countWidth = 0
    syntax.countBase = 0
  }

  if (mode === 0) {
    if (sink !== null) {
      for (let record = 0; record < count; record++) {
        sink.write(channel.records[record].entries, 3)
      }
    }
    return count * 3
  }
  if (mode === 1) {
    let bits = 0
    for (let record = 0; record < count; record++) {
      bits = addMeasuredBits(
        bits,
        emitPointCountSymbol(false, channel.records[record].entries, sink)
      )
    }
    return bits
  }
  if (role === GAIN_ROLE.PRIMARY && mode === 2) {
    if (sink === null && coreMode > 0x1b) return GAIN_MODE_FORBIDDEN_BITS
    let bits = 0
    for (let record = 0; record < count; record++) {
      const current = channel.records[record].entries
      const symbol =
        record === 0
          ? current
          : moduloDelta(
              current,
              channel.records[record - 1].entries,
              GAIN_POINT_COUNT_MAXIMUM
            )
      bits = addMeasuredBits(
        bits,
        emitPointCountSymbol(record !== 0, symbol, sink)
      )
    }
    return bits
  }
  if (role === GAIN_ROLE.PRIMARY && mode === 3) {
    if (sink === null) {
      if (coreMode > 0x1b || coreMode === 0x0f) {
        return GAIN_MODE_FORBIDDEN_BITS
      }
      let minimum = 7
      let maximum = 0
      for (let record = 0; record < count; record++) {
        minimum = Math.min(minimum, channel.records[record].entries)
        maximum = Math.max(maximum, channel.records[record].entries)
      }
      const width = bitWidth(Math.max(0, maximum - minimum))
      if (width > 3) return GAIN_MODE_FORBIDDEN_BITS
      syntax.countWidth = width
      syntax.countBase = minimum
      return 2 + 3 + width * count
    }
    sink.write(syntax.countWidth, 2)
    sink.write(syntax.countBase, 3)
    for (let record = 0; record < count; record++) {
      sink.write(
        channel.records[record].entries - syntax.countBase,
        syntax.countWidth
      )
    }
    return 0
  }
  if (role === GAIN_ROLE.SECONDARY && mode === 2) {
    if (!base) return GAIN_MODE_FORBIDDEN_BITS
    let bits = 0
    for (let record = 0; record < count; record++) {
      bits = addMeasuredBits(
        bits,
        emitPointCountSymbol(
          true,
          moduloDelta(
            channel.records[record].entries,
            base.records[record].entries,
            GAIN_POINT_COUNT_MAXIMUM
          ),
          sink
        )
      )
    }
    return bits
  }
  if (role === GAIN_ROLE.SECONDARY && mode === 3) {
    if (sink !== null) return 0
    return base && recordsHaveEqualCounts(channel, base)
      ? 0
      : GAIN_MODE_FORBIDDEN_BITS
  }
  return GAIN_MODE_FORBIDDEN_BITS
}

/**
 * Measure or emit one record's absolute first level and wrapped intra-record level deltas.
 *
 * @param {object} record
 * @param {BitWriter|BitCounter|null} sink
 * @returns {number}
 */
function emitIntraRecordLevels(record, sink) {
  let bits = 0
  for (let entry = 0; entry < record.entries; entry++) {
    const symbol =
      entry === 0
        ? record.levels[entry]
        : moduloDelta(
            record.levels[entry],
            record.levels[entry - 1],
            GAIN_LEVEL_MAX
          )
    bits = addMeasuredBits(
      bits,
      emitLevelSymbol(entry === 0 ? 0 : 1, symbol, sink)
    )
  }
  return bits
}

/**
 * Measure or emit one gain-level mode, populating flags or fixed-width fields during measurement.
 *
 * @param {GainCodingChannel} channel
 * @param {GainCodingChannel|null} base
 * @param {number} role
 * @param {number} mode
 * @param {BitWriter|BitCounter|null} sink
 * @returns {number}
 */
function emitLevels(channel, base, role, mode, sink) {
  const syntax = channel.syntax
  const count = syntax.transmittedCount
  if (sink === null) {
    syntax.levelWidth = 0
    syntax.levelBase = 0
  }

  if (mode === 0) {
    let entries = 0
    for (let record = 0; record < count; record++) {
      const current = channel.records[record]
      if (sink !== null) {
        for (let entry = 0; entry < current.entries; entry++) {
          sink.write(current.levels[entry], 4)
        }
      }
      entries += current.entries
    }
    return entries * 4
  }
  if (role === GAIN_ROLE.PRIMARY && mode === 1) {
    let bits = 0
    for (let record = 0; record < count; record++) {
      bits = addMeasuredBits(
        bits,
        emitIntraRecordLevels(channel.records[record], sink)
      )
    }
    return bits
  }
  if (role === GAIN_ROLE.PRIMARY && mode === 2) {
    let bits = count > 0 ? emitIntraRecordLevels(channel.records[0], sink) : 0
    for (let record = 1; record < count; record++) {
      const current = channel.records[record]
      const previous = channel.records[record - 1]
      for (let entry = 0; entry < current.entries; entry++) {
        bits = addMeasuredBits(
          bits,
          emitLevelSymbol(
            2,
            moduloDelta(
              current.levels[entry],
              gainRecordLevelOrDefault(previous, entry),
              GAIN_LEVEL_MAX
            ),
            sink
          )
        )
      }
    }
    return bits
  }
  if (role === GAIN_ROLE.PRIMARY && mode === 3) {
    if (sink === null) {
      let minimum = 15
      let maximum = 0
      let entries = 0
      for (let record = 0; record < count; record++) {
        const current = channel.records[record]
        for (let entry = 0; entry < current.entries; entry++) {
          minimum = Math.min(minimum, current.levels[entry])
          maximum = Math.max(maximum, current.levels[entry])
          entries++
        }
      }
      const width = bitWidth(Math.max(0, maximum - minimum))
      if (width > 3) return GAIN_MODE_FORBIDDEN_BITS
      syntax.levelWidth = width
      syntax.levelBase = minimum
      return 2 + 4 + width * entries
    }
    sink.write(syntax.levelWidth, 2)
    sink.write(syntax.levelBase, 4)
    for (let record = 0; record < count; record++) {
      const current = channel.records[record]
      for (let entry = 0; entry < current.entries; entry++) {
        sink.write(current.levels[entry] - syntax.levelBase, syntax.levelWidth)
      }
    }
    return 0
  }
  if (role === GAIN_ROLE.SECONDARY && mode === 1) {
    if (!base) return GAIN_MODE_FORBIDDEN_BITS
    let bits = 0
    for (let record = 0; record < count; record++) {
      const current = channel.records[record]
      const primary = base.records[record]
      for (let entry = 0; entry < current.entries; entry++) {
        bits = addMeasuredBits(
          bits,
          emitLevelSymbol(
            3,
            moduloDelta(
              current.levels[entry],
              gainRecordLevelOrDefault(primary, entry),
              GAIN_LEVEL_MAX
            ),
            sink
          )
        )
      }
    }
    return bits
  }
  if (role === GAIN_ROLE.SECONDARY && mode === 2) {
    if (!base) return GAIN_MODE_FORBIDDEN_BITS
    if (sink === null) syntax.levelFlags.fill(0)
    let bits = 0
    for (let record = 0; record < count; record++) {
      const current = channel.records[record]
      let flag
      if (sink === null) {
        flag =
          current.entries === 0
            ? 0
            : recordLevelsEqualToBase(current, base.records[record])
              ? 0
              : 1
        syntax.levelFlags[record] = flag
      } else {
        flag = syntax.levelFlags[record] & 1
      }
      if (current.entries === 0) continue
      if (sink !== null) sink.write(flag, 1)
      bits++
      if (flag !== 0) {
        bits = addMeasuredBits(bits, emitIntraRecordLevels(current, sink))
      }
    }
    return bits
  }
  if (role === GAIN_ROLE.SECONDARY && mode === 3) {
    if (sink !== null) return 0
    return base && recordsHaveEqualLevels(channel, base)
      ? 0
      : GAIN_MODE_FORBIDDEN_BITS
  }
  return GAIN_MODE_FORBIDDEN_BITS
}

/**
 * Report whether a gain transition moves toward release rather than attack.
 *
 * @param {object} record
 * @param {number} entry
 * @returns {boolean}
 */
function isRelease(record, entry) {
  return entry > 0 && record.levels[entry] > record.levels[entry - 1]
}

/**
 * Choose the gain-location codebook that matches attack or release direction.
 *
 * @param {boolean} aFamily
 * @param {boolean} release
 * @returns {number}
 */
function releaseCodebook(aFamily, release) {
  if (aFamily) {
    return release ? LOCATION_CODEBOOK.A_RELEASE : LOCATION_CODEBOOK.A_ATTACK
  }
  return release ? LOCATION_CODEBOOK.B_RELEASE : LOCATION_CODEBOOK.B_ATTACK
}

/**
 * Compute the exact bit width of ascending gain-location deltas for one predecessor.
 *
 * @param {number} previous
 * @returns {number}
 */
function ascendingLocationBits(previous) {
  if (previous >= 0x1e) return 0
  const span = 0x1e - previous
  let bits = 1
  while (bits < 5 && span >= 1 << bits) bits++
  return bits
}

/**
 * Convert a gain location to its wrapped ascending-delta symbol.
 *
 * @param {number} previous
 * @param {number} current
 * @returns {number}
 */
function ascendingLocationSymbol(previous, current) {
  return previous <= 0x0e ? current : current - previous - 1
}

/**
 * Measure or emit a strictly ascending location sequence using predecessor-dependent widths.
 *
 * @param {object} record
 * @param {number} startEntry
 * @param {BitWriter|BitCounter|null} sink
 * @returns {number}
 */
function emitAscendingRecordLocations(record, startEntry, sink) {
  let bits = 0
  for (let entry = startEntry; entry < record.entries; entry++) {
    if (entry === 0) {
      if (sink !== null) sink.write(record.locations[entry], 5)
      bits += 5
    } else {
      const previous = record.locations[entry - 1]
      const width = ascendingLocationBits(previous)
      if (sink !== null) {
        sink.write(
          ascendingLocationSymbol(previous, record.locations[entry]),
          width
        )
      }
      bits += width
    }
  }
  return bits
}

/**
 * Measure or emit one A-family location sequence with attack/release-dependent codebooks.
 *
 * @param {object} record
 * @param {BitWriter|BitCounter|null} sink
 * @returns {number}
 */
function emitAIncrementRecordLocations(record, sink) {
  if (record.entries === 0) return 0
  if (sink !== null) sink.write(record.locations[0], 5)
  let bits = 5
  for (let entry = 1; entry < record.entries; entry++) {
    bits = addMeasuredBits(
      bits,
      emitLocationSymbol(
        releaseCodebook(true, isRelease(record, entry)),
        record.locations[entry] - record.locations[entry - 1],
        sink
      )
    )
  }
  return bits
}

/**
 * Measure or emit primary-channel locations predicted from the preceding gain record.
 *
 * @param {GainCodingChannel} channel
 * @param {BitWriter|BitCounter|null} sink
 * @returns {number}
 */
function emitPrimaryPreviousLocations(channel, sink) {
  const count = channel.syntax.transmittedCount
  let bits =
    count > 0 ? emitAscendingRecordLocations(channel.records[0], 0, sink) : 0
  for (let record = 1; record < count; record++) {
    const current = channel.records[record]
    const previous = channel.records[record - 1]
    for (let entry = 0; entry < current.entries; entry++) {
      let codebook
      let symbol
      if (entry === 0) {
        codebook = LOCATION_CODEBOOK.B_ATTACK
        symbol =
          previous.entries > 0
            ? moduloDelta(
                current.locations[entry],
                previous.locations[entry],
                GAIN_LOCATION_MAX
              )
            : current.locations[entry]
      } else if (entry >= previous.entries) {
        codebook = releaseCodebook(true, isRelease(current, entry))
        symbol = current.locations[entry] - current.locations[entry - 1]
      } else {
        codebook = releaseCodebook(false, isRelease(current, entry))
        symbol = moduloDelta(
          current.locations[entry],
          previous.locations[entry],
          GAIN_LOCATION_MAX
        )
      }
      bits = addMeasuredBits(bits, emitLocationSymbol(codebook, symbol, sink))
    }
  }
  return bits
}

/**
 * Determine the raw gain-location span and bit width required by one candidate mode.
 *
 * @param {GainCodingChannel} channel
 * @returns {number}
 */
function prepareLocationRawSpan(channel) {
  const syntax = channel.syntax
  let minimum = 0xffffffff
  let maximum = 0
  let any = false
  let entries = 0
  for (let record = 0; record < syntax.transmittedCount; record++) {
    const current = channel.records[record]
    for (let entry = 0; entry < current.entries; entry++) {
      const biased = current.locations[entry] - entry
      if (biased < 0) return -1
      minimum = Math.min(minimum, biased)
      maximum = Math.max(maximum, biased)
      any = true
      entries++
    }
  }
  if (!any) {
    syntax.locationWidth = 1
    syntax.locationBase = 0
    return 0
  }
  const width = Math.max(1, bitWidth(maximum - minimum))
  if (width > 4) return -1
  syntax.locationWidth = width
  syntax.locationBase = minimum
  return entries
}

/**
 * Measure or emit secondary locations as deltas from matching primary-channel points.
 *
 * @param {GainCodingChannel} channel
 * @param {GainCodingChannel} base
 * @param {BitWriter|BitCounter|null} sink
 * @returns {number}
 */
function emitSecondaryBaseDeltaLocations(channel, base, sink) {
  let bits = 0
  for (let record = 0; record < channel.syntax.transmittedCount; record++) {
    const current = channel.records[record]
    const primary = base.records[record]
    for (let entry = 0; entry < current.entries; entry++) {
      if (entry === 0) {
        const symbol =
          primary.entries > 0
            ? moduloDelta(
                current.locations[entry],
                primary.locations[entry],
                GAIN_LOCATION_MAX
              )
            : current.locations[entry]
        bits = addMeasuredBits(
          bits,
          emitLocationSymbol(LOCATION_CODEBOOK.C_ATTACK, symbol, sink)
        )
        continue
      }
      if (isRelease(current, entry) && entry < primary.entries) {
        const changed = current.locations[entry] !== primary.locations[entry]
        if (sink !== null) sink.write(changed ? 1 : 0, 1)
        bits++
        if (changed) {
          const previous = current.locations[entry - 1]
          const width = ascendingLocationBits(previous)
          if (sink !== null) {
            sink.write(
              ascendingLocationSymbol(previous, current.locations[entry]),
              width
            )
          }
          bits += width
        }
        continue
      }
      const inBase = entry < primary.entries
      const codebook = inBase
        ? LOCATION_CODEBOOK.C_ATTACK
        : releaseCodebook(true, isRelease(current, entry))
      const symbol = inBase
        ? moduloDelta(
            current.locations[entry],
            primary.locations[entry],
            GAIN_LOCATION_MAX
          )
        : current.locations[entry] - current.locations[entry - 1]
      bits = addMeasuredBits(bits, emitLocationSymbol(codebook, symbol, sink))
    }
  }
  return bits
}

/**
 * Measure or emit each secondary record as a primary copy or complete A-family recode.
 *
 * @param {GainCodingChannel} channel
 * @param {GainCodingChannel} base
 * @param {BitWriter|BitCounter|null} sink
 * @returns {number}
 */
function emitSecondaryRecodeLocations(channel, base, sink) {
  const syntax = channel.syntax
  if (sink === null) syntax.locationFlags.fill(0)
  let bits = 0
  for (let record = 0; record < syntax.transmittedCount; record++) {
    const current = channel.records[record]
    const primary = base.records[record]
    let flag
    if (sink === null) {
      flag =
        current.entries === 0
          ? 1
          : recordLocationsEqualToBase(current, primary)
            ? 0
            : 1
      syntax.locationFlags[record] = flag
    } else {
      flag = syntax.locationFlags[record] & 1
    }
    if (current.entries === 0) continue
    if (current.entries <= primary.entries) {
      if (sink !== null) sink.write(flag, 1)
      bits++
      if (flag === 0) continue
    }
    bits = addMeasuredBits(bits, emitAIncrementRecordLocations(current, sink))
  }
  return bits
}

/**
 * Measure or emit one location mode, populating raw span or recode flags during measurement.
 *
 * @param {GainCodingChannel} channel
 * @param {GainCodingChannel|null} base
 * @param {number} role
 * @param {number} mode
 * @param {number} coreMode
 * @param {BitWriter|BitCounter|null} sink
 * @returns {number}
 */
function emitLocations(channel, base, role, mode, coreMode, sink) {
  const syntax = channel.syntax
  const count = syntax.transmittedCount
  if (sink === null) {
    syntax.locationWidth = 0
    syntax.locationBase = 0
  }

  if (mode === 0) {
    let bits = 0
    for (let record = 0; record < count; record++) {
      bits += emitAscendingRecordLocations(channel.records[record], 0, sink)
    }
    return bits
  }
  if (role === GAIN_ROLE.PRIMARY && mode === 1) {
    if (sink === null && coreMode === 0x1d) return GAIN_MODE_FORBIDDEN_BITS
    let bits = 0
    for (let record = 0; record < count; record++) {
      bits = addMeasuredBits(
        bits,
        emitAIncrementRecordLocations(channel.records[record], sink)
      )
    }
    return bits
  }
  if (role === GAIN_ROLE.PRIMARY && mode === 2) {
    return emitPrimaryPreviousLocations(channel, sink)
  }
  if (role === GAIN_ROLE.PRIMARY && mode === 3) {
    if (sink === null) {
      if (coreMode === 0x0f) return GAIN_MODE_FORBIDDEN_BITS
      const entries = prepareLocationRawSpan(channel)
      return entries < 0
        ? GAIN_MODE_FORBIDDEN_BITS
        : 2 + 5 + syntax.locationWidth * entries
    }
    sink.write(syntax.locationWidth - 1, 2)
    sink.write(syntax.locationBase, 5)
    for (let record = 0; record < count; record++) {
      const current = channel.records[record]
      for (let entry = 0; entry < current.entries; entry++) {
        sink.write(
          current.locations[entry] - syntax.locationBase - entry,
          syntax.locationWidth
        )
      }
    }
    return 0
  }
  if (role === GAIN_ROLE.SECONDARY && mode === 1) {
    if (sink === null && ((coreMode !== 0x13 && coreMode !== 0x17) || !base)) {
      return GAIN_MODE_FORBIDDEN_BITS
    }
    return emitSecondaryBaseDeltaLocations(channel, base, sink)
  }
  if (role === GAIN_ROLE.SECONDARY && mode === 2) {
    if (!base) return GAIN_MODE_FORBIDDEN_BITS
    return emitSecondaryRecodeLocations(channel, base, sink)
  }
  if (role === GAIN_ROLE.SECONDARY && mode === 3) {
    if (!base) return GAIN_MODE_FORBIDDEN_BITS
    if (sink === null && !recordsHaveEqualLocationPrefixes(channel, base)) {
      return GAIN_MODE_FORBIDDEN_BITS
    }
    let bits = 0
    for (let record = 0; record < count; record++) {
      const current = channel.records[record]
      const primary = base.records[record]
      bits += emitAscendingRecordLocations(
        current,
        Math.min(current.entries, primary.entries),
        sink
      )
    }
    return bits
  }
  return GAIN_MODE_FORBIDDEN_BITS
}

/**
 * Choose count, level, and location modes for every channel role.
 *
 * @param {GainCodingChannel} channel
 * @param {GainCodingChannel|null} base
 * @param {number} coreMode
 * @returns {number}
 */
function selectChannelModes(channel, base, coreMode) {
  const role = channelRole(channel.channelOrdinal)
  let pointMode = 0
  let pointBits = GAIN_MODE_FORBIDDEN_BITS
  let levelMode = 0
  let levelBits = GAIN_MODE_FORBIDDEN_BITS
  let locationMode = 0
  let locationBits = GAIN_MODE_FORBIDDEN_BITS
  for (let mode = 0; mode < 4; mode++) {
    const candidatePoint = emitPointCounts(
      channel,
      base,
      role,
      mode,
      coreMode,
      null
    )
    if (candidatePoint < pointBits) {
      pointMode = mode
      pointBits = candidatePoint
    }
    const candidateLevel = emitLevels(channel, base, role, mode, null)
    if (candidateLevel < levelBits) {
      levelMode = mode
      levelBits = candidateLevel
    }
    const candidateLocation = emitLocations(
      channel,
      base,
      role,
      mode,
      coreMode,
      null
    )
    if (candidateLocation < locationBits) {
      locationMode = mode
      locationBits = candidateLocation
    }
  }
  channel.syntax.pointCountMode = pointMode
  channel.syntax.levelMode = levelMode
  channel.syntax.locationMode = locationMode
  return addMeasuredBits(addMeasuredBits(pointBits, levelBits), locationBits)
}

/**
 * Bind validated channel records and prepare their reusable syntax fields.
 *
 * @param {(EncodeChannelState|GainCandidateBlock)[]} sources
 * @param {number} recordCount
 * @param {GainCodingPlan} destination
 * @returns {GainCodingPlan}
 */
function prepareSyntaxSources(sources, recordCount, destination) {
  if (
    !Array.isArray(sources) ||
    sources.length < 1 ||
    sources.length > CODING_UNIT_MAX_CHANNELS
  ) {
    throw new RangeError('ATRAC3plus gain plans require one or two channels')
  }
  if (
    !Number.isInteger(recordCount) ||
    recordCount < 0 ||
    recordCount > GAIN_RECORDS
  ) {
    throw new RangeError('ATRAC3plus gain record count must be in 0..16')
  }
  if (!(destination instanceof GainCodingPlan)) {
    throw new TypeError('ATRAC3plus gain syntax requires caller-owned storage')
  }
  destination.channelCount = sources.length
  destination.bits = 0
  for (let channel = 0; channel < sources.length; channel++) {
    destination.channels[channel].bind(sources[channel])
    prepareSyntaxCounts(destination.channels[channel], recordCount)
  }
  return destination
}

/**
 * Copy selected gain syntax modes into caller-owned storage.
 *
 * @param {GainCodingPlan} plan
 * @param {GainSyntaxModeProfile} destination
 * @returns {GainSyntaxModeProfile}
 */
export function captureGainSyntaxModes(plan, destination) {
  if (
    !(plan instanceof GainCodingPlan) ||
    !(destination instanceof GainSyntaxModeProfile)
  ) {
    throw new TypeError('ATRAC3plus gain mode capture requires fixed storage')
  }
  destination.clear()
  for (let channel = 0; channel < plan.channelCount; channel++) {
    const syntax = plan.channels[channel].syntax
    destination.pointCount[channel] = syntax.pointCountMode
    destination.level[channel] = syntax.levelMode
    destination.location[channel] = syntax.locationMode
  }
  return destination
}

/**
 * Select every gain plane into retained or temporary caller-owned syntax storage.
 *
 * @param {(EncodeChannelState|GainCodingChannel)[]} sources Gain-record sources by channel.
 * @param {number} recordCount Active gain-record count.
 * @param {number} coreMode Profile core-mode selector.
 * @param {GainCodingPlan} destination Syntax storage to overwrite.
 * @returns {GainCodingPlan} The selected syntax state.
 */
export function selectGainSyntax(sources, recordCount, coreMode, destination) {
  const plan = prepareSyntaxSources(sources, recordCount, destination)
  for (let channel = 0; channel < plan.channelCount; channel++) {
    const current = plan.channels[channel]
    let bits = current.syntax.fixedBits
    if (current.syntax.hasData !== 0) {
      bits += selectChannelModes(
        current,
        channel === 0 ? null : plan.channels[0],
        coreMode
      )
    }
    plan.bits += bits
  }
  return plan
}

/**
 * Force caller-selected gain modes and recompute their exact syntax accounting.
 *
 * @param {GainCodingChannel} channel
 * @param {GainCodingChannel|null} base
 * @param {number} channelIndex
 * @param {number} coreMode
 * @param {ArrayLike<number>} modes
 * @returns {null|number}
 */
function applyFixedChannelModes(channel, base, channelIndex, coreMode, modes) {
  const role = channelRole(channel.channelOrdinal)
  const pointMode = modes.pointCount[channelIndex]
  const pointBits = emitPointCounts(
    channel,
    base,
    role,
    pointMode,
    coreMode,
    null
  )
  if (pointBits >= GAIN_MODE_FORBIDDEN_BITS) return null
  channel.syntax.pointCountMode = pointMode

  const levelMode = modes.level[channelIndex]
  const levelBits = emitLevels(channel, base, role, levelMode, null)
  if (levelBits >= GAIN_MODE_FORBIDDEN_BITS) return null
  channel.syntax.levelMode = levelMode

  const locationMode = modes.location[channelIndex]
  const locationBits = emitLocations(
    channel,
    base,
    role,
    locationMode,
    coreMode,
    null
  )
  if (locationBits >= GAIN_MODE_FORBIDDEN_BITS) return null
  channel.syntax.locationMode = locationMode
  return pointBits + levelBits + locationBits
}

/**
 * Return the exact cost of records under a supplied three-plane profile.
 *
 * @param {(EncodeChannelState|GainCodingChannel)[]} sources Gain-record sources by channel.
 * @param {number} recordCount Active gain-record count.
 * @param {number} coreMode Profile core-mode selector.
 * @param {GainSyntaxModeProfile} modes Supplied plane modes.
 * @param {GainCodingPlan} destination Non-retaining pricing state to overwrite.
 * @returns {number} Exact bit cost or the forbidden sentinel.
 */
export function measureGainSyntaxBitsWithModes(
  sources,
  recordCount,
  coreMode,
  modes,
  destination
) {
  if (
    !(modes?.pointCount instanceof Uint8Array) ||
    !(modes?.level instanceof Uint8Array) ||
    !(modes?.location instanceof Uint8Array)
  ) {
    throw new TypeError('ATRAC3plus gain repricing requires a mode profile')
  }
  const plan = prepareSyntaxSources(sources, recordCount, destination)
  for (let channel = 0; channel < plan.channelCount; channel++) {
    const current = plan.channels[channel]
    let bits = current.syntax.fixedBits
    if (current.syntax.hasData !== 0) {
      const payload = applyFixedChannelModes(
        current,
        channel === 0 ? null : plan.channels[0],
        channel,
        coreMode,
        modes
      )
      if (payload === null) return GAIN_MODE_FORBIDDEN_BITS
      bits += payload
    }
    plan.bits += bits
  }
  return plan.bits
}

/**
 * Emit one immutable selected gain channel in header/plane wire order.
 *
 * @param {GainCodingPlan} plan Selected coding-unit plan.
 * @param {number} channelIndex Coding-unit channel ordinal.
 * @param {BitWriter|BitCounter} sink Bit sink exposing `write(value, bits)`.
 * @returns {void}
 */
function packGainChannel(plan, channelIndex, sink) {
  const channel = plan.channels[channelIndex]
  const base = channelIndex === 0 ? null : plan.channels[0]
  const syntax = channel.syntax
  const role = channelRole(channel.channelOrdinal)
  sink.write(syntax.hasData, 1)
  if (syntax.hasData === 0) return
  sink.write(syntax.transmittedCount - 1, 4)
  sink.write(syntax.hasDelta, 1)
  if (syntax.hasDelta !== 0) sink.write(syntax.effectiveCount - 1, 4)
  sink.write(syntax.pointCountMode, 2)
  emitPointCounts(channel, base, role, syntax.pointCountMode & 3, 0, sink)
  sink.write(syntax.levelMode, 2)
  emitLevels(channel, base, role, syntax.levelMode & 3, sink)
  sink.write(syntax.locationMode, 2)
  emitLocations(channel, base, role, syntax.locationMode & 3, 0, sink)
}

/**
 * Emit every selected gain channel for one coding unit.
 *
 * @param {GainCodingPlan} plan Selected coding-unit plan.
 * @param {BitWriter|BitCounter} sink Bit sink exposing `write(value, bits)`.
 * @returns {void}
 */
export function packGainSection(plan, sink) {
  if (!(plan instanceof GainCodingPlan)) {
    throw new TypeError('ATRAC3plus gain section requires a selected plan')
  }
  if (typeof sink?.write !== 'function') {
    throw new RangeError('ATRAC3plus gain pack request is invalid')
  }
  for (let channel = 0; channel < plan.channelCount; channel++) {
    packGainChannel(plan, channel, sink)
  }
}
