import { IpcEventChannel, type DesktopAction, type ElectronAPI } from '@jetstream/desktop/types';
import { contextBridge, ipcRenderer } from 'electron';
import { createBufferedEvent } from './utils/buffered-event';

// Opening a file from the OS sends it as soon as the page has loaded, which is before the app has signed the user in
// and started listening
const actions = createBufferedEvent<DesktopAction>();
ipcRenderer.on(IpcEventChannel.action, (_event, payload: DesktopAction) => actions.emit(payload));

const API: ElectronAPI = {
  // One-Way to Client
  onAuthenticate: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on(IpcEventChannel.authenticate, handler);
    return () => ipcRenderer.removeListener(IpcEventChannel.authenticate, handler);
  },
  onOrgAdded: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on(IpcEventChannel.orgAdded, handler);
    return () => ipcRenderer.removeListener(IpcEventChannel.orgAdded, handler);
  },
  onOrgAddFailed: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on(IpcEventChannel.orgAddFailed, handler);
    return () => ipcRenderer.removeListener(IpcEventChannel.orgAddFailed, handler);
  },
  onAction: (callback) => actions.subscribe(callback),
  onUpdateStatus: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on(IpcEventChannel.updateStatus, handler);
    return () => ipcRenderer.removeListener(IpcEventChannel.updateStatus, handler);
  },
  onDownloadProgress: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on(IpcEventChannel.downloadProgress, handler);
    return () => ipcRenderer.removeListener(IpcEventChannel.downloadProgress, handler);
  },
  onToastMessage: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on(IpcEventChannel.toastMessage, handler);
    return () => ipcRenderer.removeListener(IpcEventChannel.toastMessage, handler);
  },
  onPreferencesChanged: (callback) => {
    const handler = (_event, preferences) => callback(preferences);
    ipcRenderer.on(IpcEventChannel.preferencesChanged, handler);
    return () => ipcRenderer.removeListener(IpcEventChannel.preferencesChanged, handler);
  },
  onSessionChanged: (callback) => {
    const handler = () => callback();
    ipcRenderer.on(IpcEventChannel.sessionChanged, handler);
    return () => ipcRenderer.removeListener(IpcEventChannel.sessionChanged, handler);
  },
  onGooglePickerResult: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on(IpcEventChannel.googlePickerResult, handler);
    return () => ipcRenderer.removeListener(IpcEventChannel.googlePickerResult, handler);
  },
  onCrashReportingChanged: (callback) => {
    const handler = (_event, enabled) => callback(enabled);
    ipcRenderer.on(IpcEventChannel.crashReportingChanged, handler);
    return () => ipcRenderer.removeListener(IpcEventChannel.crashReportingChanged, handler);
  },
  // One-Way from Client
  login: () => ipcRenderer.invoke('login'),
  logout: () => ipcRenderer.invoke('logout'),
  // Request / Response
  checkAuth: () => ipcRenderer.invoke('checkAuth'),
  addOrg: (payload) => ipcRenderer.invoke('addOrg', payload),
  getPreferences: () => ipcRenderer.invoke('getPreferences'),
  setPreferences: (payload) => ipcRenderer.invoke('setPreferences', payload),
  pickDownloadFolder: () => ipcRenderer.invoke('pickDownloadFolder'),
  openSettings: (payload) => ipcRenderer.invoke('openSettings', payload),
  configureCrashReporter: (dsn) => ipcRenderer.invoke('configureCrashReporter', dsn),
  request: (payload) => ipcRenderer.invoke('request', payload),
  downloadZipToFile: (payload) => ipcRenderer.invoke('downloadZipToFile', payload),
  downloadBulkApiFile: (payload) => ipcRenderer.invoke('downloadBulkApiFile', payload),
  openFile: (filePath) => ipcRenderer.invoke('openFile', filePath),
  dataHistoryRequest: (payload) => ipcRenderer.invoke('dataHistoryRequest', payload),
  getDataHistoryFolder: () => ipcRenderer.invoke('getDataHistoryFolder'),
  pickDataHistoryFolder: () => ipcRenderer.invoke('pickDataHistoryFolder'),
  showFileInFolder: (filePath) => ipcRenderer.invoke('showFileInFolder', filePath),
  checkForUpdates: (userInitiated) => ipcRenderer.invoke('checkForUpdates', userInitiated),
  getUpdateStatus: () => ipcRenderer.invoke('getUpdateStatus'),
  getUpdatePolicy: () => ipcRenderer.invoke('getUpdatePolicy'),
  installUpdate: () => ipcRenderer.invoke('installUpdate'),
  openGooglePicker: (payload) => ipcRenderer.invoke('openGooglePicker', payload),
};

contextBridge.exposeInMainWorld('electronAPI', API);
