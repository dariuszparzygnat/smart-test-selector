export type ChangeContext =
  | { paths: string[]; code: "paths-only"; patch?: never }
  | { paths: string[]; code: "production-diff"; patch: string };
export type Metrics = {
  requests: number;
  elapsedMs: number;
  inputTokens?: number;
  outputTokens?: number;
};
export type ScoreInput = {
  key: string;
  model: string;
  change: ChangeContext;
  tests: ReadonlyArray<{ id: string; name: string }>;
  metrics: Metrics;
  signal?: AbortSignal;
};
export type Scorer = (input: ScoreInput) => Promise<Map<string, number>>;
export interface ScoringProvider {
  id: string;
  defaultModel: string;
  limits: Readonly<{
    requests: number;
    concurrency: number;
    timeoutMs: number;
    batchBytes: number;
    candidateBytes: number;
  }>;
  validateModel(model: string): boolean;
  score: Scorer;
}
export class ScoringError extends Error {
  readonly kind: "context" | "authentication" | "invalid-response" | "transient" | "rejected";
  constructor(kind: ScoringError["kind"]) {
    super(kind);
    this.kind = kind;
  }
}
