import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { authenticatedTrpcCall } from "../utils/authenticated-fetch.js";
import { asAppContext } from "../types/request-context.js";
import { looseNumber } from "./zod-loose.js";

// ──────────────────────────────────────────────────────────────────────────────
// Project driver: chat tools (exponential ADR-0095)
//
// The Assistant's project check asks the DRI numbered questions (Q14). They
// show in the Daily summary, Waiting on me, or their own message. When the
// DRI answers in chat ("Q14 yes"), this tool applies the answer through
// `projectDriver.answerQuestion`, called as the user like every chat tool
// (ADR-0016). Chat agents only: a run never answers its own questions.
// ──────────────────────────────────────────────────────────────────────────────

export const answerDriverQuestionTool = createTool({
  id: "answer-driver-question",
  description:
    "Apply the user's answer to a question their Assistant asked while driving a project. The questions carry a label like Q14 (in the Daily summary, Waiting on me, or the Assistant's own message). Use it when the user replies to one, e.g. \"Q14 yes\", \"Q3: use the March date\" or \"park Q7\": pass the number (14) and the answer in the user's words. An answer that starts with \"park\" parks a question that proposed parking. Never invent an answer or a number; if the user's reply does not name a question and more than one is open, ask which one.",
  inputSchema: z.object({
    number: looseNumber(z.number().int().positive()).describe("The question's number: 14 for Q14."),
    answer: z
      .string()
      .min(1)
      .max(4000)
      .describe("The user's answer, in their words (\"yes\", \"park\", or the full reply)."),
  }),
  outputSchema: z.object({
    number: z.number(),
    status: z.string(),
    checkStarted: z.boolean(),
    message: z.string(),
  }),
  async execute(inputData, { requestContext }) {
    const ctx = asAppContext(requestContext);
    const authToken = ctx?.get("authToken");
    if (!authToken) throw new Error("No authentication token available in request context");
    const userId = ctx?.get("userId");
    const sessionId = ctx?.get("whatsappSession");
    console.log(`❓ [answerDriverQuestion] Q${inputData.number}`);
    const { data } = await authenticatedTrpcCall<{ number: number; status: string; checkStarted: boolean }>(
      "projectDriver.answerQuestion",
      { number: inputData.number, answer: inputData.answer },
      { authToken, userId, sessionId },
    );
    const message =
      data.status === "PARKED"
        ? `Q${data.number} is parked.`
        : data.checkStarted
          ? `Q${data.number} is answered. Your Assistant is applying it now.`
          : `Q${data.number} is answered. Your Assistant applies it at its next check.`;
    return { ...data, message };
  },
});
