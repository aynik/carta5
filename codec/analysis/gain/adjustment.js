/** ATRAC3plus low-rate gain adjustment, greedy overflow clamping, and publication. */

import {
  gainRecordIsActive,
  gainRecordPairIsActive,
  normalizeGainRecord,
} from './records.js'
import { GainRecordPlan } from '../../state/gain/coding.js'
import {
  applyForwardGainScale,
  reconstructForwardGainScale,
} from '../../signal/gain.js'
import {
  compareSignalsExact,
  comparePeakEnvelopeCandidate,
  loadPeakEnvelopeReference,
} from '../perceptual.js'
import {
  adjustBand0RecordFromBand1,
  recordMergeHasTemporalSupport,
  planCloseRecordFromPeer,
  planCloseRecordsBetweenChannels,
} from './policy.js'
import {
  ANALYSIS_GAIN_ADJUSTMENT_GAIN_MAX_CHANNELS,
  ANALYSIS_GAIN_ADJUSTMENT_GAIN_WINDOW_SAMPLES,
  ANALYSIS_GAIN_OVERFLOW_NORMALIZE_TAIL_LEVEL,
  GAIN_BAND_COUNT,
  GAIN_EVENT_SAMPLE_OFFSET,
  GAIN_EVENT_SAMPLES_PER_BLOCK,
  GAIN_LEVEL_DEFAULT,
  GAIN_SLOT_COUNT,
  OVERFLOW_ABSOLUTE_LIMIT,
  OVERFLOW_RELATIVE_FACTOR,
} from '../../core/constants.js'

/**
 * Ordered maximum magnitude across the fixed gain window.
 *
 * @param {Float32Array} source Gain-window samples.
 * @returns {number} Maximum finite magnitude.
 */
export function maximumGainWindowMagnitude(source) {
  if (
    !(source instanceof Float32Array) ||
    source.length < ANALYSIS_GAIN_ADJUSTMENT_GAIN_WINDOW_SAMPLES
  ) {
    throw new RangeError('ATRAC3plus gain window must contain 256 samples')
  }
  let maximum = 0
  for (
    let sample = 0;
    sample < ANALYSIS_GAIN_ADJUSTMENT_GAIN_WINDOW_SAMPLES;
    sample++
  ) {
    const magnitude = Math.fround(Math.abs(source[sample]))
    if (!Number.isNaN(magnitude) && magnitude > maximum) maximum = magnitude
  }
  return maximum
}

/**
 * Measure the maximum after applying an adjacent gain-record pair.
 *
 * @param {Float32Array} source Gain-window samples.
 * @param {object} previousRecord Previous-frame gain record.
 * @param {object} currentRecord Current-frame gain record.
 * @param {LowRateGainScratch} scratch Reusable scale work.
 * @returns {number|null} Scaled maximum, or `null` for invalid syntax.
 */
export function maximumGainScaledMagnitude(
  source,
  previousRecord,
  currentRecord,
  scratch
) {
  if (
    !(source instanceof Float32Array) ||
    source.length < ANALYSIS_GAIN_ADJUSTMENT_GAIN_WINDOW_SAMPLES
  ) {
    throw new RangeError('ATRAC3plus gain window must contain 256 samples')
  }
  const firstChange = reconstructForwardGainScale(
    previousRecord,
    currentRecord,
    scratch.gainScale.scale,
    scratch.gainScale.steps
  )
  if (firstChange === null) return null
  const scaledEnd = Math.min(
    firstChange,
    ANALYSIS_GAIN_ADJUSTMENT_GAIN_WINDOW_SAMPLES - 1
  )
  let maximum = 0
  for (
    let sample = 0;
    sample < ANALYSIS_GAIN_ADJUSTMENT_GAIN_WINDOW_SAMPLES;
    sample++
  ) {
    const value =
      sample <= scaledEnd
        ? Math.fround(source[sample] * scratch.gainScale.scale[sample])
        : source[sample]
    const magnitude = Math.fround(Math.abs(value))
    if (!Number.isNaN(magnitude) && magnitude > maximum) maximum = magnitude
  }
  return maximum
}

/**
 * Reference absolute-or-relative peak limit. NaN never overflows.
 *
 * @param {number} sourcePeak Unscaled source peak.
 * @param {number} gainPeak Gain-scaled candidate peak.
 * @returns {boolean} Whether the candidate overflows.
 */
export function gainPeakOverflows(sourcePeak, gainPeak) {
  return (
    gainPeak > OVERFLOW_ABSOLUTE_LIMIT ||
    gainPeak > Math.fround(sourcePeak * OVERFLOW_RELATIVE_FACTOR)
  )
}

/**
 * Apply the planned gain envelope to source samples for candidate comparison.
 *
 * @param {Float32Array} source
 * @param {object} previousRecord
 * @param {object} currentRecord
 * @param {Float32Array} destination
 * @param {LowRateGainScratch} scratch
 * @returns {boolean}
 */
function materializeGainScaled(
  source,
  previousRecord,
  currentRecord,
  destination,
  scratch
) {
  for (
    let sample = 0;
    sample < ANALYSIS_GAIN_ADJUSTMENT_GAIN_WINDOW_SAMPLES;
    sample++
  ) {
    destination[sample] = source[sample]
  }
  if (!gainRecordPairIsActive(previousRecord, currentRecord)) return true
  return (
    applyForwardGainScale(
      previousRecord,
      currentRecord,
      destination,
      scratch.gainScale
    ) !== null
  )
}

/**
 * Compare one current-record alternative in reconstructed sample space.
 *
 * @param {Float32Array} source Gain-window samples.
 * @param {object} previousRecord Previous-frame record.
 * @param {object} incumbentRecord Current incumbent record.
 * @param {object} candidateRecord Candidate replacement record.
 * @param {LowRateGainScratch} scratch Reusable comparison work.
 * @returns {SignalComparison|null} Exact comparison, or `null` if invalid.
 */
export function compareGainRecordAlternative(
  source,
  previousRecord,
  incumbentRecord,
  candidateRecord,
  scratch
) {
  if (
    !materializeGainScaled(
      source,
      previousRecord,
      incumbentRecord,
      scratch.incumbent,
      scratch
    ) ||
    !materializeGainScaled(
      source,
      previousRecord,
      candidateRecord,
      scratch.candidate,
      scratch
    )
  ) {
    return null
  }
  return compareSignalsExact(
    scratch.candidate,
    scratch.incumbent,
    scratch.effect
  )
}

/**
 * Copy one analysis band window into reusable comparison samples.
 *
 * @param {EncodeAnalysisState} analysis
 * @param {number} band
 * @param {LowRateGainScratch} scratch
 * @returns {Float32Array}
 */
function loadGainBand(analysis, band, scratch) {
  analysis.copyBandSamples(band, 0, scratch.source)
  return scratch.source
}

/**
 * Compare a candidate band with its neighboring band peak envelope.
 *
 * @param {EncodeAnalysisState} analysis
 * @param {number} sourceBand
 * @param {LowRateGainScratch} scratch
 * @returns {PeakEnvelopeComparison}
 */
function neighborPeakEffect(analysis, sourceBand, scratch) {
  loadPeakEnvelopeReference(
    scratch.source,
    GAIN_EVENT_SAMPLE_OFFSET,
    GAIN_EVENT_SAMPLES_PER_BLOCK,
    scratch.peakEnvelopes
  )
  loadGainBand(analysis, sourceBand, scratch)
  return comparePeakEnvelopeCandidate(
    scratch.source,
    GAIN_EVENT_SAMPLE_OFFSET,
    GAIN_EVENT_SAMPLES_PER_BLOCK,
    scratch.peakEnvelopes
  )
}

/**
 * Measure the peak-envelope similarity between paired stereo bands.
 *
 * @param {EncodeAnalysisState} left
 * @param {EncodeAnalysisState} right
 * @param {number} band
 * @param {LowRateGainScratch} scratch
 * @returns {PeakEnvelopeComparison}
 */
function stereoPeakEffect(left, right, band, scratch) {
  loadGainBand(left, band, scratch)
  loadPeakEnvelopeReference(
    scratch.source,
    GAIN_EVENT_SAMPLE_OFFSET,
    GAIN_EVENT_SAMPLES_PER_BLOCK,
    scratch.peakEnvelopes
  )
  loadGainBand(right, band, scratch)
  return comparePeakEnvelopeCandidate(
    scratch.source,
    GAIN_EVENT_SAMPLE_OFFSET,
    GAIN_EVENT_SAMPLES_PER_BLOCK,
    scratch.peakEnvelopes
  )
}

/**
 * Find the highest-level gain entry that drops toward the next or tail level.
 *
 * @param {object} record Gain record to inspect.
 * @returns {i32} Entry index, or `-1` when no drop entry exists.
 */
function selectHighestDropEntry(record) {
  const count = Math.min(record.entries, GAIN_SLOT_COUNT)
  let bestEntry = -1
  let bestLevel = -1
  for (let entry = 0; entry < count; entry++) {
    const level = record.levels[entry]
    const levelAfter =
      entry + 1 < count ? record.levels[entry + 1] : GAIN_LEVEL_DEFAULT
    if (level > levelAfter && level > bestLevel) {
      bestLevel = level
      bestEntry = entry
    }
  }
  return bestEntry
}

/**
 * Greedily clamp an overflowing gain record in place by stepping down its highest
 * drop entry until the reconstructed gain-scaled peak fits within limits.
 *
 * @param {Float32Array} source Gain-window samples.
 * @param {object} previousRecord Previous-frame gain record.
 * @param {object} record Current-frame gain record to clamp in place.
 * @param {LowRateGainScratch} scratch Reusable scale work.
 * @returns {number} Final gain-scaled maximum magnitude.
 */
export function clampGainRecordOverflow(
  source,
  previousRecord,
  record,
  scratch
) {
  const sourcePeak = maximumGainWindowMagnitude(source)
  let scaledPeak = maximumGainScaledMagnitude(
    source,
    previousRecord,
    record,
    scratch
  )
  if (scaledPeak === null) {
    throw new Error('ATRAC3plus gain overflow record is unrepresentable')
  }
  while (
    gainRecordIsActive(record) &&
    gainPeakOverflows(sourcePeak, scaledPeak)
  ) {
    const entry = selectHighestDropEntry(record)
    if (entry < 0) break
    record.levels[entry]--
    normalizeGainRecord(
      record,
      ANALYSIS_GAIN_OVERFLOW_NORMALIZE_TAIL_LEVEL,
      true
    )
    scaledPeak = maximumGainScaledMagnitude(
      source,
      previousRecord,
      record,
      scratch
    )
    if (scaledPeak === null) {
      throw new Error('ATRAC3plus gain overflow path is unrepresentable')
    }
  }
  return scaledPeak
}

/**
 * Lower detected records through direct stereo/adjacent close-record merging
 * and greedy overflow clamping into a detached plan.
 * Persistent channel state remains untouched until the returned plan commits.
 *
 * @param {EncodeChannelState[]} channelBlocks Detached coding-unit channel blocks.
 * @param {EncodeAnalysisState[]} analysisStates Detached channel analysis states.
 * @param {number} bandCount Active gain-band count.
 * @param {number} _coreMode Profile core-mode selector.
 * @param {GainRecordPlan} detectedPlan Raw detector publication plan.
 * @param {LowRateGainScratch} scratch Reusable adjustment work.
 * @returns {GainRecordPlan} Detached adjusted publication plan.
 */
export function planLowModeGainAdjustment(
  channelBlocks,
  analysisStates,
  bandCount,
  _coreMode,
  detectedPlan,
  scratch
) {
  if (
    !Array.isArray(channelBlocks) ||
    !Array.isArray(analysisStates) ||
    !scratch ||
    !(detectedPlan instanceof GainRecordPlan)
  ) {
    throw new TypeError('ATRAC3plus low-rate gain adjustment input is invalid')
  }
  const channelCount = Math.min(
    channelBlocks.length,
    analysisStates.length,
    detectedPlan.channelCount,
    ANALYSIS_GAIN_ADJUSTMENT_GAIN_MAX_CHANNELS
  )
  if (channelCount < 1) {
    throw new RangeError('ATRAC3plus low-rate gain adjustment has no channels')
  }
  const activeBands = Math.min(Math.max(bandCount, 0), GAIN_BAND_COUNT)
  scratch.publication.clear(channelCount)
  const records = scratch.publication.records
  for (let channel = 0; channel < channelCount; channel++) {
    for (let band = 0; band < GAIN_BAND_COUNT; band++) {
      detectedPlan.records[channel][band].copyTo(records[channel][band])
    }
  }

  if (channelCount === 2) {
    for (let band = 0; band < activeBands; band++) {
      const primary = records[0][band]
      const secondary = records[1][band]
      const planned = planCloseRecordsBetweenChannels(
        primary,
        secondary,
        scratch.recordPolicy
      )
      if (
        (!planned[0].codedEquals(primary) ||
          !planned[1].codedEquals(secondary)) &&
        recordMergeHasTemporalSupport(
          stereoPeakEffect(analysisStates[0], analysisStates[1], band, scratch)
        )
      ) {
        planned[0].copyTo(primary)
        planned[1].copyTo(secondary)
      }
    }
  }

  for (let channel = 0; channel < channelCount; channel++) {
    const channelRecords = records[channel]
    const peerBand1 = channelCount === 2 ? records[1 - channel][1] : null
    adjustBand0RecordFromBand1(
      channelRecords,
      peerBand1,
      channelCount,
      activeBands,
      scratch.recordPolicy
    )
    if (activeBands > 3) {
      for (let band = 2; band < activeBands - 1; band++) {
        const current = channelRecords[band]
        if (
          !planCloseRecordFromPeer(
            current,
            channelRecords[band + 1],
            scratch.recordPolicy.mergedRecord
          )
        ) {
          continue
        }
        loadGainBand(analysisStates[channel], band, scratch)
        if (
          recordMergeHasTemporalSupport(
            neighborPeakEffect(analysisStates[channel], band + 1, scratch)
          )
        ) {
          scratch.recordPolicy.mergedRecord.copyTo(current)
        }
      }
    }
  }

  for (let band = 0; band < activeBands; band++) {
    for (let channel = 0; channel < channelCount; channel++) {
      const current = records[channel][band]
      if (!gainRecordIsActive(current)) continue
      const source = loadGainBand(analysisStates[channel], band, scratch)
      clampGainRecordOverflow(
        source,
        channelBlocks[channel].previousGainRecords[band],
        current,
        scratch
      )
    }
  }

  return scratch.publication
}
