/** ATRAC3plus 16-band peak-interval gain detector and detached publication. */

import { normalizeGainRecord } from './records.js'
import { planLowModeGainAdjustment } from './adjustment.js'
import { lowRateGainScratchDepth } from '../../state/gain/analysis.js'
import {
  ANALYSIS_GAIN_OVERFLOW_NORMALIZE_TAIL_LEVEL,
  GAIN_CONTROL_LOG2_E,
  GAIN_CONTROL_SPAN_OFFSET_8,
  GAIN_CONTROL_SPAN_OFFSET_16,
  GAIN_CONTROL_SPAN_OFFSET_32,
  GAIN_CONTROL_START_OFFSET,
  GAIN_DETECTION_BANDS,
  GAIN_DETECTION_BOUNDARY_BIAS,
  GAIN_DETECTION_INTERIOR_BIAS,
  GAIN_DETECTION_MAX_CHANNELS,
  GAIN_LEVEL_MAX,
  GAIN_MINIMUM,
  GAIN_SLOT_COUNT,
  GAIN_WINDOW_BLOCKS,
} from '../../core/constants.js'

/** @typedef {import('../../state/gain/analysis.js').GainDetectionRequest} GainDetectionRequest */
/** @typedef {import('../../state/gain/analysis.js').GainDetectionScratch} GainDetectionScratch */
/** @typedef {import('../../state/gain/analysis.js').LowRateGainScratch} LowRateGainScratch */

const GAIN_UNITY_LEVEL = 0 - GAIN_MINIMUM

/**
 * Resolve detector tuning into caller-owned coding-unit storage.
 *
 * @param {GainDetectionRequest} destination Request object to overwrite.
 * @param {number} correlationStartBand First stereo-correlation band.
 * @param {number} bandCount Active gain-band count.
 * @param {number} coreMode Profile core-mode selector.
 * @param {number} channelMode Coding-unit channel mode.
 * @param {number} channelCount Active coding-unit channels.
 * @returns {GainDetectionRequest} The configured destination request.
 */
export function configureGainDetectionRequest(
  destination,
  correlationStartBand,
  bandCount,
  coreMode,
  channelMode,
  channelCount
) {
  if (!destination || typeof destination !== 'object') {
    throw new TypeError('ATRAC3plus gain detector request owner is invalid')
  }
  if (
    !Number.isInteger(channelCount) ||
    channelCount < 1 ||
    channelCount > GAIN_DETECTION_MAX_CHANNELS
  ) {
    throw new RangeError('ATRAC3plus gain detector supports mono or stereo')
  }
  const encodedChannelCount =
    channelMode === 1 || channelMode === 4
      ? 1
      : channelMode === 2 || channelMode === 3
        ? 2
        : 0
  const fullRate =
    encodedChannelCount === 1
      ? coreMode > 0x0e
      : encodedChannelCount === 2
        ? coreMode > 0x12
        : false
  const lowMode = lowRateGainScratchDepth(channelCount, coreMode) >= 0
  destination.correlationStartBand = Math.max(correlationStartBand, 6)
  destination.bandCount = Math.min(bandCount, GAIN_DETECTION_BANDS)
  destination.spanShift = !fullRate ? 0.35 : lowMode ? 0.15 : 0
  destination.coreMode = coreMode
  destination.lowMode = lowMode
  destination.channelCount = channelCount
  return destination
}

/**
 * Measure 32 four-sample block absolute peaks for one 128-sample subband slot
 * and return the peak block index.
 *
 * @param {Float32Array} samples 128-sample subband slot.
 * @param {Float32Array} output Destination buffer of at least `offset + 32`.
 * @param {i32} offset First output block index.
 * @returns {i32} Peak block index in `0..31`.
 * @nativeUnchecked Callers supply validated 128-sample subband slots and 64-entry peak scratch.
 */
function measureSlotBlockPeaks(samples, output, offset) {
  let peakIndex = 0
  /** @type {f64} */
  let peakValue = 0
  for (let block = 0; block < GAIN_WINDOW_BLOCKS; block++) {
    const base = block << 2
    /** @type {f64} */
    let blockPeak = 0
    for (let i = 0; i < 4; i++) {
      const mag = Math.abs(samples[base + i])
      if (mag > blockPeak) blockPeak = mag
    }
    output[offset + block] = blockPeak
    if (blockPeak > peakValue) {
      peakValue = blockPeak
      peakIndex = block
    }
  }
  return peakIndex
}

/**
 * Measure the four-sample absolute peak of a single block.
 *
 * @param {Float32Array} samples Subband samples.
 * @param {i32} offset First sample index.
 * @returns {number} Four-sample peak magnitude.
 */
function blockPeak4(samples, offset) {
  let peak = 0
  for (let i = 0; i < 4; i++) {
    const mag = Math.abs(samples[offset + i])
    if (mag > peak) peak = mag
  }
  return peak
}

/**
 * Return the clamped logarithmic range width required between two levels.
 *
 * @param {number} baseLevel Smaller reference level.
 * @param {number} highestLevel Larger measured level.
 * @param {i32} bitLimit Maximum returned width.
 * @returns {i32} Required clamped range width.
 */
function requiredRangeBits(baseLevel, highestLevel, bitLimit) {
  if (!(baseLevel > 0 && highestLevel > baseLevel)) return 0
  if (highestLevel >= baseLevel * 2 ** bitLimit) return bitLimit
  const bits = Math.trunc(Math.log2(highestLevel / baseLevel)) + 1
  return bits > bitLimit ? bitLimit : bits
}

/**
 * Span-length rounding bias for top-down peak-interval splitting.
 *
 * @param {i32} start Open interval start.
 * @param {i32} end Open interval end.
 * @param {i32} windowStart Bridge window start sentinel.
 * @param {i32} windowEnd Bridge window end sentinel.
 * @returns {number} Fractional bit offset.
 */
function gainSpanOffset(start, end, windowStart, windowEnd) {
  if (start === windowStart) return GAIN_CONTROL_START_OFFSET
  if (end === windowEnd) return GAIN_CONTROL_SPAN_OFFSET_16
  const span = end - start - 1
  if (span >= 32) return GAIN_CONTROL_SPAN_OFFSET_32
  if (span >= 16) return GAIN_CONTROL_SPAN_OFFSET_16
  if (span >= 8) return GAIN_CONTROL_SPAN_OFFSET_8
  return 0
}

/**
 * Minimum bit change required to emit a pair of gain boundaries for a span.
 *
 * @param {i32} start Open interval start.
 * @param {i32} end Open interval end.
 * @param {i32} windowStart Bridge window start sentinel.
 * @param {i32} windowEnd Bridge window end sentinel.
 * @returns {i32} Minimum bit threshold.
 */
function gainMinimumBits(start, end, windowStart, windowEnd) {
  if (start === windowStart || end === windowEnd) return 1
  const span = end - start - 1
  if (span >= 12) return 1
  if (span >= 8) return 2
  if (span >= 6) return 3
  return 4
}

/**
 * Recursively split one open interval `(start, end)` around its highest peak,
 * accumulating delta gain events that land inside `targetGroup` (`0` or `1`).
 *
 * @param {Float32Array} peaks 64-block peak array across two adjacent frames.
 * @param {i32} start Open interval start index.
 * @param {i32} end Open interval end index.
 * @param {i32} windowStart Bridge window start sentinel.
 * @param {i32} windowEnd Bridge window end sentinel.
 * @param {number} parentLevel Enclosing peak magnitude.
 * @param {i32} startBudget0 Remaining release bits in group 0.
 * @param {i32} startBudget1 Remaining release bits in group 1.
 * @param {i32} endBudget0 Remaining attack bits in group 0.
 * @param {i32} endBudget1 Remaining attack bits in group 1.
 * @param {number} boundaryBias Boundary threshold shift.
 * @param {number} interiorBias Interior threshold shift.
 * @param {i32} targetGroup Which 32-block half (`0` or `1`) to accumulate.
 * @param {Int32Array} deltas 32-block delta accumulator for `targetGroup`.
 */
function splitPeakInterval(
  peaks,
  start,
  end,
  windowStart,
  windowEnd,
  parentLevel,
  startBudget0,
  startBudget1,
  endBudget0,
  endBudget1,
  boundaryBias,
  interiorBias,
  targetGroup,
  deltas
) {
  if (end <= start + 1) return

  let bestIndex = start + 1
  let bestValue = peaks[bestIndex]
  for (let k = start + 2; k < end; k++) {
    const v = peaks[k]
    if (v > bestValue) {
      bestValue = v
      bestIndex = k
    }
  }

  const touchesStart = start === windowStart
  const touchesEnd = end === windowEnd
  const startGroup = start + 1 > 31 ? 1 : 0
  const endGroup = end - 1 > 31 ? 1 : 0

  let requestedBits = 0
  if (parentLevel > 0 && bestValue > 0 && bestValue <= parentLevel) {
    const log2Ratio = Math.log(parentLevel / bestValue) * GAIN_CONTROL_LOG2_E
    const bias = touchesStart || touchesEnd ? boundaryBias : interiorBias
    requestedBits = Math.trunc(
      log2Ratio + gainSpanOffset(start, end, windowStart, windowEnd) - bias
    )
    if (requestedBits < 0) requestedBits = 0
  }

  let bitCount = requestedBits
  let saturated = false
  if (!touchesEnd) {
    const remEnd = endGroup === 0 ? endBudget0 : endBudget1
    if (bitCount > remEnd) {
      bitCount = remEnd
      saturated = true
    }
  }
  if (!touchesStart) {
    const remStart = startGroup === 0 ? startBudget0 : startBudget1
    if (bitCount > remStart) {
      bitCount = remStart
      saturated = true
    }
  }

  const minBits = gainMinimumBits(start, end, windowStart, windowEnd)
  let nextLevel = parentLevel
  let sb0 = startBudget0
  let sb1 = startBudget1
  let eb0 = endBudget0
  let eb1 = endBudget1

  if (bitCount >= minBits) {
    if (!touchesEnd) {
      if (endGroup === targetGroup) {
        deltas[(end - 1) & 31] += bitCount
      }
      if (endGroup === 0) eb0 -= bitCount
      else eb1 -= bitCount
    }
    if (!touchesStart) {
      if (startGroup === targetGroup) {
        deltas[(start + 1) & 31] -= bitCount
      }
      if (startGroup === 0) sb0 -= bitCount
      else sb1 -= bitCount
    }
    nextLevel = bestValue
  } else if (saturated) {
    nextLevel = bestValue
  }

  if (bestIndex > start + 4 || (touchesStart && bestIndex > start + 1)) {
    splitPeakInterval(
      peaks,
      start,
      bestIndex,
      windowStart,
      windowEnd,
      nextLevel,
      sb0,
      sb1,
      eb0,
      eb1,
      boundaryBias,
      interiorBias,
      targetGroup,
      deltas
    )
  }
  if (end > bestIndex + 4 || (touchesEnd && end > bestIndex + 1)) {
    splitPeakInterval(
      peaks,
      bestIndex,
      end,
      windowStart,
      windowEnd,
      nextLevel,
      sb0,
      sb1,
      eb0,
      eb1,
      boundaryBias,
      interiorBias,
      targetGroup,
      deltas
    )
  }
}

/**
 * Run top-down peak-interval splitting across one 64-block bridge `(first, second)`
 * and accumulate deltas landing in `targetGroup` (`0` = first, `1` = second).
 *
 * @param {Float32Array} peaks 64-block peak buffer `[first(0..31), second(32..63)]`.
 * @param {i32} firstPeakIndex Peak index in `0..31`.
 * @param {i32} secondPeakIndex Peak index in `0..31` (for second half).
 * @param {number} beforeEdgePeak Adjacent peak immediately before `first`.
 * @param {number} afterEdgePeak Adjacent peak immediately after `second`.
 * @param {number} boundaryBias Boundary threshold shift.
 * @param {number} interiorBias Interior threshold shift.
 * @param {i32} targetGroup Half to accumulate (`0` or `1`).
 * @param {Int32Array} deltas 32-block delta accumulator.
 */
function analyzeBridge(
  peaks,
  firstPeakIndex,
  secondPeakIndex,
  beforeEdgePeak,
  afterEdgePeak,
  boundaryBias,
  interiorBias,
  targetGroup,
  deltas
) {
  const p0 = firstPeakIndex
  const p1 = secondPeakIndex + GAIN_WINDOW_BLOCKS
  const firstPeak = peaks[p0]
  const secondPeak = peaks[p1]
  if (firstPeak <= 0 && secondPeak <= 0) return

  const windowStart = p0 - 1
  const windowEnd = p1 + 1
  const startBudget0 = 6 - requiredRangeBits(firstPeak, beforeEdgePeak, 6)
  const endBudget1 = 9 - requiredRangeBits(secondPeak, afterEdgePeak, 9)

  if (firstPeak < secondPeak) {
    splitPeakInterval(
      peaks,
      windowStart,
      p1,
      windowStart,
      windowEnd,
      secondPeak,
      startBudget0,
      6,
      9,
      endBudget1,
      boundaryBias,
      interiorBias,
      targetGroup,
      deltas
    )
  } else {
    splitPeakInterval(
      peaks,
      p0,
      windowEnd,
      windowStart,
      windowEnd,
      firstPeak,
      startBudget0,
      6,
      9,
      endBudget1,
      boundaryBias,
      interiorBias,
      targetGroup,
      deltas
    )
  }
}

/**
 * Measure the windowed energy represented by one gain-analysis interval.
 *
 * @param {Float32Array} samples Subband samples.
 * @returns {number} Sum of squared magnitudes.
 */
function gainEnergy(samples) {
  let sum = 0
  for (let i = 0; i < 128; i++) {
    sum += samples[i] * samples[i]
  }
  return Math.fround(sum)
}

/**
 * Report whether adjacent gain-energy measurements stay within the stability threshold.
 *
 * @param {number} value Adjacent channel-energy ratio.
 * @returns {boolean} Whether the ratio is stable.
 */
function gainEnergyRatioIsStable(value) {
  return Number.isNaN(value) || (value <= 2 && value >= 0.5)
}

/**
 * Reduce piecewise-constant gain segments to at most `GAIN_SLOT_COUNT` coded
 * transitions by greedily merging the lowest power-weighted error pair.
 *
 * @param {Float32Array} peaks Current-frame 32-block peaks.
 * @param {Int32Array} segStarts Mutable segment start indices.
 * @param {Int32Array} segEnds Mutable segment end indices.
 * @param {Int32Array} segLevels Mutable segment gain levels.
 * @param {i32} segCount Initial segment count.
 * @returns {i32} Reduced segment count, at most `GAIN_SLOT_COUNT`.
 */
function reduceGainSegments(peaks, segStarts, segEnds, segLevels, segCount) {
  while (segCount > GAIN_SLOT_COUNT) {
    let bestIndex = 0
    let bestLevel = segLevels[0]
    let bestCost = Number.POSITIVE_INFINITY
    for (let i = 0; i < segCount - 1; i++) {
      let leftPower = 0
      for (let b = segStarts[i]; b <= segEnds[i]; b++) {
        const p = peaks[b]
        leftPower += p * p
      }
      let rightPower = 0
      for (let b = segStarts[i + 1]; b <= segEnds[i + 1]; b++) {
        const p = peaks[b]
        rightPower += p * p
      }
      const leftLvl = segLevels[i]
      const rightLvl = segLevels[i + 1]
      const diffLeft = 2 ** (leftLvl - rightLvl) - 1
      const costUseLeft = rightPower * diffLeft * diffLeft
      const diffRight = 2 ** (rightLvl - leftLvl) - 1
      const costUseRight = leftPower * diffRight * diffRight
      if (costUseLeft < bestCost) {
        bestCost = costUseLeft
        bestIndex = i
        bestLevel = leftLvl
      }
      if (costUseRight < bestCost) {
        bestCost = costUseRight
        bestIndex = i
        bestLevel = rightLvl
      }
    }
    segEnds[bestIndex] = segEnds[bestIndex + 1]
    segLevels[bestIndex] = bestLevel
    for (let i = bestIndex + 1; i < segCount - 1; i++) {
      segStarts[i] = segStarts[i + 1]
      segEnds[i] = segEnds[i + 1]
      segLevels[i] = segLevels[i + 1]
    }
    segCount--
    let write = 0
    for (let i = 0; i < segCount; i++) {
      if (write > 0 && segLevels[i] === segLevels[write - 1]) {
        segEnds[write - 1] = segEnds[i]
      } else {
        segStarts[write] = segStarts[i]
        segEnds[write] = segEnds[i]
        segLevels[write] = segLevels[i]
        write++
      }
    }
    segCount = write
    while (segCount > 0 && segLevels[segCount - 1] === GAIN_UNITY_LEVEL) {
      segCount--
    }
  }
  return segCount
}

/**
 * Detect gain breakpoints for one subband from its two adjacent peak bridges
 * `(prev, curr)` and `(curr, next)`, reducing to at most 7 coded points.
 *
 * @param {EncodeAnalysisState} analysis Channel QMF analysis ring.
 * @param {i32} band Subband index `0..15`.
 * @param {number} spanShift Rate-dependent threshold shift.
 * @param {GainDetectionScratch} scratch Reusable detector workspace.
 * @param {object} record Destination gain record to overwrite.
 * @returns {object} The populated gain record.
 */
function detectGainBand(analysis, band, spanShift, scratch, record) {
  record.clear()
  const prevSlot = analysis.bandSlots[band][0]
  const currSlot = analysis.bandSlots[band][1]
  const nextSlot = analysis.bandSlots[band][2]
  const lookaheadSlot = analysis.bandSlots[band][3]

  const peaks = scratch.peaks
  const deltas = scratch.deltas
  const levels = scratch.levels
  const segStarts = scratch.segmentStarts
  const segEnds = scratch.segmentEnds
  deltas.fill(0)

  const boundaryBias = spanShift + GAIN_DETECTION_BOUNDARY_BIAS
  const interiorBias = spanShift + GAIN_DETECTION_INTERIOR_BIAS

  const prevPeakIndex = measureSlotBlockPeaks(prevSlot, peaks, 0)
  const currPeakIndex = measureSlotBlockPeaks(currSlot, peaks, 32)
  const nextFirstPeak = blockPeak4(nextSlot, 0)
  analyzeBridge(
    peaks,
    prevPeakIndex,
    currPeakIndex,
    0,
    nextFirstPeak,
    boundaryBias,
    interiorBias,
    1,
    deltas
  )

  for (let i = 0; i < GAIN_WINDOW_BLOCKS; i++) {
    peaks[i] = peaks[32 + i]
  }
  const nextPeakIndex = measureSlotBlockPeaks(nextSlot, peaks, 32)
  const prevLastPeak = blockPeak4(prevSlot, 124)
  const lookaheadFirstPeak = blockPeak4(lookaheadSlot, 0)
  analyzeBridge(
    peaks,
    currPeakIndex,
    nextPeakIndex,
    prevLastPeak,
    lookaheadFirstPeak,
    boundaryBias,
    interiorBias,
    0,
    deltas
  )

  let cumulative = 0
  let anyActive = false
  for (let block = GAIN_WINDOW_BLOCKS - 1; block >= 0; block--) {
    cumulative += deltas[block]
    let clamped = cumulative
    if (clamped < GAIN_MINIMUM) clamped = GAIN_MINIMUM
    else if (clamped > GAIN_LEVEL_MAX + GAIN_MINIMUM) {
      clamped = GAIN_LEVEL_MAX + GAIN_MINIMUM
    }
    const level = GAIN_UNITY_LEVEL + clamped
    levels[block] = level
    if (level !== GAIN_UNITY_LEVEL) anyActive = true
  }
  if (!anyActive) return record

  let segCount = 0
  let runStart = 0
  let runLevel = levels[0]
  for (let block = 1; block < GAIN_WINDOW_BLOCKS; block++) {
    if (levels[block] !== runLevel) {
      segStarts[segCount] = runStart
      segEnds[segCount] = block - 1
      levels[segCount] = runLevel
      segCount++
      runStart = block
      runLevel = levels[block]
    }
  }
  segStarts[segCount] = runStart
  segEnds[segCount] = GAIN_WINDOW_BLOCKS - 1
  levels[segCount] = runLevel
  segCount++

  while (segCount > 0 && levels[segCount - 1] === GAIN_UNITY_LEVEL) {
    segCount--
  }
  if (segCount === 0) return record

  segCount = reduceGainSegments(peaks, segStarts, segEnds, levels, segCount)
  record.entries = segCount
  for (let i = 0; i < segCount; i++) {
    record.locations[i] = segEnds[i]
    record.levels[i] = levels[i]
  }
  normalizeGainRecord(record, ANALYSIS_GAIN_OVERFLOW_NORMALIZE_TAIL_LEVEL, true)
  return record
}

/**
 * Detect the unadjusted gain records for one coding unit into pooled storage.
 * The returned plan remains valid until this scratch object is reused.
 *
 * @param {EncodeChannelState[]} channelBlocks Detached coding-unit channel blocks.
 * @param {EncodeAnalysisState[]} analysisStates Detached channel analysis states.
 * @param {GainDetectionRequest} request Configured detector request.
 * @param {GainDetectionScratch} scratch Reusable detector work.
 * @returns {GainRecordPlan} Detector-owned publication plan.
 */
export function detectGainRecordsRaw(
  channelBlocks,
  analysisStates,
  request,
  scratch
) {
  const channelCount = request?.channelCount
  if (
    !Array.isArray(channelBlocks) ||
    !Array.isArray(analysisStates) ||
    channelBlocks.length < channelCount ||
    analysisStates.length < channelCount ||
    !Number.isInteger(request?.bandCount) ||
    request.bandCount < 0 ||
    request.bandCount > GAIN_DETECTION_BANDS ||
    !(scratch?.peaks instanceof Float32Array)
  ) {
    throw new RangeError('ATRAC3plus raw gain detector geometry is invalid')
  }

  scratch.plan.channelCount = channelCount
  for (let channel = 0; channel < GAIN_DETECTION_MAX_CHANNELS; channel++) {
    for (let band = 0; band < GAIN_DETECTION_BANDS; band++) {
      scratch.records[channel][band].clear()
    }
  }

  for (let band = 0; band < request.bandCount; band++) {
    for (let channel = 0; channel < channelCount; channel++) {
      detectGainBand(
        analysisStates[channel],
        band,
        request.spanShift,
        scratch,
        scratch.records[channel][band]
      )
    }

    if (channelCount === 2 && band >= request.correlationStartBand) {
      const firstEnergy = gainEnergy(analysisStates[0].bandSlots[band][1])
      const secondEnergy = gainEnergy(analysisStates[1].bandSlots[band][1])
      const firstDetection = channelBlocks[0].detection
      const secondDetection = channelBlocks[1].detection
      const denominator = Math.fround(
        firstDetection.energySum[band] * secondEnergy
      )
      let ratio = -1
      if (denominator !== 0) {
        ratio = Math.fround(
          Math.fround(secondDetection.energySum[band] * firstEnergy) /
            denominator
        )
        if (
          gainEnergyRatioIsStable(firstDetection.energyRatio[band]) &&
          gainEnergyRatioIsStable(ratio)
        ) {
          scratch.records[0][band].copyTo(scratch.records[1][band])
        }
      }
      firstDetection.energyRatio[band] = ratio
      firstDetection.energySum[band] = firstEnergy
      secondDetection.energySum[band] = secondEnergy
    }
  }
  return scratch.plan
}

/**
 * Plan one coding unit's gain records without committing channel syntax.
 *
 * Full-rate profiles publish the detector-owned plan directly. Low-rate
 * profiles lower that plan into the adjustment scratch's independent
 * publication, so detector reuse cannot alias the selected result.
 *
 * @param {EncodeChannelState[]} channelBlocks Detached coding-unit channel blocks.
 * @param {EncodeAnalysisState[]} analysisStates Detached channel analysis states.
 * @param {GainDetectionRequest} request Configured detector request.
 * @param {GainDetectionScratch} detectionScratch Reusable detector work.
 * @param {LowRateGainScratch} adjustmentScratch Reusable low-rate work.
 * @returns {GainRecordPlan} Selected detached publication plan.
 */
export function planGainRecords(
  channelBlocks,
  analysisStates,
  request,
  detectionScratch,
  adjustmentScratch
) {
  const detectedPlan = detectGainRecordsRaw(
    channelBlocks,
    analysisStates,
    request,
    detectionScratch
  )
  if (!request.lowMode) return detectedPlan
  return planLowModeGainAdjustment(
    channelBlocks,
    analysisStates,
    request.bandCount,
    request.coreMode,
    detectedPlan,
    adjustmentScratch
  )
}
