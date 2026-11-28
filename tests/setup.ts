import { vi } from 'vitest'

// The real electron-optional does require('electron'), and the electron npm package
// downloads the binary when dist/ is missing (fresh CI checkout) — slow enough to
// time out tests. No test here needs the real electron API: files that do mock
// this module themselves with a fake, which overrides this global mock.
vi.mock('../src/main/electron-optional', () => ({
  optionalElectron: () => null,
  optionalElectronUpdater: () => null
}))
