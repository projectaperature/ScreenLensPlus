const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('agentCursor', {
  onCommand: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('cursor:command', listener);
    return () => ipcRenderer.removeListener('cursor:command', listener);
  },
});
