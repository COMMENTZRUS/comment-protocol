export type EarnedBadge = {
  key: string;
  label: string;
  emoji: string;
};

const BADGE_RULES: Array<{ minScore: number; badge: EarnedBadge }> = [
  { minScore: 650, badge: { key: "pseudonymous-veteran", label: "Pseudonymous Veteran", emoji: "🎭" } },
  { minScore: 520, badge: { key: "trusted-moderator", label: "Trusted Moderator", emoji: "⚖️" } },
  { minScore: 420, badge: { key: "community-guardian", label: "Community Guardian", emoji: "🛡️" } },
  { minScore: 300, badge: { key: "source-master", label: "Source Master", emoji: "📚🔗" } },
  { minScore: 240, badge: { key: "domain-expert", label: "Domain Expert", emoji: "🧠" } },
  { minScore: 180, badge: { key: "fact-checker", label: "Fact Checker", emoji: "✔️🔍" } },
  { minScore: 90, badge: { key: "insightful-analyst", label: "Insightful Analyst", emoji: "💡" } },
  { minScore: 60, badge: { key: "top-commenter", label: "Top Commenter", emoji: "💬⭐" } },
  { minScore: 15, badge: { key: "clear-communicator", label: "Clear Communicator", emoji: "🧾" } },
  { minScore: 5, badge: { key: "verified-human", label: "Verified Human", emoji: "🧍‍♂️✔️" } },
];

export function getEarnedBadges(score: number): EarnedBadge[] {
  const normalizedScore = Number.isFinite(score) ? Math.max(0, score) : 0;
  return BADGE_RULES.filter((rule) => normalizedScore >= rule.minScore).map(
    (rule) => rule.badge
  );
}

