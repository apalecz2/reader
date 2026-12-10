/* The Kokoro timed model on native ONNX Runtime (onnxruntime-node): DirectML on Windows,
 * CUDA where the package has it, or the CPU. Same feeds and outputs as the browser worker
 * (packages/voice/src/kokoro/worker.ts, OrtRunner). */
import * as ort from 'onnxruntime-node';
import type { ModelOutput, ModelRunner } from '@reader/voice/src/kokoro/core';

/** The duration tensor timed_model.py exposes: frames per token. */
const DURATION_OUTPUT = '/encoder/Clip_output_0';

export type OrtBackend = 'dml' | 'cuda' | 'cpu';

export class OrtNodeRunner implements ModelRunner {
  private tokName: string;
  private constructor(private session: ort.InferenceSession, readonly backend: OrtBackend) {
    this.tokName = session.inputNames.includes('input_ids') ? 'input_ids' : 'tokens';
  }

  static async create(modelPath: string, backend: OrtBackend, threads = 4): Promise<OrtNodeRunner> {
    const ep: ort.InferenceSession.ExecutionProviderConfig[] =
      backend === 'dml' ? [{ name: 'dml' }] : backend === 'cuda' ? [{ name: 'cuda' }] : ['cpu'];
    const session = await ort.InferenceSession.create(modelPath, {
      executionProviders: ep,
      graphOptimizationLevel: 'all',
      intraOpNumThreads: threads,
      interOpNumThreads: 1,
      logSeverityLevel: 3,
      // DirectML can't run with memory patterns or parallel execution
      ...(backend === 'dml' ? { enableMemPattern: false, executionMode: 'sequential' as const } : {}),
    });
    return new OrtNodeRunner(session, backend);
  }

  async run(tokens: number[], style: Float32Array, speed: number): Promise<ModelOutput> {
    const ids = BigInt64Array.from([0, ...tokens, 0].map(BigInt));
    const feeds: Record<string, ort.Tensor> = {
      [this.tokName]: new ort.Tensor('int64', ids, [1, ids.length]),
      style: new ort.Tensor('float32', style.slice(), [1, 256]),
      speed: new ort.Tensor('float32', Float32Array.from([speed]), [1]),
    };
    const o = await this.session.run(feeds);
    const audio = o[this.session.outputNames[0]].data as Float32Array;
    const raw = o[DURATION_OUTPUT].data as ArrayLike<number | bigint>;
    return { audio: Float32Array.from(audio), dur: Array.from(raw, Number) };
  }

  async dispose(): Promise<void> { await this.session.release(); }
}
