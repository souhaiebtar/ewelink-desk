import { describe, expect, it } from 'vitest'
import { createDecipheriv, randomBytes } from 'node:crypto'
import {
  aesDecrypt,
  aesEncrypt,
  buildLocalRequest,
  buildPowerOnDelayCommand,
  buildProtectionParams,
  buildStartupCommand,
  buildSwitchCommand,
  decryptTxtState,
  deriveLanKey,
  extractPowerOn,
  extractPowerOnDelay,
  extractPowerOnDelayConfig,
  extractProtection,
  extractState,
  validateProtectionLimits,
  isStartupValue,
  mergeStartupParams,
  passwordCandidates,
  switchParams,
  looksLikeDeviceId,
} from '../src/main/ewelink/protocol'
import { makeBeaconTxt } from './helpers/mocks'

const LAN_KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'

describe('local AES protocol', () => {
  it('round-trips AES-128-CBC with md5(lanKey)', () => {
    const key = deriveLanKey(LAN_KEY)
    expect(key.length).toBe(16)
    const iv = randomBytes(16)
    const plain = JSON.stringify({ switch: 'on' })
    const enc = aesEncrypt(plain, key, iv)
    // independently decrypt like a real eWeLink plug would
    const d = createDecipheriv('aes-128-cbc', key, iv)
    const text = Buffer.concat([d.update(enc), d.final()]).toString('utf8')
    expect(text).toBe(plain)
    expect(aesDecrypt(enc.toString('base64'), key, iv.toString('base64'))).toBe(plain)
  })

  it('builds the encrypted switch request body a plug expects', () => {
    const req = buildLocalRequest('1002a631ff', LAN_KEY, switchParams(true), {
      sequence: '1700000000000',
      iv: Buffer.alloc(16, 7),
    })
    expect(req.body.deviceid).toBe('1002a631ff')
    expect(req.body.encrypt).toBe(true)
    expect(req.body.selfApikey).toBe('123')
    expect(req.body.sequence).toBe('1700000000000')
    expect(req.sequence).toBe('1700000000000')
    expect(Buffer.from(req.body.iv, 'base64').length).toBe(16)
    const decrypted = aesDecrypt(req.body.data, deriveLanKey(LAN_KEY), req.body.iv)
    expect(JSON.parse(decrypted)).toEqual({ switch: 'on' })
  })

  it('decrypts encrypted mDNS TXT state records', () => {
    const txt = makeBeaconTxt('1002a631ff', LAN_KEY, {
      switch: 'on',
      power: '42.5',
      voltage: '230.2',
      current: '0.185',
      online: true,
    })
    expect(txt.encrypt).toBe('true')
    const state = decryptTxtState(txt, LAN_KEY)
    expect(state).not.toBeNull()
    expect(state).toMatchObject({ switch: 'on', power: '42.5', voltage: '230.2', current: '0.185' })
    // wrong key must not decrypt
    expect(decryptTxtState(txt, 'ffffffffffffffffffffffffffffffff')).toBeNull()
    // missing fields are ignored
    expect(decryptTxtState({ id: '1002a631ff' }, LAN_KEY)).toBeNull()
  })
})

describe('extractState', () => {
  it('reads switch/power/voltage/current from string or numeric params', () => {
    expect(
      extractState({ switch: 'on', power: '12.34', voltage: '229.5', current: '0.054', online: true }, 32),
    ).toEqual({ state: 'on', power: 12.34, voltage: 229.5, current: 0.054, hasMeter: true })
    expect(extractState({ switch: 'off' }, 1)).toEqual({ state: 'off' })
    expect(extractState({ switch: 'off', power: 0, voltage: 230.1, current: 0 }, 32)).toMatchObject({
      state: 'off',
      power: 0,
      voltage: 230.1,
      current: 0,
    })
  })

  it('uses switches[] for multi-channel plugs', () => {
    expect(extractState({ switches: [{ outlet: 0, switch: 'on' }, { outlet: 1, switch: 'off' }] }, 2).state).toBe('on')
  })

  it('divides UIID 190 meter values by 100', () => {
    expect(extractState({ switch: 'on', power: 1234, voltage: 23010, current: 536 }, 190)).toMatchObject({
      power: 12.34,
      voltage: 230.1,
      current: 5.36,
    })
  })

  it('divides UIID 276 and other hundredths UIIDs, including switches[] state', () => {
    // real-world payload shape from SN-BK7238-S61-01 (UIID 276)
    const params = {
      switches: [{ outlet: 0, switch: 'on' }],
      configure: [{ outlet: 0, startup: 'off', enableDelay: 0, width: 6000 }],
      power: 8912,
      voltage: 23447,
      current: 67,
    }
    expect(extractState(params, 276)).toEqual({
      state: 'on',
      power: 89.12,
      voltage: 234.47,
      current: 0.67,
      hasMeter: true,
    })
    expect(extractState({ power: 429, voltage: 22825, current: 100 }, 190)).toMatchObject({
      power: 4.29,
      voltage: 228.25,
      current: 1,
    })
    // a decimal reporting UIID scales nothing
    expect(extractState({ power: '12.5', voltage: '230.1', current: '0.054' }, 32)).toMatchObject({
      power: 12.5,
      voltage: 230.1,
      current: 0.054,
    })
  })

  it('handles invalid and missing values as unknown', () => {
    expect(extractState({ switch: 'weird', power: 'n/a' }, 32)).toEqual({})
    expect(extractState(undefined, 32)).toEqual({})
    expect(extractState({}, undefined)).toEqual({})
  })
})

describe('switch command helpers', () => {
  it('uses {switch} for classic plugs and {switches[]} when the device reports channels', () => {
    expect(buildSwitchCommand({ switch: 'off' }, true)).toEqual({
      params: { switch: 'on' },
      endpoint: 'switch',
    })
    expect(buildSwitchCommand({ switches: [{ outlet: 0, switch: 'on' }] }, false)).toEqual({
      params: { switches: [{ outlet: 0, switch: 'off' }] },
      endpoint: 'switches',
    })
    // multi-channel: only channel 0 changes, other outlets are preserved
    expect(
      buildSwitchCommand(
        {
          switches: [
            { outlet: 0, switch: 'on' },
            { outlet: 1, switch: 'on' },
            { outlet: 2, switch: 'off' },
          ],
        },
        false,
      ),
    ).toEqual({
      params: {
        switches: [
          { outlet: 0, switch: 'off' },
          { outlet: 1, switch: 'on' },
          { outlet: 2, switch: 'off' },
        ],
      },
      endpoint: 'switches',
    })
  })

  it('prefers switches[] over a stale scalar switch when extracting state', () => {
    expect(
      extractState({ switch: 'off', switches: [{ outlet: 0, switch: 'on' }] }, 276).state,
    ).toBe('on')
    expect(extractState({ switch: 'off' }, 32).state).toBe('off')
  })
})

describe('power-on state helpers', () => {
  it('reads the startup setting from single-channel params', () => {
    expect(extractPowerOn({ switch: 'on', startup: 'off' })).toBe('off')
    expect(extractPowerOn({ startup: 'STAY' })).toBe('stay')
    expect(extractPowerOn({ startup: 'on' })).toBe('on')
    expect(extractPowerOn({ switch: 'on' })).toBeNull()
    expect(extractPowerOn(null)).toBeNull()
  })

  it('reads channel 0 startup from configure[] on multi-channel devices', () => {
    const params = {
      switches: [{ outlet: 0, switch: 'on' }, { outlet: 1, switch: 'off' }],
      configure: [
        { outlet: 0, startup: 'stay' },
        { outlet: 1, startup: 'on' },
      ],
    }
    expect(extractPowerOn(params)).toBe('stay')
    // configure takes precedence over a stale scalar startup
    expect(extractPowerOn({ startup: 'off', configure: [{ outlet: 0, startup: 'on' }] })).toBe('on')
  })

  it('builds a single-channel startup command', () => {
    expect(buildStartupCommand({ switch: 'on', startup: 'off' }, 'stay')).toEqual({
      params: { startup: 'stay' },
      endpoint: 'startup',
    })
    expect(buildStartupCommand(undefined, 'on')).toEqual({ params: { startup: 'on' }, endpoint: 'startup' })
  })

  it('builds multi-channel configure commands preserving other outlets', () => {
    const params = {
      switches: [{ outlet: 0, switch: 'on' }, { outlet: 1, switch: 'off' }, { outlet: 2, switch: 'on' }],
      configure: [
        { outlet: 0, startup: 'off' },
        { outlet: 1, startup: 'on', enableDelay: 1, width: 500 },
        { outlet: 2, startup: 'off' },
      ],
    }
    const cmd = buildStartupCommand(params, 'stay')
    expect(cmd.endpoint).toBe('startups')
    expect(cmd.params).toEqual({
      configure: [
        { outlet: 0, startup: 'stay' },
        { outlet: 1, startup: 'on', enableDelay: 1, width: 500 },
        { outlet: 2, startup: 'off' },
      ],
    })
    // switches[] without configure still produces a configure array for every outlet
    const fromSwitches = buildStartupCommand(
      { switches: [{ outlet: 0, switch: 'on' }, { outlet: 1, switch: 'off' }] },
      'on',
    )
    expect(fromSwitches).toEqual({
      params: { configure: [{ outlet: 0, startup: 'on' }, { outlet: 1, startup: 'off' }] },
      endpoint: 'startups',
    })
  })

  it('merges startup commands into params for optimistic state', () => {
    const single = mergeStartupParams({ switch: 'on', startup: 'off', power: '10' }, buildStartupCommand({}, 'stay'))
    expect(single).toEqual({ switch: 'on', startup: 'stay', power: '10' })
    const multi = mergeStartupParams(
      { configure: [{ outlet: 0, startup: 'off' }], switch: 'on' },
      { params: { configure: [{ outlet: 0, startup: 'on' }] }, endpoint: 'startups' },
    )
    expect(extractPowerOn(multi)).toBe('on')
  })

  it('reads the optional power-on delay from configure[] (enableDelay + width)', () => {
    expect(
      extractPowerOnDelay({
        configure: [{ outlet: 0, startup: 'on', enableDelay: 1, width: 1800000 }],
      }),
    ).toBe(1800)
    expect(
      extractPowerOnDelay({ configure: [{ outlet: 0, startup: 'off', enableDelay: 0, width: 6000 }] }),
    ).toBeNull()
    expect(extractPowerOnDelay({ configure: [{ outlet: 0, startup: 'off' }] })).toBeNull()
    expect(extractPowerOnDelay({ startup: 'on' })).toBeNull()
    expect(extractPowerOnDelay(null)).toBeNull()
  })

  it('reports power-on delay support, enabled flag and configured width', () => {
    expect(
      extractPowerOnDelayConfig({ configure: [{ outlet: 0, startup: 'on', enableDelay: 1, width: 1800000 }] }),
    ).toEqual({ supported: true, enabled: true, widthSec: 1800 })
    expect(
      extractPowerOnDelayConfig({ configure: [{ outlet: 0, startup: 'off', enableDelay: 0, width: 6000 }] }),
    ).toEqual({ supported: true, enabled: false, widthSec: 6 })
    expect(extractPowerOnDelayConfig({ configure: [{ outlet: 0, startup: 'off', width: 500 }] })).toEqual({
      supported: true,
      enabled: false,
      widthSec: 0.5,
    })
    expect(extractPowerOnDelayConfig({ configure: [{ outlet: 0, startup: 'off' }] })).toEqual({
      supported: false,
      enabled: false,
      widthSec: null,
    })
    expect(extractPowerOnDelayConfig({ startup: 'on' })).toEqual({ supported: false, enabled: false, widthSec: null })
    expect(extractPowerOnDelayConfig(null)).toEqual({ supported: false, enabled: false, widthSec: null })
  })

  it('builds power-on delay commands preserving startup mode, delay fields and other outlets', () => {
    const params = {
      configure: [
        { outlet: 0, startup: 'on', enableDelay: 0, width: 6000 },
        { outlet: 1, startup: 'stay', enableDelay: 1, width: 90000 },
        { outlet: 2, startup: 'off' },
      ],
    }
    expect(buildPowerOnDelayCommand(params, true, 45)).toEqual({
      endpoint: 'startups',
      params: {
        configure: [
          { outlet: 0, startup: 'on', enableDelay: 1, width: 45000 },
          { outlet: 1, startup: 'stay', enableDelay: 1, width: 90000 },
          { outlet: 2, startup: 'off' },
        ],
      },
    })
    expect(buildPowerOnDelayCommand(params, false, 45)).toEqual({
      endpoint: 'startups',
      params: {
        configure: [
          { outlet: 0, startup: 'on', enableDelay: 0, width: 45000 },
          { outlet: 1, startup: 'stay', enableDelay: 1, width: 90000 },
          { outlet: 2, startup: 'off' },
        ],
      },
    })
    // width rounded to 500 ms steps and clamped to eWeLink's range
    const widthOf = (seconds: number) =>
      (buildPowerOnDelayCommand(params, true, seconds).params.configure as Array<Record<string, unknown>>)[0].width
    expect(widthOf(10.1)).toBe(10000)
    expect(widthOf(0.7)).toBe(500)
    expect(widthOf(5000)).toBe(3599500)
    // creates a configure entry if the device had none
    expect(buildPowerOnDelayCommand({ startup: 'stay' }, true, 30)).toEqual({
      endpoint: 'startups',
      params: { configure: [{ outlet: 0, startup: 'stay', enableDelay: 1, width: 30000 }] },
    })
  })

  it('accepts only on/off/stay as user-selectable values', () => {
    expect(isStartupValue('on')).toBe(true)
    expect(isStartupValue('off')).toBe(true)
    expect(isStartupValue('stay')).toBe(true)
    expect(isStartupValue('invert')).toBe(false)
    expect(isStartupValue('bogus')).toBe(false)
    expect(isStartupValue(undefined)).toBe(false)
  })
})

describe('overload protection helpers', () => {
  const ranges276 = {
    pLowRangeMin: 200,
    pLowRangeMax: 400000,
    pUpRangeMin: 200,
    pUpRangeMax: 400000,
    vLowRangeMin: 16500,
    vLowRangeMax: 27700,
    vUpRangeMin: 16500,
    vUpRangeMax: 27700,
    cLowRangeMin: 10,
    cLowRangeMax: 1600,
    cUpRangeMin: 10,
    cUpRangeMax: 1600,
  }
  const params276 = {
    ...ranges276,
    overload: [
      {
        outlet: 0,
        minAP: { en: 0, val: 200 },
        maxAP: { en: 1, val: 400000 },
        minV: { en: 1, val: 20700 },
        maxV: { en: 1, val: 25700 },
        minC: { en: 0, val: 10 },
        maxC: { en: 1, val: 1600 },
        voltageRecovery: true,
      },
    ],
  }

  it('reads limits and allowed ranges from overload[] (UIID 276)', () => {
    expect(extractProtection(params276)).toEqual({
      kind: 'array',
      limits: {
        power: { min: { enabled: false, value: 2 }, max: { enabled: true, value: 4000 } },
        voltage: { min: { enabled: true, value: 207 }, max: { enabled: true, value: 257 } },
        current: { min: { enabled: false, value: 0.1 }, max: { enabled: true, value: 16 } },
      },
      ranges: {
        power: { min: 2, max: 4000 },
        voltage: { min: 165, max: 277 },
        current: { min: 0.1, max: 16 },
      },
    })
  })

  it('reads limits and ranges from overload_00 + threshold (UIID 190)', () => {
    const params190 = {
      overload_00: {
        minAP: { en: 0, val: 10 },
        maxAP: { en: 1, val: 400000 },
        minV: { en: 0, val: 16500 },
        maxV: { en: 0, val: 27700 },
        maxC: { en: 1, val: 1700 },
        minC: { en: 0, val: 10 },
      },
      threshold: {
        actPow: { min: 10, max: 400000 },
        voltage: { min: 16500, max: 27700 },
        current: { min: 10, max: 1700 },
      },
    }
    const info = extractProtection(params190)
    expect(info).not.toBeNull()
    expect(info!.kind).toBe('suffixed')
    expect(info!.limits).toEqual({
      power: { min: { enabled: false, value: 0.1 }, max: { enabled: true, value: 4000 } },
      voltage: { min: { enabled: false, value: 165 }, max: { enabled: false, value: 277 } },
      current: { min: { enabled: false, value: 0.1 }, max: { enabled: true, value: 17 } },
    })
    expect(info!.ranges).toEqual({
      power: { min: 0.1, max: 4000 },
      voltage: { min: 165, max: 277 },
      current: { min: 0.1, max: 17 },
    })
  })

  it('returns null when the device reports no overload settings', () => {
    expect(extractProtection({ switch: 'on', power: 10 })).toBeNull()
    expect(extractProtection(null)).toBeNull()
    expect(extractProtection({ overload: [] })).toBeNull()
  })

  it('builds overload[] update params preserving extra fields and other outlets', () => {
    const params = {
      ...ranges276,
      overload: [
        { ...params276.overload[0], voltageRecovery: true },
        { outlet: 1, maxAP: { en: 1, val: 100000 } },
      ],
    }
    const limits = {
      power: { min: { enabled: false, value: 2 }, max: { enabled: true, value: 3500 } },
      voltage: { min: { enabled: true, value: 200 }, max: { enabled: true, value: 257 } },
      current: { min: { enabled: false, value: 0.1 }, max: { enabled: true, value: 16 } },
    }
    expect(buildProtectionParams(params, limits)).toEqual({
      overload: [
        {
          outlet: 0,
          minAP: { en: 0, val: 200 },
          maxAP: { en: 1, val: 350000 },
          minV: { en: 1, val: 20000 },
          maxV: { en: 1, val: 25700 },
          minC: { en: 0, val: 10 },
          maxC: { en: 1, val: 1600 },
          voltageRecovery: true,
        },
        { outlet: 1, maxAP: { en: 1, val: 100000 } },
      ],
    })
  })

  it('builds overload_00 update params for suffixed-shape devices', () => {
    const params = {
      overload_00: {
        minAP: { en: 0, val: 10 },
        maxAP: { en: 1, val: 400000 },
        minV: { en: 0, val: 16500 },
        maxV: { en: 0, val: 27700 },
        maxC: { en: 1, val: 1700 },
        minC: { en: 0, val: 10 },
        voltageRecovery: false,
      },
    }
    const limits = {
      power: { min: { enabled: false, value: 0.1 }, max: { enabled: true, value: 3000 } },
      voltage: { min: { enabled: false, value: 165 }, max: { enabled: true, value: 250 } },
      current: { min: { enabled: false, value: 0.1 }, max: { enabled: true, value: 17 } },
    }
    expect(buildProtectionParams(params, limits)).toEqual({
      overload_00: {
        minAP: { en: 0, val: 10 },
        maxAP: { en: 1, val: 300000 },
        minV: { en: 0, val: 16500 },
        maxV: { en: 1, val: 25000 },
        maxC: { en: 1, val: 1700 },
        minC: { en: 0, val: 10 },
        voltageRecovery: false,
      },
    })
    expect(buildProtectionParams({ switch: 'on' }, limits)).toBeNull()
  })

  it('validates limits against ranges and min<max when both enabled', () => {
    const ranges = {
      power: { min: 2, max: 4000 },
      voltage: { min: 165, max: 277 },
      current: { min: 0.1, max: 16 },
    }
    const valid = {
      power: { min: { enabled: false, value: 2 }, max: { enabled: true, value: 3500 } },
      voltage: { min: { enabled: true, value: 200 }, max: { enabled: true, value: 257 } },
      current: { min: { enabled: false, value: 0.1 }, max: { enabled: true, value: 16 } },
    }
    expect(validateProtectionLimits(valid, ranges)).toBeNull()
    expect(
      validateProtectionLimits(
        { ...valid, power: { ...valid.power, max: { enabled: true, value: 5000 } } },
        ranges,
      ),
    ).toMatch(/Power max must be between 2 and 4000 W/)
    expect(
      validateProtectionLimits(
        { ...valid, voltage: { min: { enabled: true, value: 150 }, max: { enabled: true, value: 277 } } },
        ranges,
      ),
    ).toMatch(/Voltage min must be between 165 and 277 V/)
    expect(
      validateProtectionLimits(
        { ...valid, voltage: { min: { enabled: true, value: 250 }, max: { enabled: true, value: 240 } } },
        ranges,
      ),
    ).toMatch(/Voltage max must be greater than min/)
    expect(
      validateProtectionLimits(
        { ...valid, current: { min: { enabled: false, value: 0.1 }, max: { enabled: true, value: 20 } } },
        ranges,
      ),
    ).toMatch(/Current max must be between 0.1 and 16 A/)
    // disabled limits outside the range are allowed (value is kept but not active)
    expect(
      validateProtectionLimits(
        { ...valid, power: { ...valid.power, min: { enabled: false, value: 0 } } },
        ranges,
      ),
    ).toBeNull()
    // a disabled value doesn't participate in the min<max check
    expect(
      validateProtectionLimits(
        { ...valid, voltage: { min: { enabled: false, value: 260 }, max: { enabled: true, value: 250 } } },
        ranges,
      ),
    ).toBeNull()
    expect(validateProtectionLimits(null, ranges)).toMatch(/Invalid protection limits/)
    expect(validateProtectionLimits({ power: valid.power } as never, ranges)).toMatch(/Voltage limits are missing/)
  })
})

describe('login helpers', () => {
  it('validates device ids', () => {
    expect(looksLikeDeviceId('1002a631ff')).toBe(true)
    expect(looksLikeDeviceId('not-a-device')).toBe(false)
    expect(looksLikeDeviceId(undefined)).toBe(false)
  })

  it('produces plain, base64-decoded and base64-encoded password candidates without duplicates', () => {
    expect(passwordCandidates('hunter2')).toEqual(['hunter2', Buffer.from('hunter2').toString('base64')])
    const encoded = Buffer.from('hunter2').toString('base64')
    expect(passwordCandidates(encoded)).toEqual([encoded, 'hunter2'])
    const single = passwordCandidates('a')
    expect(new Set(single).size).toBe(single.length)
  })
})
