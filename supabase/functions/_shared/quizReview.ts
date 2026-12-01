export type QuestionReviewStatus = "needs_check" | "no_obvious_issue";

export interface QuestionReview {
  questionIndex: number;
  status: QuestionReviewStatus;
  note: string;
}

export function parseQuestionReviews(raw: unknown, questionCount: number): QuestionReview[] {
  if (typeof raw !== "string" || questionCount <= 0) return [];

  let parsed: any;
  const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end <= start) return [];
    try { parsed = JSON.parse(cleaned.slice(start, end + 1)); } catch { return []; }
  }

  if (!Array.isArray(parsed?.reviews)) return [];
  const seen = new Set<number>();
  return parsed.reviews.flatMap((item: any) => {
    const questionIndex = Number(item?.questionIndex);
    const status = item?.status === "needs_check" || item?.status === "potential_issue"
      ? "needs_check"
      : item?.status === "no_obvious_issue" ? "no_obvious_issue" : null;
    if (!Number.isInteger(questionIndex) || questionIndex < 0 || questionIndex >= questionCount || !status || seen.has(questionIndex)) return [];
    seen.add(questionIndex);
    return [{ questionIndex, status, note: String(item?.note || "").slice(0, 240) }];
  });
}

export function attachQuestionReviews<T extends { questions?: any[] }>(
  quiz: T,
  reviews: QuestionReview[],
  reviewer: string,
): T {
  if (!Array.isArray(quiz?.questions) || !reviews.length) return quiz;
  const byIndex = new Map(reviews.map((review) => [review.questionIndex, review]));
  return {
    ...quiz,
    questions: quiz.questions.map((question, index) => {
      const review = byIndex.get(index);
      return review ? { ...question, aiReview: { ...review, reviewer } } : question;
    }),
  };
}