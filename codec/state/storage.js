/** Typed-array ownership for one reusable ATRAC3plus codec instance. */

import { IntensityScratch } from './analysis.js'
import { GainAnalysisScratch } from './gain/analysis.js'
import { ToneAnalysisScratch, ToneSwapGate } from './tone.js'
import { SpectrumSyntaxScratch } from './spectrum/syntax.js'
import { EncoderFrameState, EncoderState } from './encoder.js'
import { DecoderFrameState, DecoderState } from './decoder/image.js'
import { FrameDecodeStorage } from './decoder/syntax.js'
import {
  MdctScratch,
  QmfScratch,
  SpectralReconstructionScratch,
  ToneSynthesisScratch,
} from './transform.js'
import {
  FRAME_PACK_SCRATCH_SLACK_BYTES,
  MAX_CODING_UNITS,
  MAX_FRAME_BYTES,
} from '../core/constants.js'

/**
 * Own reusable codec storage according to the lifetime of its contents.
 *
 * - `state` is committed stream history, topology, and control state;
 * - `frame` is the detached transaction and named data passed between stages;
 * - `scratch` is private to one algorithm call and has no stage meaning.
 *
 * Complex state and topology owners live in `codec/state`. Raw buffers that
 * need no invariants or behavior are allocated here at their ownership site.
 */
/**
 * Allocate profile-neutral encoder state, transaction, and scratch storage.
 *
 * @returns {object}
 */
function createEncoderPool() {
  return {
    state: new EncoderState(),
    frame: new EncoderFrameState(),
    scratch: {
      qmf: new QmfScratch(),
      intensity: new IntensityScratch(),
      tone: new ToneAnalysisScratch(),
      toneSwapGates: Array.from(
        { length: MAX_CODING_UNITS },
        () => new ToneSwapGate()
      ),
      mdct: new MdctScratch(),
      gain: new GainAnalysisScratch(),
      spectrumSyntax: new SpectrumSyntaxScratch(),
      packedFrame: new Uint8Array(
        MAX_FRAME_BYTES + FRAME_PACK_SCRATCH_SLACK_BYTES
      ),
    },
  }
}

/**
 * Allocate profile-neutral decoder state, transaction, and scratch storage.
 *
 * @returns {object}
 */
function createDecoderPool() {
  return {
    state: new DecoderState(),
    frame: new DecoderFrameState(),
    scratch: {
      syntax: new FrameDecodeStorage(),
      spectralReconstruction: new SpectralReconstructionScratch(),
      inverseMdct: new MdctScratch(),
      qmf: new QmfScratch(),
      toneSynthesis: new ToneSynthesisScratch(),
    },
  }
}

export class BufferPool {
  /**
   * Prepare lazy profile-neutral encoder and decoder storage owners.
   */
  constructor() {
    this._encoder = null
    this._decoder = null
  }

  /**
   * Lazily allocate and return reusable encoder storage.
   *
   * @returns {object}
   */
  get encoder() {
    if (this._encoder === null) this._encoder = createEncoderPool()
    return this._encoder
  }

  /**
   * Lazily allocate and return reusable decoder storage.
   *
   * @returns {object}
   */
  get decoder() {
    if (this._decoder === null) this._decoder = createDecoderPool()
    return this._decoder
  }
}
