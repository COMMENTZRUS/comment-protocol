# Comment Protocol — implementation checklist

## Hacker News–style ranking & karma (from open-source `news.arc`)

Reference: [wting/hackernews `news.arc`](https://github.com/wting/hackernews/blob/master/news.arc) — `frontpage-rank`, `vote-for`, `karma`.

- [x] **Comment sort**: Siblings ordered by `frontpage-rank` (Arc: `sort (compare > frontpage-rank:item)` on `kids`).
- [x] **Rank formula**: `((base > 0 ? base^0.8 : base) / (((ageMinutes + timebase) / 60) ^ gravity)) * multiplier` with `gravity = 1.8`, `timebase = 120` minutes, `base = realscore - 1`, `realscore = score` (no sockvotes in this port).
- [x] **Comment multiplier**: Non-story items use multiplier `1` (Arc branch `(if (no (in s!type 'story 'poll)) 1 ...)`).
- [x] **Votes**: One upvote per user per comment; cannot vote on your own comment.
- [x] **Karma**: On upvote, increment comment author’s `karma` (Arc: `++ (karma i!by)` when voter is not the author).
- [x] **Initial score**: New comments start at `score = 1` (HN-style baseline before extra votes).

## Product / UX

- [x] **Username**: Optional unique handle after Privy login; used as display name in threads.
- [x] **Add domain**: Authenticated users can register a new hostname + default reward pool.
- [x] **Styling**: Same layout/colors as before; **Comic Sans MS** as the UI font.

## Optional follow-ups

- [ ] Downvotes for high-karma users (Arc: `downvote-threshold*`, `lowest-score*`).
- [ ] `sockvotes` / legit-user heuristics from Arc (`legit-user`, `possible-sockpuppet`).
- [ ] Controversy / lightweight URL factors (only apply to stories in Arc; comments use `1`).
