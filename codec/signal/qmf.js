/** Sixteen-band polyphase quadrature-mirror analysis and synthesis. */

import {
  QMF_ANALYSIS_START_SAMPLE,
  QMF_ANALYSIS_STEP_SAMPLES,
  QMF_ANALYSIS_TERMS,
  QMF_ANALYSIS_WINDOW_SAMPLES,
  QMF_BANDS,
  QMF_SYNTHESIS_DELAY_ROWS,
  QMF_SYNTHESIS_TERMS,
} from '../core/constants.js'
import {
  QMF_ANALYSIS_HALF_BUTTERFLY_SCALES,
  QMF_ANALYSIS_ODD_PI_OVER_16_COSINES,
  QMF_ANALYSIS_ODD_PI_OVER_32_COSINES,
  QMF_ANALYSIS_ODD_PI_OVER_64_COSINES,
  QMF_ANALYSIS_PI_OVER_8_BUTTERFLY_SCALES,
  QMF_ANALYSIS_FILTER_COEFFICIENTS,
  QMF_SYNTHESIS_FILTER_COEFFICIENTS,
  QMF_SYNTHESIS_MODULATION_COEFFICIENTS,
} from '../core/tables.js'

/**
 * Evaluate the sixteen polyphase FIR components for one analysis step.
 *
 * @param {Float32Array} input Chronological time-domain window.
 * @param {i32} inputOffset Starting offset in `input`.
 * @param {Float64Array} polyphase Sixteen-component output vector.
 * @nativeUnchecked The analysis entry point validates the complete input window.
 */
function filter16Band(input, inputOffset, polyphase) {
  const c = QMF_ANALYSIS_FILTER_COEFFICIENTS
  for (let component = 0; component < QMF_BANDS; component++) {
    const coefficientOffset = component * QMF_ANALYSIS_TERMS
    const firstSample = component < 8 ? component : component + 8
    const secondSample = component < 8 ? 15 - component : 39 - component
    let sum = 0
    for (let segment = 0; segment < 12; segment++) {
      const base = inputOffset + segment * 32
      const term = coefficientOffset + segment * 2
      sum +=
        input[base + firstSample] * c[term] +
        input[base + secondSample] * c[term + 1]
    }
    polyphase[component] = sum
  }
}

/**
 * Apply the sixteen-band cosine modulation butterfly.
 *
 * @param {Float64Array} polyphase Sixteen polyphase components.
 * @param {Float32Array} output Sixteen subband output samples.
 * @nativeUnchecked The analysis entry point validates all sixteen component rows.
 */
function modulate16Band(polyphase, output) {
  const half = QMF_ANALYSIS_HALF_BUTTERFLY_SCALES
  const cos32 = QMF_ANALYSIS_ODD_PI_OVER_32_COSINES
  const cos16 = QMF_ANALYSIS_ODD_PI_OVER_16_COSINES
  const cos64 = QMF_ANALYSIS_ODD_PI_OVER_64_COSINES
  const pi8 = QMF_ANALYSIS_PI_OVER_8_BUTTERFLY_SCALES

  const cosPi4 = half[0]
  const r0 = polyphase[0] * cos64[7]
  const r1 = polyphase[1] * cos64[6]
  const r2 = polyphase[2] * cos64[5]
  const r3 = polyphase[3] * cos64[4]
  const r4 = polyphase[4] * cos64[3]
  const r5 = polyphase[5] * cos64[2]
  const r6 = polyphase[6] * cos64[1]
  const r7 = polyphase[7] * cos64[0]
  const r8 = polyphase[8] * cos64[8]
  const r9 = polyphase[9] * cos64[9]
  const r10 = polyphase[10] * cos64[10]
  const r11 = polyphase[11] * cos64[11]
  const r12 = polyphase[12] * cos64[12]
  const r13 = polyphase[13] * cos64[13]
  const r14 = polyphase[14] * cos64[14]
  const r15 = polyphase[15] * cos64[15]

  const sum0 = r0 + r8 + r7 + r15
  const mix0Term0 = (r7 - r15) * cos32[0]
  const mix0Term1 = (r0 - r8) * cos32[7]
  const mix0 = mix0Term0 + mix0Term1
  const mixA = cos16[0] * (r7 + r15 - r0 - r8)
  const mix1 = cos16[0] * (mix0Term0 - mix0Term1)

  const sum1 = r14 + r1 + r6 + r9
  const mix2Term0 = (r1 - r9) * cos32[6]
  const mix2Term1 = (r6 - r14) * cos32[1]
  const mixB = cos16[1] * (r6 + r14 - r1 - r9)
  const mix2 = mix2Term1 + mix2Term0
  const mix3 = cos16[1] * (mix2Term1 - mix2Term0)

  const sum2 = r5 + r13 + r2 + r10
  const mixC = cos16[2] * (r5 + r13 - r2 - r10)
  const mix4Term0 = (r5 - r13) * cos32[2]
  const mix4Term1 = (r2 - r10) * cos32[5]
  const mix4 = mix4Term0 + mix4Term1
  const mix5 = cos16[2] * (mix4Term0 - mix4Term1)

  const sum3 = r3 + r4 + r11 + r12
  const mix6Term0 = (r4 - r12) * cos32[3]
  const mix6Term1 = (r3 - r11) * cos32[4]
  const mixD = cos16[3] * (r4 + r12 - r3 - r11)
  const mix6 = mix6Term0 + mix6Term1
  const mix7 = cos16[3] * (mix6Term0 - mix6Term1)

  const out0 = (sum0 + sum1 + sum2 + sum3) * 0.5
  const mid0 = cosPi4 * (sum0 - sum1 - sum2 + sum3)
  const diff03 = (sum0 - sum3) * pi8[0]
  const diff12 = (sum1 - sum2) * pi8[1]
  const mid1 = half[1] * diff03 - half[2] * diff12
  const mid2 = (mixA - mixD) * pi8[2]
  const mid3 = (mixB - mixC) * pi8[3]
  const avg2 = (mixA + mixB + mixC + mixD) * 0.5
  const mid4 = (mid2 + mid3) * 0.5 - avg2
  const mid5 = cosPi4 * (mixA - mixB - mixC + mixD) - mid4
  const mid6 = half[1] * mid2 - half[2] * mid3 - mid5

  const avg1 = (mix0 + mix2 + mix4 + mix6) * 0.5
  const out1 = avg1 - out0
  const out2 = avg2 - out1
  const mid7 = cosPi4 * (mix0 - mix2 - mix4 + mix6)
  const mid8 = pi8[0] * (mix0 - mix6)
  const mid9 = pi8[1] * (mix2 - mix4)
  const mid10 = half[1] * mid8 - half[2] * mid9
  const avg3 = (mix1 + mix3 + mix5 + mix7) * 0.5 - avg1
  const out3 = avg3 - out2
  const mid11 = (mid8 + mid9) * 0.5 - avg3
  const out4 = (diff03 + diff12) * 0.5 - out3
  const mid12 = (mix1 - mix7) * pi8[2]
  const mid13 = (mix3 - mix5) * pi8[3]
  const out5 = mid11 - out4
  const out6 = mid4 - out5
  const mid14Half = (mid12 + mid13 - mix1 - mix3 - mix5 - mix7) * 0.5
  const mid15 = cosPi4 * (mix1 - mix3 - mix5 + mix7) - mid14Half
  const mid16 = half[1] * mid12 - half[2] * mid13 - mid15
  const mid17 = mid14Half - mid11
  const out7 = mid17 - out6
  const mid18 = mid7 - mid17
  const out8 = mid0 - out7
  const out9 = mid18 - out8
  const mid19 = mid15 - mid18
  const out10 = mid5 - out9
  const out11 = mid19 - out10
  const mid20 = mid10 - mid19
  const out12 = mid1 - out11
  const out13 = mid20 - out12
  const mid21 = mid16 - mid20
  const out14 = mid6 - out13
  const out15 = mid21 - out14

  output[0] = out0
  output[1] = out1
  output[2] = out2
  output[3] = out3
  output[4] = out4
  output[5] = out5
  output[6] = out6
  output[7] = out7
  output[8] = out8
  output[9] = out9
  output[10] = out10
  output[11] = out11
  output[12] = out12
  output[13] = out13
  output[14] = out14
  output[15] = out15
}

/**
 * Transform one complete time window into caller-owned QMF subband rows.
 *
 * @param {Float32Array} input Current samples preceded by the required history.
 * @param {Float32Array[]} outputBands Caller-owned chronological subband rows.
 * @param {QmfScratch} scratch Reusable component and modulation storage.
 * @returns {Float32Array[]} The completed subband rows.
 * @nativeUnchecked Input windows and every output row are validated below.
 */
export function analyzeQmf(input, outputBands, scratch) {
  if (
    !(input instanceof Float32Array) ||
    outputBands?.length !== QMF_BANDS ||
    outputBands.some(
      (band) =>
        !(band instanceof Float32Array) || band.length !== outputBands[0].length
    ) ||
    !scratch ||
    scratch.polyphase?.length !== QMF_BANDS ||
    scratch.bands?.length !== QMF_BANDS
  ) {
    throw new RangeError('QMF analysis geometry is invalid')
  }

  const sampleCount = outputBands[0].length
  const requiredSamples =
    QMF_ANALYSIS_START_SAMPLE +
    Math.max(0, sampleCount - 1) * QMF_ANALYSIS_STEP_SAMPLES +
    QMF_ANALYSIS_WINDOW_SAMPLES
  if (input.length < requiredSamples) {
    throw new RangeError('QMF analysis window is incomplete')
  }

  const { polyphase, bands } = scratch

  for (let sample = 0; sample < sampleCount; sample++) {
    const inputOffset =
      QMF_ANALYSIS_START_SAMPLE + sample * QMF_ANALYSIS_STEP_SAMPLES
    filter16Band(input, inputOffset, polyphase)
    modulate16Band(polyphase, bands)
    for (let band = 0; band < QMF_BANDS; band++) {
      outputBands[band][sample] = bands[band]
    }
  }
  return outputBands
}

/**
 * Filter mirrored output phases together across the circular synthesis delay ring.
 *
 * @param {Float32Array} delay Validated synthesis delay ring.
 * @param {i32} delayRow Current delay-ring row.
 * @param {Float32Array} output PCM storage independent of the delay ring.
 * @param {i32} outputOffset First output sample in this block.
 * @nativeUnchecked The synthesis entry point validates both buffer capacities.
 */
function filterSynthesis16(delay, delayRow, output, outputOffset) {
  const c = QMF_SYNTHESIS_FILTER_COEFFICIENTS
  for (let sample = 0; sample < 8; sample++) {
    const firstOffset = sample * QMF_SYNTHESIS_TERMS
    const mirroredOffset = (15 - sample) * QMF_SYNTHESIS_TERMS
    let firstSum = 0
    let mirroredSum = 0
    for (let term = 0; term < QMF_SYNTHESIS_TERMS; term += 2) {
      const firstOffsetRow = delayRow + term
      const secondOffsetRow = firstOffsetRow + 1
      const firstRow =
        firstOffsetRow < QMF_SYNTHESIS_DELAY_ROWS
          ? firstOffsetRow
          : firstOffsetRow - QMF_SYNTHESIS_DELAY_ROWS
      const secondRow =
        secondOffsetRow < QMF_SYNTHESIS_DELAY_ROWS
          ? secondOffsetRow
          : secondOffsetRow - QMF_SYNTHESIS_DELAY_ROWS
      const firstValue = delay[firstRow * 16 + sample]
      const secondValue = delay[secondRow * 16 + 8 + sample]
      firstSum +=
        firstValue * c[firstOffset + term] +
        secondValue * c[firstOffset + term + 1]
      mirroredSum +=
        firstValue * c[mirroredOffset + term] +
        secondValue * c[mirroredOffset + term + 1]
    }
    output[outputOffset + sample] = firstSum
    output[outputOffset + 15 - sample] = mirroredSum
  }
}

/**
 * Fold caller-owned QMF subband rows through one circular synthesis delay.
 *
 * @param {Float32Array[]} inputBands Chronological subband rows.
 * @param {Float32Array} delay Caller-owned component delay ring.
 * @param {i32} delayRow Current delay-ring row.
 * @param {Float32Array} output Caller-owned interleaved PCM output.
 * @param {QmfScratch} scratch Reusable component and modulation storage.
 * @returns {i32} Next delay-ring row.
 * @nativeUnchecked Validated geometry bounds the delay ring and component rows.
 */
export function synthesizeQmf(inputBands, delay, delayRow, output, scratch) {
  if (
    inputBands?.length !== QMF_BANDS ||
    inputBands.some(
      (band) =>
        !(band instanceof Float32Array) || band.length !== inputBands[0].length
    ) ||
    !(delay instanceof Float32Array) ||
    delay.length !== QMF_SYNTHESIS_DELAY_ROWS * QMF_BANDS ||
    !Number.isInteger(delayRow) ||
    delayRow < 0 ||
    delayRow >= QMF_SYNTHESIS_DELAY_ROWS ||
    !(output instanceof Float32Array) ||
    output.length < inputBands[0].length * QMF_BANDS ||
    output.buffer === delay.buffer ||
    !scratch ||
    scratch.polyphase?.length !== QMF_BANDS ||
    scratch.bands?.length !== QMF_BANDS
  ) {
    throw new RangeError('QMF synthesis geometry is invalid')
  }

  const { bands } = scratch
  const sampleCount = inputBands[0].length

  for (let sample = 0; sample < sampleCount; sample++) {
    for (let band = 0; band < QMF_BANDS; band++) {
      bands[band] = inputBands[band][sample]
    }

    const delayOffset = delayRow * QMF_BANDS
    for (let component = 0; component < QMF_BANDS; component++) {
      const coefficientOffset = component * QMF_BANDS
      let sum = 0
      for (let band = 0; band < QMF_BANDS; band++) {
        sum +=
          QMF_SYNTHESIS_MODULATION_COEFFICIENTS[coefficientOffset + band] *
          bands[band]
      }
      delay[delayOffset + component] = sum
    }

    filterSynthesis16(delay, delayRow, output, sample * QMF_BANDS)
    delayRow = delayRow === 0 ? QMF_SYNTHESIS_DELAY_ROWS - 1 : delayRow - 1
  }
  return delayRow
}
