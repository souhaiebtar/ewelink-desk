import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Store } from '../src/main/store'

const dirs: string[] = []
function tmpFile(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ewdesk-store-'))
  dirs.push(dir)
  return path.join(dir, name)
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('Store', () => {
  it('migrates v1 power history for UIID 276-family devices from hundredths', () => {
    const file = tmpFile('config.json')
    const v1 = {
      version: 1,
      devices: [
        { deviceid: 'dev276', name: 'P276', apikey: 'k', uiid: 276, model: '', productModel: '', online: true, params: {} },
        { deviceid: 'dev190', name: 'P190', apikey: 'k', uiid: 190, model: '', productModel: '', online: true, params: {} },
        { deviceid: 'dev32', name: 'P32', apikey: 'k', uiid: 32, model: '', productModel: '', online: true, params: {} },
      ],
      settings: { remoteFallback: true, refreshIntervalSec: 15, ipOverrides: {} },
      history: {
        dev276: [{ t: 1, p: 8912 }, { t: 2, p: 17530 }],
        dev190: [{ t: 1, p: 4.29 }],
        dev32: [{ t: 1, p: 12.5 }],
      },
    }
    fs.writeFileSync(file, JSON.stringify(v1))
    const store = new Store(file)
    expect(store.data.version).toBe(2)
    expect(store.data.history.dev276.map((s) => s.p)).toEqual([89.12, 175.3])
    expect(store.data.history.dev190.map((s) => s.p)).toEqual([4.29])
    expect(store.data.history.dev32.map((s) => s.p)).toEqual([12.5])
    // saving again must not rescale a second time
    store.saveNow()
    const reloaded = new Store(file)
    expect(reloaded.data.version).toBe(2)
    expect(reloaded.data.history.dev276.map((s) => s.p)).toEqual([89.12, 175.3])
  })

  it('does not rescale fresh v2 history and defaults missing fields', () => {
    const file = tmpFile('config.json')
    const store = new Store(file)
    expect(store.data.version).toBe(2)
    expect(store.data.settings).toEqual({ remoteFallback: true, refreshIntervalSec: 15, ipOverrides: {} })
    expect(store.data.devices).toEqual([])
    store.data.history.x = [{ t: 1, p: 89.12 }]
    store.saveNow()
    expect(new Store(file).data.history.x[0].p).toBe(89.12)
  })
})
