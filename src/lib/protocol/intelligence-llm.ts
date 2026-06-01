/** Optional LLM summary when OPENAI_API_KEY is set; otherwise returns null. */
export async function tryLlmTargetSummary(input: {
  urlHint: string;
  commentCount: number;
  verifiedHumanCount: number;
  topBodies: string[];
}): Promise<string | null> {
  const key = process.env.OPENAI_API_KEY?.trim();
  if (!key || input.commentCount < 2 || input.topBodies.length === 0) return null;

  const sample = input.topBodies.slice(0, 8).join("\n---\n");
  const prompt = `Summarize public discussion about this target in 2-3 sentences. Be neutral. Mention verified-human ratio if relevant.

Target: ${input.urlHint}
Comments: ${input.commentCount}, verified humans: ${input.verifiedHumanCount}

Sample comments:
${sample}`;

  try {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL?.trim() || "gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
        max_tokens: 180,
        temperature: 0.3,
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const text = data.choices?.[0]?.message?.content?.trim();
    return text && text.length > 20 ? text : null;
  } catch {
    return null;
  }
}
