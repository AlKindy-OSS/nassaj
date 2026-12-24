'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nassajLauncher', {
  state: () => ipcRenderer.invoke('launcher:state'),
  onScreen: (listener) => { ipcRenderer.on('launcher:screen', (_event, state) => listener(state)); },
  installComponent: () => ipcRenderer.invoke('launcher:install-component'),
  createOwner: (owner) => ipcRenderer.invoke('launcher:create-owner', owner),
  restoreDatabase: () => ipcRenderer.invoke('launcher:restore-database'),
  retry: () => ipcRenderer.invoke('launcher:retry'),
  showLog: () => ipcRenderer.invoke('launcher:show-log'),
});
