/// <reference types="vite/client" />

import type { EwelinkBridge } from '../../shared/types'

declare global {
  interface Window {
    ewelink?: EwelinkBridge
  }
}

export {}
