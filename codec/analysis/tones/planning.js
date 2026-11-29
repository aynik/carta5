/** Detached per-coding-unit ATRAC3plus GHN tone planning and residual subtraction. */

import {
  channelAndDifferencePower,
  channelCorrelationDb,
} from '../perceptual.js'
import {
  applyToneBand0UpperMask,
  extractToneCandidates,
  planToneGate,
  planToneWindow,
  selectToneBandCount,
  writeToneJointRatioMask,
  writeToneWindowedSpectrum,
} from './detection.js'
import { synthesizeTonePair, writeToneResidual } from '../../signal/tone.js'
import {
  CODING_UNIT_MAX_CHANNELS,
  TONE_ANALYSIS_BANDS,
  TONE_ANALYSIS_FRAME_SAMPLES,
  TONE_CURRENT_SLOT,
  TONE_HEADER_BAND_COUNT_WORD,
  TONE_HEADER_ENABLE_WORD,
  TONE_HEADER_FREQUENCY_ARRAY_WORD,
  TONE_HEADER_JOINT_ARRAY_WORD,
  TONE_HEADER_MODE_WORD,
  TONE_HIGH_RATE_BUDGET_BITS,
  TONE_INDEPENDENT_AMPLITUDE_MODE,
  TONE_ITEM_MAP_LENGTH,
  TONE_JOINT_MIX_SCALE,
  TONE_MAX_EXTRACTED_ENTRIES,
  TONE_PREVIOUS_SLOT,
  TONE_RESIDUAL_SLOT,
  TONE_SOURCE_SAMPLE,
} from '../../core/constants.js'

/**
 * Reset one reusable tone synthesis record to its empty gated state.
 *
 * @param {ToneSynthesisRecord} record Target tone record.
 */
function resetToneRecord(record) {
  record.clear()
  record.gateEndIndex = 32
}

/**
 * Compute total 256-sample energy for one subband row.
 *
 * @param {Float32Array} source Subband samples.
 * @returns {number} Sum of squared samples.
 */
function framePower(source) {
  let sum = 0
  for (let index = 0; index < TONE_ANALYSIS_FRAME_SAMPLES; index++) {
    const sample = source[index]
    sum += sample * sample
  }
  return sum
}

/**
 * Snapshot source subband windows and clear scratch records for active channels.
 *
 * @param {EncodeChannelState[]} channelBlocks Frame channel blocks.
 * @param {EncodeAnalysisState[]} analysisStates Frame analysis states.
 * @param {CodingUnitChannels} channels Coding-unit channel map.
 * @param {ToneAnalysisScratch} scratch Reusable tone scratch.
 */
function captureToneSource(channelBlocks, analysisStates, channels, scratch) {
  scratch.sourcePresent.fill(0)
  scratch.recordPresent.fill(0)
  for (let ordinal = 0; ordinal < channels.length; ordinal++) {
    const channelIndex = channels.at(ordinal)
    const analysis = analysisStates[channelIndex]
    const block = channelBlocks[channelIndex]
    if (!analysis || !block) continue
    scratch.sourcePresent[ordinal] = 1
    for (let band = 0; band < TONE_ANALYSIS_BANDS; band++) {
      analysis.copyBandSamples(
        band,
        TONE_SOURCE_SAMPLE,
        scratch.sourceRows[ordinal][band]
      )
    }
    const slot = block.toneSlots[TONE_CURRENT_SLOT]
    if (!slot?.active) continue
    scratch.recordPresent[ordinal] = 1
    for (let band = 0; band < TONE_ANALYSIS_BANDS; band++) {
      resetToneRecord(scratch.records[ordinal][band])
    }
  }
}

/**
 * Measure per-band power and stereo joint/polarity-invert flags.
 *
 * @param {number} channelCount Active coding-unit channel count.
 * @param {ToneAnalysisScratch} scratch Reusable tone scratch.
 */
function measureToneBandPower(channelCount, scratch) {
  for (const power of scratch.bandPower) power.fill(0)
  scratch.bandPowerSum.fill(0)
  scratch.jointFlags.fill(0)
  scratch.mixFlags.fill(0)
  if (channelCount === 2) {
    for (let band = 0; band < TONE_ANALYSIS_BANDS; band++) {
      const powers = channelAndDifferencePower(
        scratch.sourceRows[0][band],
        scratch.sourceRows[1][band],
        TONE_ANALYSIS_FRAME_SAMPLES,
        scratch.powerTriplet
      )
      const leftPower = powers[0] * (1 / TONE_ANALYSIS_FRAME_SAMPLES)
      const rightPower = powers[1] * (1 / TONE_ANALYSIS_FRAME_SAMPLES)
      scratch.bandPower[0][band] = leftPower
      scratch.bandPower[1][band] = rightPower
      scratch.bandPowerSum[band] = leftPower + rightPower
      const correlation = channelCorrelationDb(powers[0], powers[1], powers[2])
      if (!Number.isNaN(correlation) && correlation >= 20) {
        scratch.jointFlags[band] = 1
      } else if (!Number.isNaN(correlation) && correlation < -11) {
        scratch.jointFlags[band] = 1
        scratch.mixFlags[band] = 1
      }
    }
    return
  }
  for (let ordinal = 0; ordinal < channelCount; ordinal++) {
    for (let band = 0; band < TONE_ANALYSIS_BANDS; band++) {
      const power =
        framePower(scratch.sourceRows[ordinal][band]) *
        (1 / TONE_ANALYSIS_FRAME_SAMPLES)
      scratch.bandPower[ordinal][band] = power
      scratch.bandPowerSum[band] += power
    }
  }
}

/**
 * Mix stereo channels into a joint mono analysis row (`0.5 * (L +/- R)`).
 *
 * @param {Float32Array} left Left channel source row.
 * @param {Float32Array} right Right channel source row.
 * @param {i32} invertRight Non-zero to subtract right channel.
 * @param {Float32Array} destination Output 256-sample mixed row.
 * @returns {Float32Array} The mixed row.
 */
function writeMixedStereoRow(left, right, invertRight, destination) {
  for (let sample = 0; sample < TONE_ANALYSIS_FRAME_SAMPLES; sample++) {
    const combined =
      invertRight !== 0
        ? left[sample] - right[sample]
        : left[sample] + right[sample]
    destination[sample] = Math.fround(combined * TONE_JOINT_MIX_SCALE)
  }
  return destination
}

/**
 * Return whether any active channel has previous-slot tone entries in the given band.
 *
 * @param {EncodeChannelState[]} channelBlocks Frame channel blocks.
 * @param {CodingUnitChannels} channels Coding-unit channel map.
 * @param {number} band Band index.
 * @returns {boolean} `true` if any channel has previous entries in `band`.
 */
function hasPreviousBandEntries(channelBlocks, channels, band) {
  for (let ordinal = 0; ordinal < channels.length; ordinal++) {
    const prevSlot =
      channelBlocks[channels.at(ordinal)].toneSlots[TONE_PREVIOUS_SLOT]
    if (prevSlot?.active && (prevSlot.records[band]?.entryCount ?? 0) > 0) {
      return true
    }
  }
  return false
}

/**
 * Plan, extract, and subtract GHN tone components for one coding unit.
 *
 * @param {EncodeChannelState[]} channelBlocks Detached frame channel blocks.
 * @param {EncodeAnalysisState[]} analysisStates Detached frame analysis states.
 * @param {CodingUnitChannels} channels Coding-unit channel indices.
 * @param {i32} toneEnabled Non-zero when tone extraction is enabled for this coding unit.
 * @param {i32} budgetBits Coding-unit bit budget.
 * @param {ToneAnalysisScratch} scratch Reusable 2-band tone scratch.
 * @returns {void}
 */
export function planCodingUnitTones(
  channelBlocks,
  analysisStates,
  channels,
  toneEnabled,
  budgetBits,
  scratch
) {
  const channelCount = channels.length
  if (channelCount < 1 || channelCount > CODING_UNIT_MAX_CHANNELS) return

  let anyPrevious = false
  for (let band = 0; band < TONE_ANALYSIS_BANDS; band++) {
    if (hasPreviousBandEntries(channelBlocks, channels, band)) {
      anyPrevious = true
      break
    }
  }

  const primaryBlock = channelBlocks[channels.at(0)]
  const primaryCurrentSlot = primaryBlock.toneSlots[TONE_CURRENT_SLOT]
  if (!toneEnabled && !anyPrevious) {
    for (let ordinal = 0; ordinal < channelCount; ordinal++) {
      const slot =
        channelBlocks[channels.at(ordinal)].toneSlots[TONE_CURRENT_SLOT]
      if (slot?.active) {
        slot.shared.fill(0)
        for (let band = 0; band < TONE_ANALYSIS_BANDS; band++) {
          resetToneRecord(slot.records[band])
        }
      }
    }
    return
  }

  captureToneSource(channelBlocks, analysisStates, channels, scratch)
  measureToneBandPower(channelCount, scratch)

  scratch.resolvedJointFlags.fill(0)
  scratch.resolvedMixFlags.fill(0)

  let remainingBudget = TONE_ITEM_MAP_LENGTH
  const highRate = budgetBits >= TONE_HIGH_RATE_BUDGET_BITS
  const extractBands = selectToneBandCount(
    toneEnabled !== 0,
    scratch.bandPowerSum,
    TONE_ANALYSIS_BANDS
  )

  if (toneEnabled !== 0) {
    for (let band = 0; band < extractBands; band++) {
      if (remainingBudget <= 0) break
      const isJoint = channelCount === 2 && scratch.jointFlags[band] !== 0
      const invertRight = isJoint ? scratch.mixFlags[band] : 0

      if (isJoint) {
        const primaryPrev =
          primaryBlock.toneSlots[TONE_PREVIOUS_SLOT].records[band]
        const gate = planToneGate(
          scratch.sourceRows[0][band],
          scratch,
          scratch.gates[0][band]
        )
        const window = planToneWindow(gate, primaryPrev, scratch.window)
        const mixed = writeMixedStereoRow(
          scratch.sourceRows[0][band],
          scratch.sourceRows[1][band],
          invertRight,
          scratch.mixed
        )
        writeToneWindowedSpectrum(
          scratch.sourceRows[0][band],
          window.leftIndex,
          window.rightIndex,
          scratch.primarySpectrum,
          scratch
        )
        writeToneWindowedSpectrum(
          scratch.sourceRows[1][band],
          window.leftIndex,
          window.rightIndex,
          scratch.secondarySpectrum,
          scratch
        )
        writeToneJointRatioMask(
          scratch.primarySpectrum,
          scratch.secondarySpectrum,
          scratch.frequencyMask
        )
        writeToneWindowedSpectrum(
          mixed,
          window.leftIndex,
          window.rightIndex,
          scratch.spectrum,
          scratch
        )
        applyToneBand0UpperMask(band, scratch.spectrum, scratch.frequencyMask)

        const bandLimit = Math.min(TONE_MAX_EXTRACTED_ENTRIES, remainingBudget)
        const plan = extractToneCandidates(
          mixed,
          window,
          scratch.frequencyMask,
          bandLimit,
          highRate,
          scratch,
          scratch.entryPlan
        )
        if (plan.entryCount > 0) {
          gate.commitTo(scratch.records[0][band])
          window.commitTo(scratch.records[0][band])
          plan.commitTo(scratch.records[0][band])
          scratch.records[0][band].copyTo(scratch.records[1][band])
          scratch.resolvedJointFlags[band] = 1
          scratch.resolvedMixFlags[band] = invertRight
          remainingBudget -= plan.entryCount
        }
      } else {
        for (let ordinal = 0; ordinal < channelCount; ordinal++) {
          if (remainingBudget <= 0) break
          const block = channelBlocks[channels.at(ordinal)]
          const previous = block.toneSlots[TONE_PREVIOUS_SLOT].records[band]
          const source = scratch.sourceRows[ordinal][band]
          const gate = planToneGate(
            source,
            scratch,
            scratch.gates[ordinal][band]
          )
          const window = planToneWindow(gate, previous, scratch.window)
          writeToneWindowedSpectrum(
            source,
            window.leftIndex,
            window.rightIndex,
            scratch.spectrum,
            scratch
          )
          scratch.frequencyMask.fill(1)
          applyToneBand0UpperMask(band, scratch.spectrum, scratch.frequencyMask)
          const bandLimit = Math.min(
            TONE_MAX_EXTRACTED_ENTRIES,
            remainingBudget
          )
          const plan = extractToneCandidates(
            source,
            window,
            scratch.frequencyMask,
            bandLimit,
            highRate,
            scratch,
            scratch.entryPlan
          )
          if (plan.entryCount > 0) {
            gate.commitTo(scratch.records[ordinal][band])
            window.commitTo(scratch.records[ordinal][band])
            plan.commitTo(scratch.records[ordinal][band])
            remainingBudget -= plan.entryCount
          }
        }
      }
    }
  }

  let lastActiveBand = -1
  for (let band = 0; band < TONE_ANALYSIS_BANDS; band++) {
    for (let ordinal = 0; ordinal < channelCount; ordinal++) {
      if (scratch.records[ordinal][band].entryCount > 0) {
        lastActiveBand = band
      }
    }
  }

  const headerEnabled = lastActiveBand >= 0 ? 1 : 0
  const headerBandCount = lastActiveBand >= 0 ? lastActiveBand + 1 : 0
  const currentAmplitudeMode =
    headerEnabled !== 0 ? TONE_INDEPENDENT_AMPLITUDE_MODE : 0

  // Publish syntax headers into slot 4 before synthesizing residuals so encoder
  // subtraction matches decoder reconstruction identically.
  if (primaryCurrentSlot?.active) {
    primaryCurrentSlot.shared.fill(0)
    primaryCurrentSlot.shared[TONE_HEADER_ENABLE_WORD] = headerEnabled
    primaryCurrentSlot.shared[TONE_HEADER_MODE_WORD] = currentAmplitudeMode
    primaryCurrentSlot.shared[TONE_HEADER_BAND_COUNT_WORD] = headerBandCount
    for (let band = 0; band < headerBandCount; band++) {
      primaryCurrentSlot.shared[TONE_HEADER_JOINT_ARRAY_WORD + band] =
        scratch.resolvedJointFlags[band]
      primaryCurrentSlot.shared[TONE_HEADER_FREQUENCY_ARRAY_WORD + band] =
        scratch.resolvedMixFlags[band]
    }
  }

  const primaryPrevHeader = primaryBlock.toneSlots[TONE_PREVIOUS_SLOT]?.shared
  const previousAmplitudeMode = primaryPrevHeader?.[TONE_HEADER_MODE_WORD] ?? 0

  for (let ordinal = 0; ordinal < channelCount; ordinal++) {
    const channelIndex = channels.at(ordinal)
    const block = channelBlocks[channelIndex]
    const analysis = analysisStates[channelIndex]
    const prevSlot = block.toneSlots[TONE_PREVIOUS_SLOT]
    const currSlot = block.toneSlots[TONE_CURRENT_SLOT]
    if (!currSlot?.active) continue

    for (let band = 0; band < TONE_ANALYSIS_BANDS; band++) {
      const previous = prevSlot.records[band]
      const current = scratch.records[ordinal][band]
      current.copyTo(currSlot.records[band])
      if (previous.entryCount === 0 && current.entryCount === 0) continue

      const prevPolarity =
        primaryPrevHeader?.[TONE_HEADER_FREQUENCY_ARRAY_WORD + band] ?? 0
      const currPolarity = scratch.resolvedMixFlags[band]
      const contribution = synthesizeTonePair(
        previous,
        current,
        previousAmplitudeMode,
        prevPolarity,
        currentAmplitudeMode,
        currPolarity,
        ordinal,
        scratch.synthesis
      )
      writeToneResidual(
        scratch.sourceRows[ordinal][band],
        contribution,
        analysis.bandSlots[band][TONE_RESIDUAL_SLOT]
      )
    }
  }
}
