/** ATRAC3plus tone planning, exact pricing, and canonical emission. */

import { packableSymbolBits, writeCanonicalSymbol } from '../entropy.js'
import { reverseToneBits, upwardToneAdd, upwardToneBits } from './reader.js'
import {
  TONE_BAND_COUNT_CODE_LENGTHS,
  TONE_SCALE_FACTOR_CODEBOOK_B_CODE_LENGTHS,
  TONE_HEADER_ARRAYS,
  TONE_HEADER_PACK_ORDER,
} from '../../core/tables.js'
import {
  CODING_UNIT_MAX_CHANNELS,
  FREQUENCY_BASE_BITS,
  SCALE_FACTOR_DELTA_BASE,
  IO_TONE_SYNTAX_SCALE_FACTOR_RAW_BITS,
  TONE_COUNT_BITS,
  TONE_INVALID_BITS,
  TONE_PHASE_BITS,
  TONE_HEADER_BAND_COUNT_WORD,
  TONE_HEADER_ENABLE_WORD,
  TONE_HEADER_JOINT_ARRAY_WORD,
  TONE_HEADER_SWAP_ARRAY_WORD,
  TONE_RECORD_COUNT,
} from '../../core/constants.js'
import {
  ToneCodingPlan,
  ToneSwapGate,
  activeToneSlot,
} from '../../state/tone.js'

/**
 * Return the active tone-entry count for a nullable tone record.
 *
 * @param {ToneSynthesisRecord} record
 * @returns {number}
 */
function recordCount(record) {
  return record?.entryCount ?? 0
}

/**
 * Return a tone frequency or the predictor value used when the entry is absent.
 *
 * @param {ToneSynthesisRecord} record
 * @param {number} item
 * @returns {number}
 */
function frequency(record, item) {
  return record?.steps?.[item] ?? 0
}

/**
 * Compute the header width required to signal tone presence for both channels.
 *
 * @param {i32} enabled
 * @param {i32} mixed
 * @param {number} count
 * @returns {number}
 */
function presenceBits(enabled, mixed, count) {
  return 1 + (enabled === 0 ? 0 : 1 + (mixed === 0 ? 0 : count))
}

/**
 * Choose joint, differential, and orientation flags for the shared tone header array.
 *
 * @param {SharedState} header
 * @param {object} descriptor
 * @param {number} count
 * @param {ToneCodingPlan} plan
 * @param {number} arrayIndex
 * @returns {number}
 */
function planHeaderArray(header, descriptor, count, plan, arrayIndex) {
  let sum = 0
  for (let index = 0; index < count; index++) {
    sum += header[descriptor.values + index] ?? 0
  }
  let enabled = 0
  let mode = 0
  if (count !== 0 && sum !== 0) {
    enabled = 1
    mode = sum === count ? 0 : 1
  }
  plan.headerEnables[arrayIndex] = enabled
  plan.headerModes[arrayIndex] = mode
  return presenceBits(enabled, mode, count)
}

/**
 * Exchange two tone records in place without changing their owning objects.
 *
 * @param {ToneSynthesisRecord} first
 * @param {ToneSynthesisRecord} second
 * @param {ToneSynthesisRecord} temporary
 */
function swapRecordContents(first, second, temporary) {
  first.copyTo(temporary)
  second.copyTo(first)
  temporary.copyTo(second)
}

/**
 * Orient paired tone records so primary/secondary prediction matches the selected header.
 *
 * @param {EncodeChannelState[]} channelBlocks
 * @param {number} count
 * @param {ToneSwapGate} gate
 */
function applyToneRecordOrientation(channelBlocks, count, gate) {
  if (!gate.takeFirstApplication()) return
  const primary = channelBlocks[0]
  const primarySlot = activeToneSlot(primary)
  if (!primarySlot) return
  if (channelBlocks.length !== 2) {
    primarySlot.shared.fill(
      0,
      TONE_HEADER_SWAP_ARRAY_WORD,
      TONE_HEADER_SWAP_ARRAY_WORD + count
    )
    return
  }
  const secondary = channelBlocks[1]
  const secondarySlot = activeToneSlot(secondary)
  for (let band = 0; band < count; band++) {
    const shouldSwap =
      recordCount(primarySlot.records[band]) === 0 &&
      recordCount(secondarySlot?.records[band]) > 0
    primarySlot.shared[TONE_HEADER_SWAP_ARRAY_WORD + band] = shouldSwap ? 1 : 0
    if (shouldSwap && secondarySlot) {
      swapRecordContents(
        primarySlot.records[band],
        secondarySlot.records[band],
        gate.temporary
      )
    }
  }
}

/**
 * Measure or emit one band's frequency sequence in forward or reverse order.
 *
 * @param {ToneSynthesisRecord} record Tone synthesis record.
 * @param {boolean} reverse Whether to traverse frequencies in reverse.
 * @param {BitWriter|BitCounter|null} sink Bit sink, or `null` to measure only.
 * @returns {number} Exact frequency payload width in bits.
 */
function emitToneFrequencies(record, reverse, sink) {
  const count = Math.max(recordCount(record), 0)
  if (count <= 0) return 0
  let bits = FREQUENCY_BASE_BITS
  if (!reverse) {
    if (sink !== null) sink.write(frequency(record, 0), FREQUENCY_BASE_BITS)
    for (let item = 1; item < count; item++) {
      const previous = frequency(record, item - 1) >>> 0
      const width = upwardToneBits(previous)
      if (sink !== null) {
        sink.write(
          (frequency(record, item) - upwardToneAdd(previous)) >>> 0,
          width
        )
      }
      bits += width
    }
  } else {
    if (sink !== null) {
      sink.write(frequency(record, count - 1), FREQUENCY_BASE_BITS)
    }
    for (let item = count - 2; item >= 0; item--) {
      const width = reverseToneBits(frequency(record, item + 1) >>> 0)
      if (sink !== null) sink.write(frequency(record, item), width)
      bits += width
    }
  }
  return bits
}

/**
 * Choose direct or differential tone-frequency coding from their exact bit costs.
 *
 * @param {ToneSynthesisRecord} record
 * @param {ToneChannelPlan} side
 * @param {number} band
 * @returns {number}
 */
function selectFrequencyBits(record, side, band) {
  const count = recordCount(record)
  if (count <= 0) return 0
  const upward = emitToneFrequencies(record, false, null)
  const reverse = emitToneFrequencies(record, true, null)
  const useReverse = count > 1 && reverse < upward
  side.frequencyDirectionFlags[band] = useReverse ? 1 : 0
  return (count > 1 ? 1 : 0) + (useReverse ? reverse : upward)
}

/**
 * Map one tone item to the reference's nearest/same-position base item.
 *
 * @param {number} item Current item index.
 * @param {number} baseCount Reference item count.
 * @param {number} currentFrequency Current frequency step.
 * @param {Int32Array} baseSteps Reference frequency steps.
 * @returns {number} Reference item index, or `-1`.
 */
function mappedToneItemIndex(item, baseCount, currentFrequency, baseSteps) {
  let nearest = -1
  let difference = Number.POSITIVE_INFINITY
  for (let baseItem = 0; baseItem < baseCount; baseItem++) {
    const candidate = Math.abs(currentFrequency - baseSteps[baseItem])
    if (candidate < difference) {
      difference = candidate
      nearest = baseItem
    }
  }
  if (nearest >= 0 && difference <= 7) return nearest
  if (nearest >= 0 && item < baseCount) return item
  return -1
}

/**
 * Build the concatenated secondary-to-primary tone item map used by decoding.
 *
 * @param {Int32Array} destination Caller-owned item map.
 * @param {ToneSynthesisRecord[]} records Secondary-channel records.
 * @param {ToneSynthesisRecord[]} baseRecords Primary-channel records.
 * @param {Uint8Array} present Per-band presence flags.
 * @param {number} count Active tone-record count.
 * @returns {number} Required concatenated map length.
 */
export function buildToneItemMap(
  destination,
  records,
  baseRecords,
  present,
  count
) {
  destination.fill(-1)
  let mapIndex = 0
  for (let band = 0; band < count; band++) {
    if (present[band] === 0) continue
    const record = records[band]
    const itemCount = Math.max(recordCount(record), 0)
    if (itemCount <= 0) continue
    const base = baseRecords[band]
    const baseCount = Math.max(recordCount(base), 0)
    for (let item = 0; item < itemCount; item++) {
      const target = mapIndex + item
      if (target < destination.length) {
        destination[target] = mappedToneItemIndex(
          item,
          baseCount,
          frequency(record, item),
          base.steps
        )
      }
    }
    mapIndex += itemCount
  }
  return mapIndex
}

/**
 * Measure or emit optional start and end gate locations for every present tone band.
 *
 * @param {ToneSynthesisRecord[]} records
 * @param {ArrayLike<number>} present
 * @param {number} count
 * @param {BitWriter|BitCounter|null} sink
 * @returns {number}
 */
function emitLocations(records, present, count, sink) {
  let bits = 0
  for (let band = 0; band < count; band++) {
    if (present[band] === 0) continue
    const record = records[band]
    if (sink !== null) sink.write(record.gateStartValid & 1, 1)
    bits++
    if (record.gateStartValid !== 0) {
      if (sink !== null) sink.write(record.gateStartIndex, 5)
      bits += 5
    }
    if (sink !== null) sink.write(record.gateEndValid & 1, 1)
    bits++
    if (record.gateEndValid !== 0) {
      if (sink !== null) sink.write(record.gateEndIndex, 5)
      bits += 5
    }
  }
  return bits
}

/**
 * Measure or emit raw or predictor-relative tone scale factors.
 *
 * @param {ToneSynthesisRecord[]} records
 * @param {ToneSynthesisRecord[]|null} baseRecords
 * @param {ToneChannelPlan} side
 * @param {number} count
 * @param {number} mode Scale-factor mode (`0` raw, `2` delta).
 * @param {BitWriter|BitCounter|null} sink Bit sink, or `null` to measure only.
 * @returns {number}
 */
function emitScaleFactors(records, baseRecords, side, count, mode, sink) {
  let bits = 0
  if (mode === 0) {
    for (let band = 0; band < count; band++) {
      if (side.presenceFlags[band] === 0) continue
      const record = records[band]
      const itemCount = Math.max(recordCount(record), 0)
      if (sink !== null) {
        for (let item = 0; item < itemCount; item++) {
          sink.write(
            record.scaleFactorIndices[item],
            IO_TONE_SYNTAX_SCALE_FACTOR_RAW_BITS
          )
        }
      }
      bits += itemCount * IO_TONE_SYNTAX_SCALE_FACTOR_RAW_BITS
    }
    return bits
  }
  if (mode !== 2 || !baseRecords) return bits
  for (let band = 0; band < count; band++) {
    if (side.presenceFlags[band] === 0) continue
    const record = records[band]
    const base = baseRecords[band]
    const itemCount = Math.max(recordCount(record), 0)
    const baseCount = Math.max(recordCount(base), 0)
    for (let item = 0; item < itemCount; item++) {
      const mapped = mappedToneItemIndex(
        item,
        baseCount,
        frequency(record, item),
        base.steps
      )
      const baseValue =
        mapped < 0 ? SCALE_FACTOR_DELTA_BASE : base.scaleFactorIndices[mapped]
      const delta = record.scaleFactorIndices[item] - baseValue
      const code = delta & 0x1f
      if (sink !== null) {
        if (
          delta < -16 ||
          delta > 15 ||
          !writeCanonicalSymbol(
            TONE_SCALE_FACTOR_CODEBOOK_B_CODE_LENGTHS,
            code,
            sink
          )
        ) {
          throw new RangeError('ATRAC3plus tone scale-factor delta is invalid')
        }
      } else {
        const symbolBits = packableSymbolBits(
          TONE_SCALE_FACTOR_CODEBOOK_B_CODE_LENGTHS,
          code
        )
        if (delta < -16 || delta > 15 || symbolBits === null) {
          return TONE_INVALID_BITS
        }
        bits += symbolBits
      }
    }
  }
  return bits
}

/**
 * Price tone frequency, scale-factor, amplitude, and phase fields for one channel.
 *
 * @param {ToneSynthesisRecord[]} records
 * @param {ToneSynthesisRecord[]} baseRecords
 * @param {number} parity
 * @param {ArrayLike<number>} jointFlags
 * @param {number} count
 * @param {ToneChannelPlan} side
 * @returns {number}
 */
function planChannel(records, baseRecords, parity, jointFlags, count, side) {
  side.clear()
  let waveCount = 0
  let frequencyBits = 0
  let phase = 0
  for (let band = 0; band < count; band++) {
    const present = parity === 0 || jointFlags[band] === 0 ? 1 : 0
    side.presenceFlags[band] = present
    if (present !== 0) {
      const record = records[band]
      waveCount += TONE_COUNT_BITS
      frequencyBits += selectFrequencyBits(record, side, band)
      phase += Math.max(recordCount(record), 0) * TONE_PHASE_BITS
    }
  }
  const location = emitLocations(records, side.presenceFlags, count, null)
  const rawScale = emitScaleFactors(records, null, side, count, 0, null)
  let scaleBits = rawScale
  if (baseRecords) {
    const deltaScale = emitScaleFactors(
      records,
      baseRecords,
      side,
      count,
      2,
      null
    )
    if (deltaScale < rawScale) {
      side.scaleFactorMode = 2
      scaleBits = deltaScale
    }
  }
  return (
    2 * parity +
    2 * (1 + parity) +
    location +
    waveCount +
    frequencyBits +
    scaleBits +
    phase
  )
}

/**
 * Select exact tone syntax costs over the delayed slot-0 payload.
 *
 * @param {EncodeChannelState[]} channelBlocks All frame channel blocks.
 * @param {ToneSwapGate} swapGate Once-per-frame orientation gate.
 * @param {ToneCodingPlan} destination Reusable detached plan.
 * @returns {ToneCodingPlan} Selected plan without published syntax fields.
 */
export function planToneSection(channelBlocks, swapGate, destination) {
  const channelCount = channelBlocks?.length ?? 0
  if (
    !Array.isArray(channelBlocks) ||
    channelCount < 1 ||
    channelCount > CODING_UNIT_MAX_CHANNELS ||
    !(swapGate instanceof ToneSwapGate) ||
    !(destination instanceof ToneCodingPlan)
  ) {
    throw new RangeError('ATRAC3plus tone coding-unit geometry is invalid')
  }
  destination.clear()
  const primary = channelBlocks[0]
  const primarySlot = activeToneSlot(primary)
  if (!primarySlot || primarySlot.shared[TONE_HEADER_ENABLE_WORD] === 0) {
    destination.totalBits = 1
    return destination
  }
  const count = primarySlot.shared[TONE_HEADER_BAND_COUNT_WORD]
  if (!Number.isInteger(count) || count <= 0) {
    destination.totalBits = 1
    return destination
  }
  if (count > TONE_RECORD_COUNT) {
    throw new RangeError('ATRAC3plus tone band count exceeds 16')
  }
  for (let channel = 0; channel < channelCount; channel++) {
    if (!activeToneSlot(channelBlocks[channel])) {
      throw new RangeError('ATRAC3plus tone-enabled channel has no slot')
    }
  }
  applyToneRecordOrientation(channelBlocks, count, swapGate)

  const bandBits = packableSymbolBits(TONE_BAND_COUNT_CODE_LENGTHS, count - 1)
  if (bandBits === null) {
    throw new RangeError('ATRAC3plus tone band count is not packable')
  }
  let stereoHeader = 0
  if (channelCount === 2) {
    for (let array = 0; array < TONE_HEADER_ARRAYS.length; array++) {
      stereoHeader += planHeaderArray(
        primarySlot.shared,
        TONE_HEADER_ARRAYS[array],
        count,
        destination,
        array
      )
    }
  }
  destination.totalBits = 2 + bandBits + stereoHeader
  const jointFlags = primarySlot.shared.subarray(
    TONE_HEADER_JOINT_ARRAY_WORD,
    TONE_HEADER_JOINT_ARRAY_WORD + TONE_RECORD_COUNT
  )
  for (let channel = 0; channel < channelCount; channel++) {
    const block = channelBlocks[channel]
    const slot = activeToneSlot(block)
    const parity = block.channelOrdinal & 1
    const base = parity !== 0 ? primarySlot.records : null
    destination.totalBits += planChannel(
      slot.records,
      base,
      parity,
      jointFlags,
      count,
      destination.sides[channel]
    )
  }
  return destination
}

/**
 * Emit one disabled, uniform, or per-band tone header plane.
 *
 * @param {Int32Array} header
 * @param {object} descriptor
 * @param {number} enabled
 * @param {number} mixed
 * @param {number} count
 * @param {BitWriter|BitCounter} sink
 */
function packPresence(header, descriptor, enabled, mixed, count, sink) {
  sink.write(enabled, 1)
  if (enabled === 0) return
  sink.write(mixed, 1)
  if (mixed === 0) return
  for (let index = 0; index < count; index++) {
    sink.write(header[descriptor.values + index] & 1, 1)
  }
}

/**
 * Emit optional start and end gate locations for every present tone band.
 *
 * @param {ToneSynthesisRecord[]} records
 * @param {ArrayLike<number>} present
 * @param {number} count
 * @param {BitWriter|BitCounter} sink
 */
function packLocations(records, present, count, sink) {
  emitLocations(records, present, count, sink)
}

/**
 * Emit the fixed-width sinusoid count for every present tone band.
 *
 * @param {ToneSynthesisRecord[]} records
 * @param {ArrayLike<number>} present
 * @param {number} count
 * @param {BitWriter|BitCounter} sink
 */
function packCounts(records, present, count, sink) {
  for (let band = 0; band < count; band++) {
    if (present[band] !== 0)
      sink.write(recordCount(records[band]), TONE_COUNT_BITS)
  }
}

/**
 * Emit ordered frequency steps in each band's selected forward or reverse delta direction.
 *
 * @param {ToneSynthesisRecord[]} records
 * @param {ToneChannelPlan} side
 * @param {number} count
 * @param {BitWriter|BitCounter} sink
 */
function packFrequencies(records, side, count, sink) {
  for (let band = 0; band < count; band++) {
    if (side.presenceFlags[band] === 0) continue
    const record = records[band]
    const itemCount = Math.max(recordCount(record), 0)
    const reverse = side.frequencyDirectionFlags[band] !== 0
    if (itemCount > 1) sink.write(reverse ? 1 : 0, 1)
    emitToneFrequencies(record, reverse, sink)
  }
}

/**
 * Emit raw tone scale factors or canonical deltas from their frequency-matched primary items.
 *
 * @param {ToneSynthesisRecord[]} records
 * @param {ToneSynthesisRecord[]} baseRecords
 * @param {ToneChannelPlan} side
 * @param {number} count
 * @param {BitWriter|BitCounter} sink
 */
function packScaleFactors(records, baseRecords, side, count, sink) {
  emitScaleFactors(
    records,
    baseRecords,
    side,
    count,
    side.scaleFactorMode,
    sink
  )
}

/**
 * Emit the five-bit initial phase of every transmitted sinusoid.
 *
 * @param {ToneSynthesisRecord[]} records
 * @param {ArrayLike<number>} present
 * @param {number} count
 * @param {BitWriter|BitCounter} sink
 */
function packPhases(records, present, count, sink) {
  for (let band = 0; band < count; band++) {
    if (present[band] === 0) continue
    const record = records[band]
    for (let item = 0; item < Math.max(recordCount(record), 0); item++) {
      sink.write(record.phaseBases[item], TONE_PHASE_BITS)
    }
  }
}

/**
 * Emit one already-planned delayed tone section.
 *
 * @param {EncodeChannelState[]} channelBlocks All frame channel blocks.
 * @param {ToneCodingPlan} plan Committed tone plan.
 * @param {BitWriter|BitCounter} sink Bit sink exposing `write(value, bits)`.
 * @returns {void}
 */
export function packToneSection(channelBlocks, plan, sink) {
  const channelCount = channelBlocks?.length ?? 0
  if (
    !Array.isArray(channelBlocks) ||
    channelCount < 1 ||
    channelCount > CODING_UNIT_MAX_CHANNELS ||
    !(plan instanceof ToneCodingPlan) ||
    typeof sink?.write !== 'function'
  ) {
    throw new RangeError('ATRAC3plus tone pack request is invalid')
  }
  const primary = channelBlocks[0]
  const primarySlot = activeToneSlot(primary)
  if (!primarySlot) {
    sink.write(0, 1)
    return
  }
  const enabled = primarySlot.shared[TONE_HEADER_ENABLE_WORD] & 1
  sink.write(enabled, 1)
  if (enabled === 0) return
  sink.write(1, 1)
  const count = primarySlot.shared[TONE_HEADER_BAND_COUNT_WORD] >>> 0
  if (
    !writeCanonicalSymbol(
      TONE_BAND_COUNT_CODE_LENGTHS,
      (count - 1) & 0x1f,
      sink
    )
  ) {
    throw new RangeError('ATRAC3plus tone band count is invalid')
  }
  if (channelCount === 2) {
    for (const descriptor of TONE_HEADER_PACK_ORDER) {
      const array = TONE_HEADER_ARRAYS.indexOf(descriptor)
      packPresence(
        primarySlot.shared,
        descriptor,
        plan.headerEnables[array],
        plan.headerModes[array],
        count,
        sink
      )
    }
  }
  for (let channel = 0; channel < channelCount; channel++) {
    const block = channelBlocks[channel]
    const slot = activeToneSlot(block)
    if (!slot) throw new RangeError('ATRAC3plus tone channel slot is absent')
    const parity = block.channelOrdinal & 1
    const side = plan.sides[channel]
    sink.write(0, parity)
    packLocations(slot.records, side.presenceFlags, count, sink)
    sink.write(0, 1 + parity)
    packCounts(slot.records, side.presenceFlags, count, sink)
    sink.write(0, parity)
    packFrequencies(slot.records, side, count, sink)
    sink.write(side.scaleFactorMode & 3, 1 + parity)
    packScaleFactors(
      slot.records,
      parity !== 0 ? primarySlot.records : null,
      side,
      count,
      sink
    )
    packPhases(slot.records, side.presenceFlags, count, sink)
  }
}
