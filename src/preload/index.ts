import { contextBridge, ipcRenderer } from 'electron';
import type { SpeechSyncApi } from '../shared/types';

const api: SpeechSyncApi = {
  start: (settings) => ipcRenderer.invoke('session:start', settings),
  append: (chunk) => ipcRenderer.invoke('session:append', chunk),
  flushing: (id) => ipcRenderer.invoke('session:flushing', id),
  stop: (id, flush) => ipcRenderer.invoke('session:stop', id, flush),
  interrupt: (id, reason) => ipcRenderer.invoke('session:interrupt', id, reason),
  list: () => ipcRenderer.invoke('session:list'),
  reopen: (id) => ipcRenderer.invoke('session:reopen', id),
  probe: (models) => ipcRenderer.invoke('probe:run', models),
};
contextBridge.exposeInMainWorld('speechSync', api);
