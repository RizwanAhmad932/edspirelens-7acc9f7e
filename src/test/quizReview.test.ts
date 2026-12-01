import { describe, expect, it } from "vitest";
import { attachQuestionReviews, parseQuestionReviews } from "../../supabase/functions/_shared/quizReview";

describe("independent quiz review parsing", () => {
  it("keeps valid indexed checks and rejects invalid or duplicate indices", () => {
    const reviews = parseQuestionReviews(JSON.stringify({ reviews: [
      { questionIndex: 0, status: "needs_check", note: "Check the unit conversion." },
      { questionIndex: 0, status: "no_obvious_issue", note: "duplicate" },
      { questionIndex: 9, status: "needs_check", note: "outside batch" },
      { questionIndex: 1, status: "unknown", note: "invalid status" },
      { questionIndex: 1, status: "no_obvious_issue", note: "No clear issue found." },
    ] }), 2);

    expect(reviews).toEqual([
      { questionIndex: 0, status: "needs_check", note: "Check the unit conversion." },
      { questionIndex: 1, status: "no_obvious_issue", note: "No clear issue found." },
    ]);
  });

  it("attaches second-opinion notes without changing the original answer confidence", () => {
    const quiz = { questions: [
      { question: "What is 2 + 2?", correctIndex: 0, confidence: 83 },
      { question: "Unreviewed", correctIndex: 1, confidence: 71 },
    ] };
    const result = attachQuestionReviews(quiz, [
      { questionIndex: 0, status: "no_obvious_issue", note: "No clear issue found." },
    ], "groq");

    expect(result.questions[0]).toMatchObject({ confidence: 83, aiReview: { status: "no_obvious_issue", reviewer: "groq" } });
    expect(result.questions[1]).toEqual(quiz.questions[1]);
  });
});