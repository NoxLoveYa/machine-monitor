// The OS name the config uses for the computer the monitor runs on.

export function detectOs(platform = process.platform) {
  return platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux';
}
