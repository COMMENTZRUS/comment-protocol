/**
 * Hacker News story/comment rank from open-source Arc `news.arc`:
 * `frontpage-rank` with gravity*, timebase*, and comment multiplier = 1.
 *
 * @see https://github.com/wting/hackernews/blob/master/news.arc
 */

export const HN_GRAVITY = 1.8;
export const HN_TIMEBASE_MINUTES = 120;

export function itemAgeMinutes(createdAt: Date, now: Date): number {
  return Math.max(0, (now.getTime() - createdAt.getTime()) / 60_000);
}

/**
 * `realscore` corresponds to Arc's `realscore` (we omit sockvotes).
 * For comments, Arc uses multiplier 1 (not story/poll → skip nourl/lightweight/contro).
 */
export function hnFrontpageRank(
  realscore: number,
  createdAt: Date,
  now: Date
): number {
  const base = realscore - 1;
  const numerator = base > 0 ? base ** 0.8 : base;
  const ageMin = itemAgeMinutes(createdAt, now);
  const denominator = ((ageMin + HN_TIMEBASE_MINUTES) / 60) ** HN_GRAVITY;
  if (denominator === 0) return numerator;
  return numerator / denominator;
}
