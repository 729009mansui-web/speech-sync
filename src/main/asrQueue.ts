import { utilityProcess } from 'electron';
import type { AsrRequest, AsrResponse } from '../worker/asrProcess';
import type { PCMChunk } from '../shared/types';

const CAPACITY = 48;
const START_TIMEOUT = 30000;
const STOP_TIMEOUT = 4000;

export class AsrQueue {
  private readonly child;
  private readonly queue: PCMChunk[] = [];
  private available = false;
  private inFlight = false;
  private closed = false;
  private ending = false;
  private finishSent = false;
  private readonly exited: Promise<void>;
  private timer: ReturnType<typeof setTimeout>;

  constructor(entry: string, modelRoot: string, receive: (message: AsrResponse) => void) {
    this.child = utilityProcess.fork(entry, [modelRoot], { stdio: 'ignore' });
    this.timer = setTimeout(() => fail('在线模型启动超时'), START_TIMEOUT);
    const fail = (message: string) => {
      if (this.closed) return;
      try { receive({ type: 'error', message }); } finally { this.close(); }
    };
    this.exited = new Promise((resolve) => this.child.once('exit', (code) => {
      try { fail(`在线识别子进程退出 (${code})`); }
      finally { resolve(); }
    }));
    this.child.on('message', (message: AsrResponse) => {
      if (this.closed) return;
      if (message.type === 'error') { fail(message.message); return; }
      if (message.type === 'ready') {
        this.available = true;
        if (!this.ending) clearTimeout(this.timer);
      }
      if (message.type === 'ack') this.inFlight = false;
      if (message.type === 'done') { this.completed = true; this.close(); return; }
      try { receive(message); } catch (error) { fail(String(error)); return; }
      this.pump();
    });
  }

  offer(chunk: PCMChunk): boolean {
    if (this.closed || this.ending) return false;
    const overflow = this.queue.length >= CAPACITY;
    if (overflow) this.queue.shift();
    this.queue.push(chunk);
    this.pump();
    return !overflow;
  }

  private pump(): void {
    if (!this.available || this.inFlight || this.closed || this.finishSent) return;
    const chunk = this.queue.shift();
    if (chunk) this.inFlight = true;
    else if (!this.ending) return;
    else this.finishSent = true;
    const message: AsrRequest = chunk ? { type: 'pcm', chunk } : { type: 'finish' };
    try { this.child.postMessage(message); } catch { this.close(); }
  }

  finish(): Promise<void> {
    if (!this.closed && !this.ending) {
      this.ending = true;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.close(), STOP_TIMEOUT);
      this.pump();
    }
    return this.exited;
  }

  get finalized(): boolean { return this.completed; }
  private completed = false;

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.queue.length = 0;
    this.child.kill();
  }
}
