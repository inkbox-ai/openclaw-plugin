import { modelRefusalReason, modelRefusalReply } from "@inkbox/sdk";

export type ModelFailureCode = "model_quota_exceeded" | "model_auth_failed" | "model_unavailable";

/** What a correspondent receives instead of the provider's refusal text. */
export const MODEL_FAILURE_REPLY = "Sorry, I hit an error while working on that and had to stop. Try sending it again.";

/** The Inkbox reply for an account refusal named in any of the texts, else the generic apology. Never the texts themselves. */
export function modelFailureReply(...texts: (string | undefined)[]): string {
  for (const text of texts) {
    const reply = text ? modelRefusalReply(text) : null;
    if (reply) return reply;
  }
  return MODEL_FAILURE_REPLY;
}

export const MODEL_FAILURE_CODES: readonly ModelFailureCode[] = ["model_quota_exceeded", "model_auth_failed", "model_unavailable"];

const QUOTA = /insufficient[_ ]quota|usage[_ ]?limit[_ ]?exceeded|quota[_ ]exceeded|exceeded your current quota|credit balance is too low|insufficient[_ ](?:balance|credits?|funds)|run out of credits|billing[_ ](?:error|details)|spending limit|payment[_ ]required/i;
const AUTH = /invalid[_ ]api[_ ]key|incorrect api key|authentication[_ ](?:error|failed)|permission[_ ]error|unauthori[sz]ed|model[_ ]not[_ ]found|does not have access to (?:the )?model|invalid[_ ]credential|missing[_ ]credential/i;
const UNAVAILABLE = /rate[_ ]limit|overloaded|at capacity|temporarily unavailable|service unavailable|internal server error|bad gateway|gateway timeout|econnreset|econnrefused|etimedout|socket hang up|connection (?:reset|refused|error)|network connection/i;
const STATUS = /(?:^|\bHTTP\s+)([1-5]\d\d)\b/i;

/**
 * Maps the error text a native run ended with to a failure code. Anything not
 * clearly a quota, credential or provider-availability failure stays unclassified.
 */
export function classifyModelFailure(error: string | undefined): ModelFailureCode | undefined {
  if (!error) return undefined;
  const refused = modelRefusalReason(error);
  if (refused === "customer_model_key_rejected") return "model_auth_failed";
  // Every other refusal is an account limit that retrying will not clear.
  if (refused) return "model_quota_exceeded";
  if (/\binvalid[_ ]encrypted[_ ]content\b/i.test(error)) return "model_unavailable";
  const status = Number(STATUS.exec(error.trim())?.[1]);
  if (status === 402 || QUOTA.test(error)) return "model_quota_exceeded";
  if (status === 401 || status === 403 || AUTH.test(error)) return "model_auth_failed";
  if (status === 429 || (status >= 500 && status < 600) || UNAVAILABLE.test(error)) return "model_unavailable";
  return undefined;
}
