/** Compact ATRAC3plus GHN tone gating, windowing, and sinusoid extraction. */

import {
  TONE_SCALE_FACTOR_VALUES,
  TONE_SYNTHESIS_SINE,
} from '../../core/tables.js'
import { powerSpectrum256 } from '../../signal/dft.js'
import { absoluteMaximum } from '../../utils.js'
import {
  TONE_ANALYSIS_BANDS,
  TONE_ANALYSIS_FRAME_SAMPLES,
  TONE_ANALYSIS_SOURCE_SAMPLES,
  TONE_BAND_COMMIT_RETENTION,
  TONE_BAND_COMMIT_RETENTION_LOW,
  TONE_DFT_BINS,
  TONE_MAGNITUDE_LIMIT,
  TONE_MAGNITUDE_SCALE,
  TONE_MAX_ENTRIES,
  TONE_MAX_EXTRACTED_ENTRIES,
  TONE_MAX_EXTRACTED_ENTRIES_LOW,
  TONE_MIN_BAND_POWER,
  TONE_MIN_CONDITION_RATIO,
  TONE_MIN_PEAK_TO_MEAN_FIRST,
  TONE_MIN_PEAK_TO_MEAN_FIRST_LOW,
  TONE_MIN_PEAK_TO_MEAN_NEXT,
  TONE_MIN_PEAK_TO_MEAN_NEXT_LOW,
  TONE_MIN_WINDOW_SAMPLES,
  TONE_PHASE_BUCKET_SCALE,
  TONE_PRE_GATE_PEAK_RATIO,
  TONE_RETENTION_FIRST,
  TONE_RETENTION_FIRST_LOW,
  TONE_RETENTION_NEXT,
  TONE_RETENTION_NEXT_LOW,
} from '../../core/constants.js'

/**
 * Return the one- or two-band extraction prefix selected by frame power.
 *
 * @param {boolean} enabled Whether tone extraction is enabled.
 * @param {Float32Array} bandPowerSum Combined power by band.
 * @param {number} bandCount Active band count.
 * @returns {number} Selected extraction prefix length.
 */
export function selectToneBandCount(enabled, bandPowerSum, bandCount) {
  const activeBands = Math.min(Math.max(bandCount | 0, 0), TONE_ANALYSIS_BANDS)
  if (!enabled || activeBands <= 1) return activeBands
  return bandPowerSum[1] > Math.fround(bandPowerSum[0] * 16) ? 2 : 1
}

/**
 * Compute a 128-bin power spectrum over one explicit tone window.
 *
 * @param {Float32Array} source Tone source samples.
 * @param {number} start Window start sample.
 * @param {number} end Window end sample.
 * @param {Float32Array} destination Caller-owned 128-bin spectrum.
 * @param {ToneAnalysisScratch} scratch Reusable FFT scratch.
 * @returns {Float32Array} The populated power spectrum.
 */
export function writeToneWindowedSpectrum(
  source,
  start,
  end,
  destination,
  scratch
) {
  const span = end - start
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    span < 0 ||
    end > TONE_ANALYSIS_FRAME_SAMPLES ||
    source.length < end
  ) {
    throw new RangeError('ATRAC3plus tone window is invalid')
  }
  scratch.windowSamples.fill(0)
  if (span > 0) {
    scratch.windowSamples.set(source.subarray(start, end), start)
  }
  return powerSpectrum256(
    scratch.windowSamples,
    destination,
    scratch.fftReal,
    scratch.fftImag
  )
}

/**
 * Select bins whose stereo power ratio permits joint sinusoidal extraction.
 *
 * @param {Float32Array} primary Primary-channel power spectrum.
 * @param {Float32Array} secondary Secondary-channel power spectrum.
 * @param {Float32Array} destination Caller-owned binary mask.
 * @returns {Float32Array} The destination mask.
 */
export function writeToneJointRatioMask(primary, secondary, destination) {
  destination.fill(0)
  for (let bin = 1; bin < TONE_DFT_BINS; bin++) {
    const denominator = secondary[bin]
    if (!(denominator > 0)) continue
    const ratio = primary[bin] / denominator
    if (ratio > 0.25 && ratio < 4) destination[bin] = 1
  }
  return destination
}

/**
 * Suppress band-0 upper bins when lower-frequency energy strongly dominates.
 *
 * @param {number} band Analysis-band index.
 * @param {Float32Array} spectrum Power spectrum.
 * @param {Float32Array} frequencyMask Mutable frequency mask.
 * @returns {Float32Array} The updated frequency mask.
 */
export function applyToneBand0UpperMask(band, spectrum, frequencyMask) {
  if (band !== 0) return frequencyMask
  let lowerPower = 0
  let upperPower = 0
  for (let bin = 0; bin < 64; bin++) lowerPower += spectrum[bin]
  for (let bin = 64; bin < TONE_DFT_BINS; bin++) upperPower += spectrum[bin]
  if (upperPower > 0 && lowerPower > upperPower * 16) {
    frequencyMask.fill(0, 64, TONE_DFT_BINS)
  }
  return frequencyMask
}

/**
 * Detect current-frame attack and release gate boundaries from 320 subband samples.
 *
 * @param {Float32Array} samples Complete 320-sample tone analysis row.
 * @param {ToneAnalysisScratch} scratch Reusable gate measurements.
 * @param {ToneGate} destination Gate to overwrite.
 * @returns {ToneGate} The populated gate.
 */
export function planToneGate(samples, scratch, destination) {
  if (
    !(samples instanceof Float32Array) ||
    samples.length < TONE_ANALYSIS_SOURCE_SAMPLES
  ) {
    throw new RangeError('ATRAC3plus tone gate requires 320 samples')
  }
  const precedingPeak = absoluteMaximum(samples, 64, 128)
  const precedingEndPeak = absoluteMaximum(samples, 120, 128)
  const futureMax = absoluteMaximum(samples, 256, 320)
  const futureStartMax = absoluteMaximum(samples, 256, 260)

  let peak = 0
  let peakGroup = 0
  for (let group = 0; group < 32; group++) {
    const start = 128 + group * 4
    const groupPeak = absoluteMaximum(samples, start, start + 4)
    scratch.groupMax[group] = groupPeak
    if (groupPeak > peak) {
      peak = groupPeak
      peakGroup = group
    }
  }

  let pivot = futureMax > peak ? 32 : peakGroup
  scratch.attackRatio.fill(0)
  let running = precedingPeak
  for (let group = 0; group < 32; group++) {
    const groupPeak = scratch.groupMax[group]
    if (groupPeak > running) running = groupPeak
    const threshold = 4 * running
    if (group < 31) {
      if (scratch.groupMax[group + 1] > threshold && peak > 0) {
        scratch.attackRatio[group] = groupPeak / peak
      }
    } else if (futureStartMax > threshold && peak > 0) {
      scratch.attackRatio[group] = groupPeak / futureStartMax
    }
  }

  let startValid = 0
  let startIndex = -1
  for (let group = 0; group < pivot; group++) {
    if (scratch.attackRatio[group] > 0) {
      startValid = 1
      startIndex = group
    }
  }
  if (startValid !== 0) {
    if (startIndex < 30) startIndex += 2
    else if (startIndex < 31) startIndex++
  }

  if (precedingPeak > peak) pivot = 0
  for (let group = 0; group < 32; group += 2) {
    const chosen = Math.max(
      scratch.groupMax[group],
      scratch.groupMax[group + 1]
    )
    scratch.pairMax[group] = chosen
    scratch.pairMax[group + 1] = chosen
  }

  scratch.releaseRatio.fill(0)
  let tailMax = futureMax
  for (let group = 31; group >= pivot; group--) {
    const current = scratch.pairMax[group]
    if (current > tailMax) tailMax = current
    const threshold = 2 * tailMax
    if (group >= 1) {
      if (scratch.pairMax[group - 1] > threshold && peak > 0) {
        scratch.releaseRatio[group] = current / peak
      }
    } else if (precedingEndPeak > threshold) {
      scratch.releaseRatio[group] = current / precedingEndPeak
    }
  }

  let endValid = 0
  let endIndex = 32
  for (let group = 31; group >= pivot; group--) {
    if (scratch.releaseRatio[group] > 0) {
      endValid = 1
      endIndex = group
    }
  }
  if (endValid !== 0 && endIndex > 29) endIndex = 31

  return destination.set(
    startValid,
    endValid,
    startValid !== 0 ? startIndex : -1,
    endValid !== 0 ? endIndex : 32
  )
}

/**
 * Combine the current gate with the previous tone record into a synthesis window.
 *
 * @param {ToneGate} gate Current detector gate.
 * @param {ToneSynthesisRecord} history Previous tone syntax record.
 * @param {ToneWindow} destination Window to overwrite.
 * @returns {ToneWindow} The populated window.
 */
export function planToneWindow(gate, history, destination) {
  let leftIndex
  let hasLeftFade
  if (
    gate.startValid === 0 ||
    (gate.endValid !== 0 && gate.endIndex <= gate.startIndex)
  ) {
    if (history.gateStartValid !== 0) {
      leftIndex = history.gateStartIndex << 2
      hasLeftFade = 1
    } else {
      leftIndex = 0
      hasLeftFade = 0
    }
  } else {
    leftIndex = gate.startIndex * 4 + 128
    hasLeftFade = 1
  }

  let endValue = history.gateEndIndex * 4
  let hasRightFade
  if (history.gateEndValid === 0 || endValue < leftIndex) {
    if (gate.endValid !== 0) {
      endValue = gate.endIndex * 4 + 128
      hasRightFade = 1
    } else {
      endValue = TONE_ANALYSIS_FRAME_SAMPLES
      hasRightFade = 0
    }
  } else {
    hasRightFade = 1
  }
  const rightIndex = Math.min(endValue + 4, TONE_ANALYSIS_FRAME_SAMPLES)
  return destination.set(hasLeftFade, hasRightFade, leftIndex, rightIndex)
}

/**
 * Find the strongest active masked spectral bin that passes the tonality check.
 *
 * @param {Float32Array} spectrum 128-bin power spectrum.
 * @param {Float32Array} frequencyMask Per-bin multiplier mask.
 * @param {number} span Active window length in samples.
 * @param {number} [threshold=TONE_MIN_PEAK_TO_MEAN_FIRST] Full-window peak-to-mean threshold.
 * @returns {number} Strongest tonal bin in `1..127`, or `-1` when non-tonal.
 */
export function selectTonalPeakBin(
  spectrum,
  frequencyMask,
  span,
  threshold = TONE_MIN_PEAK_TO_MEAN_FIRST
) {
  let peakBin = -1
  let peakPower = 0
  let totalPower = 0
  let activeBins = 0
  for (let bin = 1; bin < TONE_DFT_BINS; bin++) {
    const mask = frequencyMask[bin]
    if (!(mask > 0)) continue
    const power = spectrum[bin] * mask
    totalPower += power
    activeBins++
    if (power > peakPower) {
      peakPower = power
      peakBin = bin
    }
  }
  if (peakBin < 1 || activeBins === 0 || !(totalPower > TONE_MIN_BAND_POWER)) {
    return -1
  }
  const meanPower = totalPower / activeBins
  const minPeakToMean = Math.max(
    8,
    threshold * (span / TONE_ANALYSIS_FRAME_SAMPLES)
  )
  return peakPower >= minPeakToMean * meanPower ? peakBin : -1
}

/**
 * Convert a fitted sinusoid magnitude to its nearest ATRAC3plus scale-factor index.
 *
 * @param {number} magnitude Fitted sinusoid amplitude.
 * @returns {number} Quantized scale-factor index in `0..63`.
 */
function toneScaleFactorIndexFromMagnitude(magnitude) {
  const scaled = magnitude * TONE_MAGNITUDE_SCALE
  if (!(scaled >= TONE_MAGNITUDE_LIMIT)) return 0
  let position = 0x20
  let step = 0x10
  while (step > 0) {
    if (TONE_SCALE_FACTOR_VALUES[position] > scaled) position -= step
    else position += step
    step >>= 1
  }
  if (position <= 0x3e && scaled > TONE_SCALE_FACTOR_VALUES[position]) {
    position++
  }
  return position
}

/**
 * Quantize a fitted table phase index into a 5-bit coded phase base.
 *
 * @param {number} phase Table phase index in `0..2047`.
 * @returns {number} Coded phase base in `0..31`.
 */
function tonePhaseBucket(phase) {
  return Math.floor(phase * TONE_PHASE_BUCKET_SCALE + 0.5) & 0x1f
}

/**
 * Compute sample energy across `[start, end)`.
 *
 * @param {Float32Array} source Sample buffer.
 * @param {i32} start Start offset.
 * @param {i32} end Exclusive end offset.
 * @returns {number} Sum of squared samples.
 */
function windowEnergy(source, start, end) {
  let energy = 0
  for (let index = start; index < end; index++) {
    const sample = source[index]
    energy += sample * sample
  }
  return energy
}

/**
 * Evaluate the derivative of projected sinusoidal energy with respect to omega.
 *
 * @param {Float32Array} samples Signal samples.
 * @param {i32} start Window start.
 * @param {i32} end Window end.
 * @param {f64} omega Angular frequency in radians/sample.
 * @returns {f64} Signed magnitude-squared gradient.
 */
function toneMagnitudeGradient(samples, start, end, omega) {
  const sineStep = Math.sin(omega)
  const cosineStep = Math.cos(omega)
  let sine = start === 0 ? 0 : Math.sin(omega * start)
  let cosine = start === 0 ? 1 : Math.cos(omega * start)
  let sineProj = 0
  let cosineProj = 0
  let sineDeriv = 0
  let cosineDeriv = 0
  for (let index = start; index < end; index++) {
    const sample = samples[index]
    const weighted = index * sample
    sineProj += sample * sine
    cosineProj += sample * cosine
    sineDeriv += weighted * cosine
    cosineDeriv -= weighted * sine
    const nextSine = sine * cosineStep + cosine * sineStep
    cosine = cosine * cosineStep - sine * sineStep
    sine = nextSine
  }
  return sineProj * sineDeriv + cosineProj * cosineDeriv
}

/**
 * Quantize an angular frequency in `(0, pi)` to a 10-bit ATRAC3plus frequency step.
 *
 * @param {f64} omega Angular frequency in radians/sample.
 * @returns {i32} Emitted frequency step in `1..1023`.
 */
function emittedToneStep(omega) {
  return Math.min(
    Math.max(Math.floor((omega * 1024) / Math.PI + 0.5), 1),
    0x3ff
  )
}

/**
 * Bisect around a DFT peak bin and solve a well-conditioned least-squares sinusoid fit.
 *
 * @param {Float32Array} samples Residual samples.
 * @param {i32} peakBin Peak DFT bin in `1..127`.
 * @param {i32} start Window start.
 * @param {i32} end Window end.
 * @param {object} destination Reusable `{ magnitude, phase, step }` record.
 * @returns {boolean} `true` when a well-conditioned fit succeeded.
 */
function estimateToneSinusoid(samples, peakBin, start, end, destination) {
  const span = end - start
  if (span < TONE_MIN_WINDOW_SAMPLES) return false

  const center = (Math.PI * Math.max(peakBin, 1)) / TONE_DFT_BINS
  const halfBin = Math.PI / TONE_ANALYSIS_FRAME_SAMPLES
  let low = Math.max(center - halfBin, Math.PI / 1024)
  let high = Math.min(center + halfBin, Math.PI - Math.PI / 1024)
  let step = -1
  for (let iter = 0; iter < 5; iter++) {
    const mid = 0.5 * (low + high)
    if (toneMagnitudeGradient(samples, start, end, mid) > 0) low = mid
    else high = mid
    const lowStep = emittedToneStep(low)
    if (lowStep === emittedToneStep(high)) {
      step = lowStep
      break
    }
  }
  if (step < 1) step = emittedToneStep(0.5 * (low + high))
  const omega = (Math.PI * step) / 1024

  const sineStep = Math.sin(omega)
  const cosineStep = Math.cos(omega)
  let sine = start === 0 ? 0 : Math.sin(omega * start)
  let cosine = start === 0 ? 1 : Math.cos(omega * start)
  let sampleCos = 0
  let sampleSin = 0
  let cosEnergy = 0
  let sinEnergy = 0
  let crossEnergy = 0
  for (let index = start; index < end; index++) {
    const sample = samples[index]
    sampleCos += sample * cosine
    sampleSin += sample * sine
    cosEnergy += cosine * cosine
    sinEnergy += sine * sine
    crossEnergy += cosine * sine
    const nextSine = sine * cosineStep + cosine * sineStep
    cosine = cosine * cosineStep - sine * sineStep
    sine = nextSine
  }

  const determinant = cosEnergy * sinEnergy - crossEnergy * crossEnergy
  const minDet = TONE_MIN_CONDITION_RATIO * cosEnergy * sinEnergy
  if (!(determinant > 1e-9) || determinant < minDet) return false

  const cosCoeff =
    (sinEnergy * sampleCos - crossEnergy * sampleSin) / determinant
  const sinCoeff =
    (cosEnergy * sampleSin - crossEnergy * sampleCos) / determinant
  const magnitude = Math.hypot(cosCoeff, sinCoeff)
  if (!Number.isFinite(magnitude) || !(magnitude > 0)) return false

  const phase = Math.atan2(cosCoeff, sinCoeff)
  const phaseIndex = Math.floor((phase * 1024) / Math.PI + 0.5)
  destination.magnitude = magnitude
  destination.step = step
  destination.phase = (phaseIndex + step * 128) & 0x7ff
  return true
}

/**
 * Subtract one quantized sinusoid from the candidate residual and check pre-echo safety.
 *
 * @param {Float32Array} residual Mutable 256-sample residual buffer.
 * @param {i32} scaleFactorIndex Quantized scale-factor index.
 * @param {i32} phaseBase Quantized 5-bit phase base.
 * @param {i32} step Quantized 10-bit frequency step.
 * @param {i32} start Window start.
 * @param {i32} end Window end.
 * @param {Float32Array} sourceGroupPeaks Per-32-sample source peak amplitudes.
 * @param {i32} protectedGroups Number of 32-sample groups to protect against pre-echo.
 * @returns {number} Residual energy after subtraction, or `-1` if pre-echo guard failed.
 */
function subtractToneCandidate(
  residual,
  scaleFactorIndex,
  phaseBase,
  step,
  start,
  end,
  sourceGroupPeaks,
  protectedGroups
) {
  const amplitude = TONE_SCALE_FACTOR_VALUES[scaleFactorIndex]
  let phase = (Math.imul(start - 128, step) + (phaseBase << 6)) & 0x7ff
  let energyAfter = 0
  for (let index = start; index < end; index++) {
    const value = Math.fround(
      residual[index] - Math.fround(amplitude * TONE_SYNTHESIS_SINE[phase])
    )
    residual[index] = value
    energyAfter += value * value
    phase = (phase + step) & 0x7ff
  }
  for (let group = 0; group < protectedGroups; group++) {
    const base = group * 32
    const peak = absoluteMaximum(residual, base, base + 32)
    if (peak > TONE_PRE_GATE_PEAK_RATIO * sourceGroupPeaks[group]) return -1
  }
  return energyAfter
}

/**
 * Return the attenuation scale applied to short gated analysis windows.
 *
 * @param {i32} span Window length in samples.
 * @returns {number} Window scale factor in `0.5..1`.
 */
function toneWindowScale(span) {
  if (span === TONE_ANALYSIS_FRAME_SAMPLES) return 1
  if (span > 223) return Math.fround(0.9)
  if (span > 191) return Math.fround(0.8)
  if (span > 159) return Math.fround(0.7)
  if (span > 127) return Math.fround(0.6)
  return Math.fround(0.5)
}

/**
 * Greedily extract dominant, well-conditioned sinusoids from one tone window.
 *
 * @param {Float32Array} source 256+ subband source samples.
 * @param {ToneWindow} window Active synthesis window.
 * @param {Float32Array} frequencyMask Per-bin extraction mask.
 * @param {number} maxEntries Maximum entries permitted for this band.
 * @param {boolean} highRate Whether the coding unit has a roomy bit budget.
 * @param {ToneAnalysisScratch} scratch Reusable analysis work.
 * @param {ToneEntryPlan} destination Output entry plan.
 * @returns {ToneEntryPlan} Sorted entry plan.
 */
export function extractToneCandidates(
  source,
  window,
  frequencyMask,
  maxEntries,
  highRate,
  scratch,
  destination
) {
  destination.clear()
  const start = window.leftIndex
  const end = window.rightIndex
  const span = end - start
  const rateCap = highRate
    ? TONE_MAX_EXTRACTED_ENTRIES
    : TONE_MAX_EXTRACTED_ENTRIES_LOW
  const limit = Math.min(
    Math.max(maxEntries | 0, 0),
    rateCap,
    TONE_MAX_ENTRIES - 1
  )
  if (limit <= 0 || span < TONE_MIN_WINDOW_SAMPLES) return destination

  const peakFirst = highRate
    ? TONE_MIN_PEAK_TO_MEAN_FIRST
    : TONE_MIN_PEAK_TO_MEAN_FIRST_LOW
  const peakNext = highRate
    ? TONE_MIN_PEAK_TO_MEAN_NEXT
    : TONE_MIN_PEAK_TO_MEAN_NEXT_LOW
  const retentionFirst = highRate
    ? TONE_RETENTION_FIRST
    : TONE_RETENTION_FIRST_LOW
  const retentionNext = highRate ? TONE_RETENTION_NEXT : TONE_RETENTION_NEXT_LOW
  const commitRetention = highRate
    ? TONE_BAND_COMMIT_RETENTION
    : TONE_BAND_COMMIT_RETENTION_LOW

  const residual = scratch.candidateSamples
  residual.fill(0)
  const scale = toneWindowScale(span)
  let dominantPeak = 0
  let dominantGroup = 0
  for (let group = 0; group < 8; group++) {
    const base = group * 32
    let groupPeak = 0
    for (let index = base; index < base + 32; index++) {
      const sample = source[index]
      if (index >= start && index < end) {
        residual[index] = Math.fround(sample * scale)
      }
      const abs = Math.abs(sample)
      if (abs > groupPeak) groupPeak = abs
    }
    scratch.sourceGroupPeaks[group] = groupPeak
    if (groupPeak > dominantPeak) {
      dominantPeak = groupPeak
      dominantGroup = group
    }
  }

  const initialPower = windowEnergy(residual, start, end)
  let power = initialPower
  if (!(power > TONE_MIN_BAND_POWER)) return destination

  for (let count = 0; count < limit; count++) {
    writeToneWindowedSpectrum(
      residual,
      start,
      end,
      scratch.candidateSpectrum,
      scratch
    )
    const peakBin = selectTonalPeakBin(
      scratch.candidateSpectrum,
      frequencyMask,
      span,
      count === 0 ? peakFirst : peakNext
    )
    if (peakBin < 1) break

    if (
      !estimateToneSinusoid(residual, peakBin, start, end, scratch.estimate)
    ) {
      break
    }
    const scaleFactorIndex = toneScaleFactorIndexFromMagnitude(
      scratch.estimate.magnitude
    )
    if (scaleFactorIndex <= 0) break

    const step = scratch.estimate.step
    let duplicate = false
    for (let existing = 0; existing < destination.entryCount; existing++) {
      if (destination.steps[existing] === step) {
        duplicate = true
        break
      }
    }
    if (duplicate) break

    const phaseBase = tonePhaseBucket(scratch.estimate.phase)
    const powerAfter = subtractToneCandidate(
      residual,
      scaleFactorIndex,
      phaseBase,
      step,
      start,
      end,
      scratch.sourceGroupPeaks,
      dominantGroup
    )
    const retention = count === 0 ? retentionFirst : retentionNext
    if (powerAfter < 0 || powerAfter >= power * retention) break

    destination.append(scaleFactorIndex, phaseBase, step)
    power = powerAfter
  }

  if (destination.entryCount === 0 || power > initialPower * commitRetention) {
    return destination.clear()
  }

  return destination.sortByStep()
}
