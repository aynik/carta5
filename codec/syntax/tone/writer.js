/** Pure, idempotent ATRAC3plus tone syntax pricing and canonical bitstream emission. */

import { packableSymbolBits, writeCanonicalSymbol } from '../entropy.js'
import {
  mappedToneItemIndex,
  reverseToneBits,
  upwardToneAdd,
  upwardToneBits,
} from './reader.js'
import {
  GAIN_POINT_COUNT_CODEBOOK_A_CODE_LENGTHS,
  TONE_BAND_COUNT_CODE_LENGTHS,
  TONE_COUNT_CODEBOOK_B_CODE_LENGTHS,
  TONE_FREQUENCY_CODEBOOK_A_CODE_LENGTHS,
  TONE_HEADER_ARRAYS,
  TONE_HEADER_PACK_ORDER,
  TONE_SCALE_FACTOR_CODEBOOK_AB_CODE_LENGTHS,
  TONE_SCALE_FACTOR_CODEBOOK_B_CODE_LENGTHS,
} from '../../core/tables.js'
import {
  CODING_UNIT_MAX_CHANNELS,
  TONE_COUNT_BITS,
  TONE_FORBIDDEN_BITS,
  TONE_FREQUENCY_BASE_BITS,
  TONE_HEADER_BAND_COUNT_WORD,
  TONE_HEADER_ENABLE_WORD,
  TONE_HEADER_JOINT_ARRAY_WORD,
  TONE_HEADER_MODE_WORD,
  TONE_HEADER_SWAP_ARRAY_WORD,
  TONE_PHASE_BITS,
  TONE_RECORD_COUNT,
  TONE_SCALE_FACTOR_AB_OFFSET,
  TONE_SCALE_FACTOR_COPY_BASE,
  TONE_SCALE_FACTOR_DELTA_BASE,
  TONE_SCALE_FACTOR_RAW_BITS,
} from '../../core/constants.js'
import { ToneCodingPlan, activeToneSlot } from '../../state/tone.js'

/**
 * Return the logical channel record after virtual per-band stereo swap without mutating slots.
 *
 * @param {EncodeChannelState[]} channelBlocks Coding-unit channel blocks.
 * @param {Uint8Array} swapFlags Planned per-band stereo swap flags.
 * @param {i32} ordinal Coding-unit channel ordinal (`0` or `1`).
 * @param {i32} band Tone band index.
 * @returns {ToneSynthesisRecord} Logical tone record for `(ordinal, band)`.
 */
function logicalRecord(channelBlocks, swapFlags, ordinal, band) {
  const sourceOrdinal = swapFlags[band] !== 0 ? ordinal ^ 1 : ordinal
  return activeToneSlot(channelBlocks[sourceOrdinal]).records[band]
}

/**
 * Compute header width for a disabled, uniform, or per-band stereo flag plane.
 *
 * @param {i32} enabled Plane enable flag.
 * @param {i32} mixed Mixed-band flag.
 * @param {i32} count Active tone band count.
 * @returns {i32} Width in bits.
 */
function presenceBits(enabled, mixed, count) {
  return 1 + (enabled === 0 ? 0 : 1 + (mixed === 0 ? 0 : count))
}

/**
 * Plan one stereo header flag plane from flat header words or virtual swap flags.
 *
 * @param {Int32Array} header Primary shared header words.
 * @param {Uint8Array} swapFlags Virtual per-band swap flags.
 * @param {object} descriptor Header plane descriptor.
 * @param {i32} count Active tone band count.
 * @param {ToneCodingPlan} plan Destination coding plan.
 * @param {i32} arrayIndex Index in `TONE_HEADER_ARRAYS`.
 * @returns {i32} Bit width of the planned header plane.
 */
function planHeaderArray(
  header,
  swapFlags,
  descriptor,
  count,
  plan,
  arrayIndex
) {
  const useSwap = descriptor.values === TONE_HEADER_SWAP_ARRAY_WORD
  let sum = 0
  for (let band = 0; band < count; band++) {
    sum += useSwap ? swapFlags[band] : (header[descriptor.values + band] ?? 0)
  }
  let enabled = 0
  let mode = 0
  if (count > 0 && sum > 0) {
    enabled = 1
    mode = sum === count ? 0 : 1
  }
  plan.headerEnables[arrayIndex] = enabled
  plan.headerModes[arrayIndex] = mode
  return presenceBits(enabled, mode, count)
}

/**
 * Measure or emit gate locations for one channel under mode `0` (raw) or `1` (copy primary).
 *
 * @param {EncodeChannelState[]} channelBlocks Coding-unit channel blocks.
 * @param {ToneCodingPlan} plan Active tone plan.
 * @param {i32} ordinal Channel ordinal.
 * @param {i32} count Active band count.
 * @param {i32} mode Location mode (`0` or `1`).
 * @param {BitWriter|BitCounter|null} sink Bit sink, or `null` to price.
 * @returns {i32} Bit width, or `TONE_FORBIDDEN_BITS` when unrepresentable.
 */
function emitLocations(channelBlocks, plan, ordinal, count, mode, sink) {
  const present = plan.sides[ordinal].presenceFlags
  const swapFlags = plan.swapFlags
  if (mode === 1) {
    if (ordinal === 0) return TONE_FORBIDDEN_BITS
    if (sink === null) {
      for (let band = 0; band < count; band++) {
        if (present[band] === 0) continue
        const rec = logicalRecord(channelBlocks, swapFlags, 1, band)
        const base = logicalRecord(channelBlocks, swapFlags, 0, band)
        if (
          rec.gateStartValid !== base.gateStartValid ||
          (rec.gateStartValid !== 0 &&
            rec.gateStartIndex !== base.gateStartIndex) ||
          rec.gateEndValid !== base.gateEndValid ||
          (rec.gateEndValid !== 0 && rec.gateEndIndex !== base.gateEndIndex)
        ) {
          return TONE_FORBIDDEN_BITS
        }
      }
    }
    return 0
  }

  let bits = 0
  for (let band = 0; band < count; band++) {
    if (present[band] === 0) continue
    const rec = logicalRecord(channelBlocks, swapFlags, ordinal, band)
    if (sink !== null) sink.write(rec.gateStartValid & 1, 1)
    bits++
    if (rec.gateStartValid !== 0) {
      if (sink !== null) sink.write(rec.gateStartIndex & 0x1f, 5)
      bits += 5
    }
    if (sink !== null) sink.write(rec.gateEndValid & 1, 1)
    bits++
    if (rec.gateEndValid !== 0) {
      if (sink !== null) sink.write(rec.gateEndIndex & 0x1f, 5)
      bits += 5
    }
  }
  return bits
}

/**
 * Measure or emit tone counts for one channel under modes `0..3`.
 *
 * @param {EncodeChannelState[]} channelBlocks Coding-unit channel blocks.
 * @param {ToneCodingPlan} plan Active tone plan.
 * @param {i32} ordinal Channel ordinal.
 * @param {i32} count Active band count.
 * @param {i32} mode Count coding mode (`0..3`).
 * @param {BitWriter|BitCounter|null} sink Bit sink, or `null` to price.
 * @returns {i32} Bit width, or `TONE_FORBIDDEN_BITS` when unrepresentable.
 */
function emitCounts(channelBlocks, plan, ordinal, count, mode, sink) {
  const present = plan.sides[ordinal].presenceFlags
  const swapFlags = plan.swapFlags
  let bits = 0
  for (let band = 0; band < count; band++) {
    if (present[band] === 0) continue
    const entryCount = logicalRecord(
      channelBlocks,
      swapFlags,
      ordinal,
      band
    ).entryCount
    if (mode === 0) {
      if (sink !== null) sink.write(entryCount & 0x0f, TONE_COUNT_BITS)
      bits += TONE_COUNT_BITS
    } else if (mode === 1) {
      if (sink !== null) {
        if (
          !writeCanonicalSymbol(
            GAIN_POINT_COUNT_CODEBOOK_A_CODE_LENGTHS,
            entryCount,
            sink
          )
        ) {
          throw new RangeError('ATRAC3plus tone count mode 1 is invalid')
        }
      } else {
        const w = packableSymbolBits(
          GAIN_POINT_COUNT_CODEBOOK_A_CODE_LENGTHS,
          entryCount
        )
        if (w === null) return TONE_FORBIDDEN_BITS
        bits += w
      }
    } else if (mode === 2) {
      if (ordinal === 0) return TONE_FORBIDDEN_BITS
      const baseCount = logicalRecord(
        channelBlocks,
        swapFlags,
        0,
        band
      ).entryCount
      const delta = entryCount - baseCount
      if (delta < -4 || delta > 3) {
        if (sink !== null) {
          throw new RangeError('ATRAC3plus tone count delta is out of range')
        }
        return TONE_FORBIDDEN_BITS
      }
      const code = delta & 7
      if (sink !== null) {
        if (
          !writeCanonicalSymbol(TONE_COUNT_CODEBOOK_B_CODE_LENGTHS, code, sink)
        ) {
          throw new RangeError('ATRAC3plus tone count mode 2 is invalid')
        }
      } else {
        const w = packableSymbolBits(TONE_COUNT_CODEBOOK_B_CODE_LENGTHS, code)
        if (w === null) return TONE_FORBIDDEN_BITS
        bits += w
      }
    } else {
      if (ordinal === 0) return TONE_FORBIDDEN_BITS
      const baseCount = logicalRecord(
        channelBlocks,
        swapFlags,
        0,
        band
      ).entryCount
      if (entryCount !== baseCount) return TONE_FORBIDDEN_BITS
    }
  }
  return bits
}

/**
 * Measure or emit one band's frequency steps in forward or reverse order.
 *
 * @param {ToneSynthesisRecord} record Source tone record.
 * @param {boolean} reverse Whether to encode descending steps.
 * @param {BitWriter|BitCounter|null} sink Bit sink, or `null` to price.
 * @returns {i32} Exact frequency payload width in bits.
 */
function emitDirectBandFrequencies(record, reverse, sink) {
  const entryCount = record.entryCount
  if (entryCount <= 0) return 0
  let bits = TONE_FREQUENCY_BASE_BITS
  if (!reverse) {
    if (sink !== null) sink.write(record.steps[0], TONE_FREQUENCY_BASE_BITS)
    for (let item = 1; item < entryCount; item++) {
      const previous = record.steps[item - 1] >>> 0
      const width = upwardToneBits(previous)
      if (sink !== null) {
        sink.write((record.steps[item] - upwardToneAdd(previous)) >>> 0, width)
      }
      bits += width
    }
  } else {
    if (sink !== null) {
      sink.write(record.steps[entryCount - 1], TONE_FREQUENCY_BASE_BITS)
    }
    for (let item = entryCount - 2; item >= 0; item--) {
      const width = reverseToneBits(record.steps[item + 1] >>> 0)
      if (sink !== null) sink.write(record.steps[item], width)
      bits += width
    }
  }
  return bits
}

/**
 * Measure or emit frequencies for one channel under mode `0` (direct) or `1` (delta from primary).
 *
 * @param {EncodeChannelState[]} channelBlocks Coding-unit channel blocks.
 * @param {ToneCodingPlan} plan Active tone plan.
 * @param {i32} ordinal Channel ordinal.
 * @param {i32} count Active band count.
 * @param {i32} mode Frequency coding mode (`0` or `1`).
 * @param {BitWriter|BitCounter|null} sink Bit sink, or `null` to price.
 * @returns {i32} Bit width, or `TONE_FORBIDDEN_BITS` when unrepresentable.
 */
function emitFrequencies(channelBlocks, plan, ordinal, count, mode, sink) {
  const side = plan.sides[ordinal]
  const present = side.presenceFlags
  const swapFlags = plan.swapFlags
  let bits = 0

  if (mode === 0) {
    for (let band = 0; band < count; band++) {
      if (present[band] === 0) continue
      const rec = logicalRecord(channelBlocks, swapFlags, ordinal, band)
      const entryCount = rec.entryCount
      if (entryCount <= 0) continue
      if (sink === null) {
        const forward = emitDirectBandFrequencies(rec, false, null)
        const reverse = emitDirectBandFrequencies(rec, true, null)
        const useReverse = entryCount > 1 && reverse < forward
        side.frequencyDirectionFlags[band] = useReverse ? 1 : 0
        bits += (entryCount > 1 ? 1 : 0) + (useReverse ? reverse : forward)
      } else {
        const useReverse =
          entryCount > 1 && side.frequencyDirectionFlags[band] !== 0
        if (entryCount > 1) sink.write(useReverse ? 1 : 0, 1)
        bits +=
          (entryCount > 1 ? 1 : 0) +
          emitDirectBandFrequencies(rec, useReverse, sink)
      }
    }
    return bits
  }

  if (ordinal === 0) return TONE_FORBIDDEN_BITS
  for (let band = 0; band < count; band++) {
    if (present[band] === 0) continue
    const rec = logicalRecord(channelBlocks, swapFlags, 1, band)
    const base = logicalRecord(channelBlocks, swapFlags, 0, band)
    for (let item = 0; item < rec.entryCount; item++) {
      const reference =
        item < base.entryCount
          ? base.steps[item]
          : base.entryCount === 0
            ? 0
            : base.steps[base.entryCount - 1]
      const delta = rec.steps[item] - reference
      if (delta < -128 || delta > 127) {
        if (sink !== null) {
          throw new RangeError(
            'ATRAC3plus tone frequency delta is out of range'
          )
        }
        return TONE_FORBIDDEN_BITS
      }
      const code = delta & 0xff
      if (sink !== null) {
        if (
          !writeCanonicalSymbol(
            TONE_FREQUENCY_CODEBOOK_A_CODE_LENGTHS,
            code,
            sink
          )
        ) {
          throw new RangeError('ATRAC3plus tone frequency mode 1 is invalid')
        }
      } else {
        const w = packableSymbolBits(
          TONE_FREQUENCY_CODEBOOK_A_CODE_LENGTHS,
          code
        )
        if (w === null) return TONE_FORBIDDEN_BITS
        bits += w
      }
    }
  }
  return bits
}

/**
 * Measure or emit independent-mode scale factors under modes `0..3`.
 *
 * @param {EncodeChannelState[]} channelBlocks Coding-unit channel blocks.
 * @param {ToneCodingPlan} plan Active tone plan.
 * @param {i32} ordinal Channel ordinal.
 * @param {i32} count Active band count.
 * @param {i32} mode Scale-factor mode (`0..3`).
 * @param {BitWriter|BitCounter|null} sink Bit sink, or `null` to price.
 * @returns {i32} Bit width, or `TONE_FORBIDDEN_BITS` when unrepresentable.
 */
function emitScaleFactors(channelBlocks, plan, ordinal, count, mode, sink) {
  const present = plan.sides[ordinal].presenceFlags
  const swapFlags = plan.swapFlags
  let bits = 0

  for (let band = 0; band < count; band++) {
    if (present[band] === 0) continue
    const rec = logicalRecord(channelBlocks, swapFlags, ordinal, band)
    const base =
      ordinal === 1 ? logicalRecord(channelBlocks, swapFlags, 0, band) : null
    for (let item = 0; item < rec.entryCount; item++) {
      const value = rec.scaleFactorIndices[item]
      if (mode === 0) {
        if (sink !== null) sink.write(value & 0x3f, TONE_SCALE_FACTOR_RAW_BITS)
        bits += TONE_SCALE_FACTOR_RAW_BITS
      } else if (mode === 1) {
        const symbol = value - TONE_SCALE_FACTOR_AB_OFFSET
        if (sink !== null) {
          if (
            !writeCanonicalSymbol(
              TONE_SCALE_FACTOR_CODEBOOK_AB_CODE_LENGTHS,
              symbol,
              sink
            )
          ) {
            throw new RangeError(
              'ATRAC3plus tone scale factor mode 1 is invalid'
            )
          }
        } else {
          const w = packableSymbolBits(
            TONE_SCALE_FACTOR_CODEBOOK_AB_CODE_LENGTHS,
            symbol
          )
          if (w === null) return TONE_FORBIDDEN_BITS
          bits += w
        }
      } else {
        if (ordinal === 0 || !base) return TONE_FORBIDDEN_BITS
        const mapped = mappedToneItemIndex(
          item,
          base.entryCount,
          rec.steps[item],
          base.steps
        )
        const reference =
          mapped < 0
            ? mode === 2
              ? TONE_SCALE_FACTOR_DELTA_BASE
              : TONE_SCALE_FACTOR_COPY_BASE
            : mapped < base.entryCount
              ? base.scaleFactorIndices[mapped]
              : 0
        if (mode === 2) {
          const delta = value - reference
          if (delta < -16 || delta > 15) {
            if (sink !== null) {
              throw new RangeError(
                'ATRAC3plus tone scale-factor delta is out of range'
              )
            }
            return TONE_FORBIDDEN_BITS
          }
          const code = delta & 0x1f
          if (sink !== null) {
            if (
              !writeCanonicalSymbol(
                TONE_SCALE_FACTOR_CODEBOOK_B_CODE_LENGTHS,
                code,
                sink
              )
            ) {
              throw new RangeError(
                'ATRAC3plus tone scale factor mode 2 is invalid'
              )
            }
          } else {
            const w = packableSymbolBits(
              TONE_SCALE_FACTOR_CODEBOOK_B_CODE_LENGTHS,
              code
            )
            if (w === null) return TONE_FORBIDDEN_BITS
            bits += w
          }
        } else if (value !== reference) {
          return TONE_FORBIDDEN_BITS
        }
      }
    }
  }
  return bits
}

/**
 * Select the lowest-cost syntax modes for one channel.
 *
 * @param {EncodeChannelState[]} channelBlocks Coding-unit channel blocks.
 * @param {ToneCodingPlan} plan Active tone plan.
 * @param {i32} ordinal Channel ordinal (`0` or `1`).
 * @param {Int32Array} jointFlags Per-band joint tone flags.
 * @param {i32} count Active band count.
 * @returns {i32} Exact channel tone section width in bits.
 */
function planChannel(channelBlocks, plan, ordinal, jointFlags, count) {
  const side = plan.sides[ordinal]
  side.clear()
  let phaseBits = 0
  for (let band = 0; band < count; band++) {
    const present = ordinal === 0 || jointFlags[band] === 0 ? 1 : 0
    side.presenceFlags[band] = present
    if (present !== 0) {
      phaseBits +=
        logicalRecord(channelBlocks, plan.swapFlags, ordinal, band).entryCount *
        TONE_PHASE_BITS
    }
  }

  let bestLocationMode = 0
  let bestLocationBits = emitLocations(
    channelBlocks,
    plan,
    ordinal,
    count,
    0,
    null
  )
  if (ordinal === 1) {
    const copyBits = emitLocations(channelBlocks, plan, 1, count, 1, null)
    if (copyBits < bestLocationBits) {
      bestLocationMode = 1
      bestLocationBits = copyBits
    }
  }
  side.locationMode = bestLocationMode

  const countModes = ordinal === 0 ? 2 : 4
  let bestCountMode = 0
  let bestCountBits = TONE_FORBIDDEN_BITS
  for (let mode = 0; mode < countModes; mode++) {
    const cost = emitCounts(channelBlocks, plan, ordinal, count, mode, null)
    if (cost < bestCountBits) {
      bestCountMode = mode
      bestCountBits = cost
    }
  }
  side.countMode = bestCountMode

  let bestFreqMode = 0
  let bestFreqBits = emitFrequencies(
    channelBlocks,
    plan,
    ordinal,
    count,
    0,
    null
  )
  if (ordinal === 1) {
    const deltaBits = emitFrequencies(channelBlocks, plan, 1, count, 1, null)
    if (deltaBits < bestFreqBits) {
      bestFreqMode = 1
      bestFreqBits = deltaBits
    }
  }
  side.frequencyMode = bestFreqMode

  const scaleModes = ordinal === 0 ? 2 : 4
  let bestScaleMode = 0
  let bestScaleBits = TONE_FORBIDDEN_BITS
  for (let mode = 0; mode < scaleModes; mode++) {
    const cost = emitScaleFactors(
      channelBlocks,
      plan,
      ordinal,
      count,
      mode,
      null
    )
    if (cost < bestScaleBits) {
      bestScaleMode = mode
      bestScaleBits = cost
    }
  }
  side.scaleFactorMode = bestScaleMode

  return (
    2 * ordinal +
    2 * (1 + ordinal) +
    bestLocationBits +
    bestCountBits +
    bestFreqBits +
    bestScaleBits +
    phaseBits
  )
}

/**
 * Select exact tone syntax modes and bit costs over delayed slot-0 storage without mutating slots.
 *
 * @param {EncodeChannelState[]} channelBlocks Coding-unit channel blocks.
 * @param {ToneCodingPlan} destination Reusable detached coding plan.
 * @returns {ToneCodingPlan} Populated tone coding plan.
 */
export function planToneSection(channelBlocks, destination) {
  const channelCount = channelBlocks?.length ?? 0
  if (
    !Array.isArray(channelBlocks) ||
    channelCount < 1 ||
    channelCount > CODING_UNIT_MAX_CHANNELS ||
    !(destination instanceof ToneCodingPlan)
  ) {
    throw new RangeError('ATRAC3plus tone coding-unit geometry is invalid')
  }
  destination.clear()
  const primarySlot = activeToneSlot(channelBlocks[0])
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
  for (let ordinal = 0; ordinal < channelCount; ordinal++) {
    if (!activeToneSlot(channelBlocks[ordinal])) {
      throw new RangeError('ATRAC3plus tone-enabled channel has no slot')
    }
  }

  destination.bandCount = count
  if (channelCount === 2) {
    const secondarySlot = activeToneSlot(channelBlocks[1])
    for (let band = 0; band < count; band++) {
      destination.swapFlags[band] =
        primarySlot.shared[TONE_HEADER_JOINT_ARRAY_WORD + band] === 0 &&
        primarySlot.records[band].entryCount === 0 &&
        secondarySlot.records[band].entryCount > 0
          ? 1
          : 0
    }
  }

  const bandBits = packableSymbolBits(TONE_BAND_COUNT_CODE_LENGTHS, count - 1)
  if (bandBits === null) {
    throw new RangeError('ATRAC3plus tone band count is not packable')
  }
  let stereoHeader = 0
  if (channelCount === 2) {
    for (
      let arrayIndex = 0;
      arrayIndex < TONE_HEADER_ARRAYS.length;
      arrayIndex++
    ) {
      stereoHeader += planHeaderArray(
        primarySlot.shared,
        destination.swapFlags,
        TONE_HEADER_ARRAYS[arrayIndex],
        count,
        destination,
        arrayIndex
      )
    }
  }

  destination.totalBits = 2 + bandBits + stereoHeader
  const jointFlags = primarySlot.shared.subarray(
    TONE_HEADER_JOINT_ARRAY_WORD,
    TONE_HEADER_JOINT_ARRAY_WORD + count
  )
  for (let ordinal = 0; ordinal < channelCount; ordinal++) {
    destination.totalBits += planChannel(
      channelBlocks,
      destination,
      ordinal,
      jointFlags,
      count
    )
  }
  return destination
}

/**
 * Emit one stereo tone header flag plane.
 *
 * @param {Int32Array} header Primary shared header words.
 * @param {Uint8Array} swapFlags Planned per-band stereo swap flags.
 * @param {object} descriptor Header plane descriptor.
 * @param {i32} enabled Plane enable flag.
 * @param {i32} mixed Mixed-band flag.
 * @param {i32} count Active band count.
 * @param {BitWriter|BitCounter} sink Destination bit sink.
 */
function packPresence(
  header,
  swapFlags,
  descriptor,
  enabled,
  mixed,
  count,
  sink
) {
  sink.write(enabled, 1)
  if (enabled === 0) return
  sink.write(mixed, 1)
  if (mixed === 0) return
  const useSwap = descriptor.values === TONE_HEADER_SWAP_ARRAY_WORD
  for (let band = 0; band < count; band++) {
    const flag = useSwap ? swapFlags[band] : header[descriptor.values + band]
    sink.write(flag & 1, 1)
  }
}

/**
 * Emit the planned tone section for one coding unit.
 *
 * @param {EncodeChannelState[]} channelBlocks Coding-unit channel blocks.
 * @param {ToneCodingPlan} plan Previously planned tone syntax.
 * @param {BitWriter|BitCounter} sink Destination bit sink.
 * @returns {number} Exact emitted bit width.
 */
export function packToneSection(channelBlocks, plan, sink) {
  const channelCount = channelBlocks?.length ?? 0
  if (
    !Array.isArray(channelBlocks) ||
    channelCount < 1 ||
    channelCount > CODING_UNIT_MAX_CHANNELS ||
    !(plan instanceof ToneCodingPlan) ||
    typeof sink?.write !== 'function' ||
    !Number.isInteger(sink.bitPosition)
  ) {
    throw new RangeError('ATRAC3plus tone pack request is invalid')
  }
  const start = sink.bitPosition
  const primarySlot = activeToneSlot(channelBlocks[0])
  if (
    !primarySlot ||
    primarySlot.shared[TONE_HEADER_ENABLE_WORD] === 0 ||
    plan.bandCount <= 0
  ) {
    sink.write(0, 1)
    return sink.bitPosition - start
  }

  const count = plan.bandCount
  sink.write(1, 1)
  sink.write(primarySlot.shared[TONE_HEADER_MODE_WORD] & 1, 1)
  if (!writeCanonicalSymbol(TONE_BAND_COUNT_CODE_LENGTHS, count - 1, sink)) {
    throw new RangeError('ATRAC3plus tone band count is not packable')
  }
  if (channelCount === 2) {
    for (const descriptor of TONE_HEADER_PACK_ORDER) {
      const arrayIndex = TONE_HEADER_ARRAYS.indexOf(descriptor)
      packPresence(
        primarySlot.shared,
        plan.swapFlags,
        descriptor,
        plan.headerEnables[arrayIndex],
        plan.headerModes[arrayIndex],
        count,
        sink
      )
    }
  }

  for (let ordinal = 0; ordinal < channelCount; ordinal++) {
    const side = plan.sides[ordinal]
    if (ordinal === 1) sink.write(side.locationMode & 1, 1)
    emitLocations(channelBlocks, plan, ordinal, count, side.locationMode, sink)
    sink.write(side.countMode, 1 + ordinal)
    emitCounts(channelBlocks, plan, ordinal, count, side.countMode, sink)
    if (ordinal === 1) sink.write(side.frequencyMode & 1, 1)
    emitFrequencies(
      channelBlocks,
      plan,
      ordinal,
      count,
      side.frequencyMode,
      sink
    )
    sink.write(side.scaleFactorMode, 1 + ordinal)
    emitScaleFactors(
      channelBlocks,
      plan,
      ordinal,
      count,
      side.scaleFactorMode,
      sink
    )
    for (let band = 0; band < count; band++) {
      if (side.presenceFlags[band] === 0) continue
      const rec = logicalRecord(channelBlocks, plan.swapFlags, ordinal, band)
      for (let item = 0; item < rec.entryCount; item++) {
        sink.write(rec.phaseBases[item] & 0x1f, TONE_PHASE_BITS)
      }
    }
  }
  return sink.bitPosition - start
}
