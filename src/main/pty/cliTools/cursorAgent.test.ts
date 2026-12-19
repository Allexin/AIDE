import { describe, expect, it } from 'vitest'
import { buildCursorProxyEnv } from './cursorAgent'

describe('buildCursorProxyEnv', () => {
  it('returns empty object when proxy is unset or blank', () => {
    expect(buildCursorProxyEnv(undefined)).toEqual({})
    expect(buildCursorProxyEnv(null)).toEqual({})
    expect(buildCursorProxyEnv('')).toEqual({})
    expect(buildCursorProxyEnv('   ')).toEqual({})
  })

  it('sets HTTP(S)_PROXY, NO_PROXY and NODE_USE_ENV_PROXY=1 when proxy is configured', () => {
    expect(buildCursorProxyEnv('  http://192.168.1.99:7897  ')).toEqual({
      HTTP_PROXY: 'http://192.168.1.99:7897',
      HTTPS_PROXY: 'http://192.168.1.99:7897',
      http_proxy: 'http://192.168.1.99:7897',
      https_proxy: 'http://192.168.1.99:7897',
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1',
      NODE_USE_ENV_PROXY: '1'
    })
  })
})
