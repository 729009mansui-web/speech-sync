import { contextBridge, ipcRenderer } from 'electron';
import type { LiveUpdate, RefineUpdate, SpeechSyncApi } from '../shared/types';

const api: SpeechSyncApi = {
  start: (settings, script) => ipcRenderer.invoke('session:start', settings, script),
  calibrate: (id, index) => ipcRenderer.invoke('session:calibrate', id, index),
  onFollow: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, update: LiveUpdate) => listener(update);
    ipcRenderer.on('session:follow', handler);
    return () => { ipcRenderer.removeListener('session:follow', handler); };
  },
  append: (chunk) => ipcRenderer.invoke('session:append', chunk),
  flushing: (id) => ipcRenderer.invoke('session:flushing', id),
  stop: (id, flush) => ipcRenderer.invoke('session:stop', id, flush),
  interrupt: (id, reason) => ipcRenderer.invoke('session:interrupt', id, reason),
  list: () => ipcRenderer.invoke('session:list'),
  reopen: (id) => ipcRenderer.invoke('session:reopen', id),
  refinement: () => ipcRenderer.invoke('session:refinement'),
  cancelRefinement: (id, version) => ipcRenderer.invoke('session:cancel-refinement', id, version),
  onRefinement: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, update: RefineUpdate) => listener(update);
    ipcRenderer.on('session:refinement', handler);
    return () => { ipcRenderer.removeListener('session:refinement', handler); };
  },
  waveform: (id, buckets) => ipcRenderer.invoke('session:waveform', id, buckets),
  readSlice: (id, startSec, endSec) => ipcRenderer.invoke('session:read-slice', id, startSec, endSec),
  exportReport: (id, format, content) => ipcRenderer.invoke('session:export-report', id, format, content),
  probe: (models) => ipcRenderer.invoke('probe:run', models),
};
contextBridge.exposeInMainWorld('speechSync', api);
