import { contextBridge, ipcRenderer } from 'electron'
import type {
  AppSettings,
  AppState,
  EwelinkBridge,
  LoginInput,
  LoginResult,
  PowerOnValue,
  ProtectionLimits,
  Toast,
} from '../shared/types'

const api: EwelinkBridge = {
  getState: (): Promise<AppState> => ipcRenderer.invoke('state:get'),
  login: (input: LoginInput): Promise<LoginResult> => ipcRenderer.invoke('auth:login', input),
  logout: (): Promise<void> => ipcRenderer.invoke('auth:logout'),
  setSwitch: (id: string, on: boolean): Promise<boolean> => ipcRenderer.invoke('device:setSwitch', id, on),
  setPowerOn: (id: string, value: PowerOnValue): Promise<boolean> =>
    ipcRenderer.invoke('device:setPowerOn', id, value),
  setPowerOnDelay: (id: string, enabled: boolean, seconds: number): Promise<boolean> =>
    ipcRenderer.invoke('device:setPowerOnDelay', id, enabled, seconds),
  setProtection: (id: string, limits: ProtectionLimits): Promise<boolean> =>
    ipcRenderer.invoke('device:setProtection', id, limits),
  refresh: (): Promise<void> => ipcRenderer.invoke('app:refresh'),
  updateSettings: (patch: Partial<Pick<AppSettings, 'remoteFallback' | 'refreshIntervalSec'>>): Promise<AppSettings> =>
    ipcRenderer.invoke('settings:update', patch),
  setIpOverride: (id: string, ip: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('settings:setIpOverride', id, ip),
  onState: (cb: (state: AppState) => void): (() => void) => {
    const listener = (_event: unknown, state: AppState) => cb(state)
    ipcRenderer.on('state', listener)
    return () => ipcRenderer.removeListener('state', listener)
  },
  onToast: (cb: (toast: Toast) => void): (() => void) => {
    const listener = (_event: unknown, toast: Toast) => cb(toast)
    ipcRenderer.on('toast', listener)
    return () => ipcRenderer.removeListener('toast', listener)
  },
}

contextBridge.exposeInMainWorld('ewelink', api)
