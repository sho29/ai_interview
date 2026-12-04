// FeedbackWorkflow: grades a finished interview in durable, individually retried steps.
//
//   load transcript -> score answers (LLM, JSON mode) -> write coaching (LLM, JSON mode) -> save report
//
// Each step's result is persisted by Workflows, so a failure in "write coaching" retries only
// that step and never re-runs (or re-bills) the scoring call. Progress is pushed back to the
// user's Durable Object, which relays it to the browser over WebSocket.

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { chatJson } from "./llm";
import {
  COACHING_SCHEMA,
  GRADING_SCHEMA,
  coachingMessages,
  gradingMessages,
  normalizeCoaching,
  normalizeGrading,
} from "./prompts";
import type { Coaching, Grading, Report, TranscriptBundle } from "./types";

export interface FeedbackParams {
  userId: string;
  interviewId: string;
}

const LLM_STEP = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
  timeout: "3 minutes",
} as const;

export class FeedbackWorkflow extends WorkflowEntrypoint<Env, FeedbackParams> {
  async run(event: WorkflowEvent<FeedbackParams>, step: WorkflowStep) {
    const { userId, interviewId } = event.payload;
    const coach = () => this.env.COACH.get(this.env.COACH.idFromName(userId));

    try {
      const bundle = await step.do("load transcript", async () => {
        await coach().setGradingStage(interviewId, "Reading transcript");
        return (await coach().getTranscript(interviewId)) as TranscriptBundle;
      });

      const grading = await step.do("score answers", LLM_STEP, async (): Promise<Grading> => {
        await coach().setGradingStage(interviewId, "Scoring answers");
        const raw = await chatJson(this.env, gradingMessages(bundle), GRADING_SCHEMA, {
          maxTokens: 1800,
        });
        return normalizeGrading(raw);
      });

      const coaching = await step.do("write coaching", LLM_STEP, async (): Promise<Coaching> => {
        await coach().setGradingStage(interviewId, "Writing coaching notes");
        const raw = await chatJson(this.env, coachingMessages(bundle, grading), COACHING_SCHEMA, {
          maxTokens: 1800,
        });
        return normalizeCoaching(raw);
      });

      await step.do("save report", async () => {
        const report: Report = { ...grading, ...coaching, createdAt: Date.now() };
        await coach().saveReport(interviewId, report);
      });

      return { interviewId, overallScore: grading.overallScore };
    } catch (err) {
      // Retries are exhausted: tell the user instead of leaving them on a spinner.
      await step.do("record failure", async () => {
        await coach().markGradingFailed(interviewId, err instanceof Error ? err.message : String(err));
      });
      throw err;
    }
  }
}
