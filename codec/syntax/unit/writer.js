/** Exact ATRAC3plus coding-unit sidechain finalization and immutable emission. */

import { packGainSection } from '../gain/writer.js'
import { GainCodingPlan } from '../../state/gain/coding.js'
import { packToneSection } from '../tone/writer.js'
import { ToneCodingPlan } from '../../state/tone.js'
import { packWordLengthSection } from '../word-length/writer.js'
import { WordLengthAccountingTransaction } from '../../state/word-length.js'
import { packScaleFactorSection } from '../scale-factor/writer.js'
import { ScaleFactorCodingPlan } from '../../state/scale-factor.js'
import { packCodeTableSection } from '../code-table/writer.js'
import { CodeTableAccountingTransaction } from '../../state/code-table.js'
import { packChannelSpectrum } from '../spectrum/coding.js'
import { SpectrumSyntaxScratch } from '../../state/spectrum/syntax.js'

/**
 * Verify that every planned sidechain and accounting owner is bound to a valid mono or stereo transaction.
 *
 * @param {CodingUnitAllocationTransaction} transaction
 * @param {SharedState} shared
 */
function validateTransaction(transaction, shared) {
  if (
    !shared ||
    !Number.isInteger(transaction?.channelCount) ||
    transaction.channelCount < 1 ||
    transaction.channelCount > 2 ||
    !(
      transaction.wordLengthTransaction instanceof
      WordLengthAccountingTransaction
    ) ||
    !(transaction.scaleFactorPlan instanceof ScaleFactorCodingPlan) ||
    !(
      transaction.codeTableTransaction instanceof CodeTableAccountingTransaction
    ) ||
    !(transaction.gainPlan instanceof GainCodingPlan) ||
    !(transaction.tonePlan instanceof ToneCodingPlan)
  ) {
    throw new RangeError('ATRAC3plus coding-unit transaction is not packable')
  }
  for (let channel = 0; channel < transaction.channelCount; channel++) {
    if (!transaction.channelBlocks[channel]?.syntax) {
      throw new RangeError('ATRAC3plus coding-unit channel is missing')
    }
  }
}

/**
 * Emit both shared stereo presence planes in their required reverse header order.
 *
 * @param {SharedState} shared
 * @param {BitWriter|BitCounter} sink
 */
function packStereoPresence(shared, sink) {
  const count = shared.mapCount
  for (let index = 1; index >= 0; index--) {
    const enabled = shared.presenceEnabled[index] ? 1 : 0
    sink.write(enabled, 1)
    if (enabled === 0) continue
    const mixed = shared.presenceMixed[index] ? 1 : 0
    sink.write(mixed, 1)
    if (mixed === 0) continue
    const flags = shared.presenceFlags[index]
    for (let item = 0; item < count; item++) {
      sink.write(flags[item] ? 1 : 0, 1)
    }
  }
}

/**
 * Pack one coding unit with retained coefficient symbols.
 *
 * @param {CodingUnitAllocationTransaction} transaction Selected transaction.
 * @param {SharedState} shared Detached shared coding-unit state.
 * @param {SpectrumSyntaxScratch} scratch Reusable spectrum syntax work.
 * @param {BitWriter|BitCounter} sink Bit sink exposing `write(value, bits)`.
 * @returns {number} Exact written bit length.
 */
export function packCodingUnit(transaction, shared, scratch, sink) {
  validateTransaction(transaction, shared)
  if (
    !Array.isArray(transaction.symbols) ||
    transaction.symbols.length < transaction.channelCount ||
    !(scratch instanceof SpectrumSyntaxScratch) ||
    typeof sink?.write !== 'function' ||
    !Number.isInteger(sink.bitPosition)
  ) {
    throw new TypeError('ATRAC3plus coding-unit pack sink is invalid')
  }
  const start = sink.bitPosition
  sink.write(shared.bandLimit - 1, 5)
  sink.write(shared.muteFlag ? 1 : 0, 1)
  packWordLengthSection(
    transaction.channelBlocks,
    transaction.wordLengthTransaction,
    sink
  )
  if (shared.scaleFactorCount > 0) {
    packScaleFactorSection(
      transaction.channelBlocks,
      shared.scaleFactorCount,
      sink
    )
    packCodeTableSection(
      transaction.channelBlocks,
      transaction.codeTableTransaction,
      sink
    )
  }
  for (let channel = 0; channel < transaction.channelCount; channel++) {
    packChannelSpectrum(
      transaction.channelBlocks[channel],
      transaction.symbols[channel],
      shared,
      scratch,
      sink
    )
  }
  if (transaction.channelCount === 2) packStereoPresence(shared, sink)
  for (let channel = 0; channel < transaction.channelCount; channel++) {
    sink.write(0, 1)
  }
  packGainSection(transaction.gainPlan, sink)
  packToneSection(transaction.channelBlocks, transaction.tonePlan, sink)
  const noisePresent = shared.noisePresent ? 1 : 0
  sink.write(noisePresent, 1)
  if (noisePresent !== 0) {
    sink.write(shared.noiseLevelIndex, 4)
    sink.write(shared.noiseTableIndex, 4)
  }
  return sink.bitPosition - start
}
