export const SAMPLE_RATE = 16000;
export const CHUNK_SAMPLES = 512;
export const MAX_IN_FLIGHT = 32;

export interface SampleRange { startSample: number; sampleCount: number }
export interface PCMChunk extends SampleRange {
  sessionId: string;
  seq: number;
  pcm: Float32Array;
}
export interface FlushResult {
  lastSeq: number;
  totalSamples: number;
}

export enum StopState {
  Recording = 'RECORDING',
  FlushingWorklet = 'FLUSHING_WORKLET',
  DrainingWav = 'DRAINING_WAV',
  FinalizingPass1 = 'FINALIZING_PASS1',
  RefiningPass2 = 'REFINING_PASS2',
  Ready = 'READY',
  Interrupted = 'INTERRUPTED',
}

export type TimeSource = 'ctc_point' | 'estimated_bound' | 'interpolated_visual_only';
export interface TokenSpanTime {
  startSec: number;
  endSec: number;
  startSource: TimeSource;
  endSource: TimeSource;
  confidence: 'high' | 'ambiguous' | 'skipped';
}
export interface ProbeFields {
  text: string | null;
  tokens: string[] | null;
  timestamps: number[] | null;
  durations: number[] | null;
}
export interface ProbeMeasurement {
  pass: 'zipformer' | 'sensevoice';
  numThreads: number;
  coldStartMs: number;
  elapsedMs: number;
  audioSeconds: number;
  rtf: number;
  peakRssKiB: number;
  results: { startSample: number; sampleCount: number; fields: ProbeFields }[];
}
export type ProbeStatus =
  | { ok: true; models: boolean; measurements: ProbeMeasurement[] }
  | { ok: false; error: string };

export interface CaptureSettings {
  sampleRate: number;
  autoGainControl?: boolean;
  noiseSuppression?: boolean;
  echoCancellation?: boolean;
}
export interface FollowState {
  cursor: number;
  maxReachedCursor: number;
  ambiguous: boolean;
}
export interface TimelineAnchor { tokenIndex: number; time: TokenSpanTime }
export interface Timeline { version: 1; anchors: TimelineAnchor[] }
export interface LiveUpdate {
  sessionId: string;
  follow: FollowState;
  degraded: boolean;
  state: StopState;
}

export interface SessionInfo {
  sessionId: string;
  state: StopState;
  sampleCount: number;
  gaps: SampleRange[];
  capture: CaptureSettings;
  error?: string;
  degraded?: boolean;
}
export interface SpeechSyncApi {
  start(capture: CaptureSettings, script?: string): Promise<SessionInfo>;
  append(chunk: PCMChunk): Promise<SessionInfo>;
  flushing(sessionId: string): Promise<SessionInfo>;
  stop(sessionId: string, flush: FlushResult): Promise<SessionInfo>;
  interrupt(sessionId: string, reason: string): Promise<SessionInfo>;
  list(): Promise<SessionInfo[]>;
  reopen(sessionId: string): Promise<{ info: SessionInfo; url: string; script: string; timeline: Timeline }>;
  calibrate(sessionId: string, tokenIndex: number): Promise<void>;
  onFollow(listener: (update: LiveUpdate) => void): () => void;
  probe(models: boolean): Promise<ProbeStatus>;
}
