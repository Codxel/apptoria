/**
 * CI attempts per increment come in cycles of `maxCiAttempts`. The first cycle is attempts
 * 1..max; after an unblock the next cycle starts at the next multiple plus one, so attempt folders
 * are never reused and every cycle gets the full number of attempts.
 */
export function isLastAttemptOfCycle(attempt: number, maxCiAttempts: number): boolean {
  return attempt % maxCiAttempts === 0;
}

export function nextCycleAttempt(attempt: number, maxCiAttempts: number): number {
  return Math.ceil(attempt / maxCiAttempts) * maxCiAttempts + 1;
}
