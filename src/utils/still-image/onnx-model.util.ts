import { Logger } from 'winston';
import fs from 'fs';

export type OrtModule = typeof import('onnxruntime-web');
export type OrtSession = Awaited<ReturnType<OrtModule['InferenceSession']['create']>>;

export interface OnnxModel {
  ort: OrtModule;
  session: OrtSession;
}

export async function loadOnnxModel(modelFile: string, threads: number, logger?: Logger): Promise<OnnxModel | null> {
  try {
    const ort = await import('onnxruntime-web');
    ort.env.wasm.numThreads = threads;
    const session = await ort.InferenceSession.create(fs.readFileSync(modelFile), { executionProviders: ['wasm'] });
    return { ort, session };
  } catch (e) {
    // Returns null when the runtime or the model is missing, the pick then skips that check
    logger?.warning(`Model ${modelFile} is not available: ${e.message}`);
    return null;
  }
}
