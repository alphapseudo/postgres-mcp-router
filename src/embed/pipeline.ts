type EmbeddingFn = (
  text: string,
  options?: { pooling?: "mean" | "cls"; normalize?: boolean },
) => Promise<{ data: Float32Array | number[] }>;

let pipelinePromise: Promise<EmbeddingFn> | null = null;

export class EmbeddingPipeline {
  private dim = 0;
  private modelId: string;

  constructor(modelId: string) {
    this.modelId = modelId;
  }

  get model(): string {
    return this.modelId;
  }

  get dimension(): number {
    return this.dim;
  }

  async load(): Promise<void> {
    await this.embedderFn();
  }

  async embed(text: string): Promise<Float32Array> {
    const fn = await this.embedderFn();
    const out = await fn(text, { pooling: "mean", normalize: true });
    const data =
      out.data instanceof Float32Array ? out.data : new Float32Array(out.data);
    if (this.dim === 0) this.dim = data.length;
    return data;
  }

  async embedMany(texts: string[]): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (const t of texts) {
      out.push(await this.embed(t));
    }
    return out;
  }

  private async embedderFn(): Promise<EmbeddingFn> {
    if (!pipelinePromise) {
      pipelinePromise = (async () => {
        const transformers = await import("@xenova/transformers");
        // Allow remote download on first run; subsequent runs are cached.
        const pipeline = (transformers as { pipeline: (task: string, model: string) => Promise<EmbeddingFn> })
          .pipeline;
        return pipeline("feature-extraction", this.modelId);
      })();
    }
    return pipelinePromise;
  }
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) {
    throw new Error(
      `Embedding dimension mismatch: ${a.length} vs ${b.length}`,
    );
  }
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    magA += av * av;
    magB += bv * bv;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  if (denom === 0) return 0;
  return dot / denom;
}
