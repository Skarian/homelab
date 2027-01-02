import { TOTP } from 'otpauth'

export function isCurrentCode(code: string, secret: string): boolean {
  const age = new TOTP({ secret, digits: 8 }).validate({ token: code, window: 1 })
  return age === 0 || age === -1
}
