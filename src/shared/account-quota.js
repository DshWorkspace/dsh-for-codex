export const fiveHourMinutes = 5 * 60
export const weeklyMinutes = 7 * 24 * 60
export const staleQuotaMs = 5 * 60_000

export function liveQuotaWindows(windows, now) {
  return windows.filter(window => window.resetsAt == null || window.resetsAt * 1_000 > now)
}

export function nextQuotaReset(windows, now) {
  return Math.min(Infinity, ...liveQuotaWindows(windows, now)
    .filter(window => window.resetsAt != null).map(window => window.resetsAt * 1_000))
}
