import { renameSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { utilityProcess } from 'electron';
import type { OfflineRequest, OfflineResponse } from '../worker/offlineProcess';
import type { RefineUpdate, SampleRange, Timeline } from '../shared/types';

interface Job {
  sessionId: string;
  timelineVersion: number;
  directory: string;
  child: Electron.UtilityProcess;
  settled: Promise<void>;
  cancelled: boolean;
  result?: Timeline;
  error?: string;
  killTimer?: ReturnType<typeof setTimeout>;
}

export class RefineManager {
  private job?: Job;
  private latest?: RefineUpdate;

  constructor(private readonly entry: string, private readonly models: string,
    private readonly notify: (update: RefineUpdate) => void) {}

  get state(): RefineUpdate | undefined { return this.latest; }

  private publish(job: Pick<Job, 'sessionId' | 'timelineVersion'>, status: RefineUpdate['status'],
    progress: number, details?: { timeline?: Timeline; error?: string }): void {
    const { sessionId, timelineVersion } = job;
    this.latest = { sessionId, timelineVersion, status, progress, ...details };
    this.notify(this.latest);
  }

  start(sessionId: string, directory: string, timelineVersion: number, gaps: SampleRange[]): void {
    if (this.job) throw new Error('离线推理进程仍在运行');
    const identity = { sessionId, timelineVersion };
    try {
      const child = utilityProcess.fork(this.entry, [directory, this.models, String(timelineVersion), JSON.stringify(gaps)],
        { stdio: 'ignore' });
      let settle!: () => void;
      const settled = new Promise<void>((resolve) => { settle = resolve; });
      const job: Job = { ...identity, directory, child, settled, cancelled: false };
      this.job = job;
      child.on('message', (message: OfflineResponse) => {
        if (this.job !== job || job.cancelled || job.result || job.error) return;
        if (message.type === 'progress') {
          this.publish(job, 'running', Math.min(0.99, Math.max(this.latest?.progress ?? 0, message.progress)));
        }
        if (message.type === 'result') {
          if (message.timeline.timelineVersion !== job.timelineVersion || message.timeline.pass !== 'pass2') {
            job.error = '精修结果版本无效';
          } else job.result = message.timeline;
          child.kill();
        }
        if (message.type === 'error' || message.type === 'cancelled') {
          job.error = message.type === 'error' ? message.message : '离线精修已中止';
          child.kill();
        }
      });
      child.once('exit', (code) => {
        clearTimeout(job.killTimer);
        void this.commit(job, code).finally(() => {
          if (this.job === job) this.job = undefined;
          settle();
        });
      });
      this.publish(job, 'running', 0);
    } catch (error) {
      this.publish(identity, 'failed', 0, { error: String(error) });
    }
  }

  private async commit(job: Job, code: number): Promise<void> {
    if (this.job !== job || job.cancelled) return;
    const timeline = job.result;
    if (!timeline) {
      this.publish(job, 'failed', 0, { error: job.error ?? `离线推理子进程退出 (${code})` });
      return;
    }
    const temp = join(job.directory, `timeline-${job.timelineVersion}.tmp`);
    try {
      await writeFile(temp, JSON.stringify(timeline), { flush: true });
      // No async boundary between the identity check and atomic replacement.
      if (this.job !== job || job.cancelled) return;
      renameSync(temp, join(job.directory, 'timeline.json'));
      this.publish(job, 'complete', 1, { timeline });
    } catch (error) {
      if (this.job === job && !job.cancelled) this.publish(job, 'failed', 0, { error: String(error) });
    } finally {
      await unlink(temp).catch(() => undefined);
    }
  }

  async cancel(sessionId?: string, version?: number): Promise<void> {
    const job = this.job;
    if (!job || (sessionId !== undefined && (sessionId !== job.sessionId || version !== job.timelineVersion))) return;
    const completed = this.latest?.status === 'complete' || this.latest?.status === 'failed';
    if (!job.cancelled && !completed) {
      job.cancelled = true;
      const message: OfflineRequest = { type: 'cancel' };
      try { job.child.postMessage(message); } catch { /* force exit below */ }
      job.killTimer = setTimeout(() => job.child.kill(), 300);
      this.publish(job, 'cancelled', 0);
    }
    await job.settled;
  }
}
