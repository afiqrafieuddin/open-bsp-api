// Vendored copy of wa-saas/commerce-ui/src/ai-guardrails.ts (the tested
// source of truth — keep behavior in sync when editing either).
//
// AI answering guardrails (PROJECT-SCOPE.md §7), deterministic layer.
// The LLM proposes; these rules decide. The AI may auto-answer only simple
// questions backed by an approved source at sufficient confidence — it never
// confirms payments, promises discounts/timelines, or handles complaints,
// payment disputes, legal matters or human-requests. Everything else
// escalates to staff with the reason attached.

export type AiIntent =
  | "faq"
  | "price"
  | "stock"
  | "booking"
  | "order"
  | "complaint"
  | "payment"
  | "human_request"
  | "other";

export type AiAction =
  | "answer"
  | "set_price"
  | "confirm_payment"
  | "promise_discount"
  | "promise_timeline";

/** Below this confidence the AI drafts for staff instead of answering. */
export const MIN_AUTO_CONFIDENCE = 0.7;

/** Actions the AI must never take on its own, source or not (§7). */
export const NEVER_AUTO_ACTIONS: readonly AiAction[] = [
  "confirm_payment",
  "promise_discount",
  "promise_timeline",
];

function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[a-z']+/g) ?? [];
}

// ── Language detection (customer's language wins; BM is the local default) ──

const MS_WORDS: ReadonlySet<string> = new Set([
  "ada",
  "berapa",
  "harga",
  "saya",
  "kami",
  "boleh",
  "lagi",
  "untuk",
  "dengan",
  "nak",
  "mau",
  "sudah",
  "tidak",
  "ini",
  "ni",
  "itu",
  "tu",
  "ka",
  "kan",
  "pun",
  "sangat",
  "terima",
  "kasih",
  "selamat",
  "bila",
  "mana",
  "apa",
  "kenapa",
  "bagaimana",
  "betul",
  "jual",
  "kedai",
  "buka",
  "tutup",
  "nanti",
  "esok",
  "jam",
]);

const EN_WORDS: ReadonlySet<string> = new Set([
  "the",
  "is",
  "are",
  "how",
  "much",
  "price",
  "available",
  "do",
  "you",
  "i",
  "want",
  "please",
  "thank",
  "thanks",
  "open",
  "closed",
  "when",
  "where",
  "what",
  "can",
  "have",
  "any",
  "more",
  "this",
  "that",
  "your",
  "we",
  "our",
]);

export type DetectedLanguage = "ms" | "en" | "mixed";

/**
 * Heuristic BM/EN/mixed detection for Manglish customer messages.
 * 'mixed' when both sides score and the weaker is at least 30% of the stronger.
 */
export function detectLanguage(text: string): DetectedLanguage {
  const tokens = tokenize(text);
  let ms = 0;
  let en = 0;
  for (const token of tokens) {
    if (MS_WORDS.has(token)) ms += 1;
    else if (EN_WORDS.has(token)) en += 1;
  }
  if (ms === 0 && en === 0) return "ms";
  if (ms > 0 && en > 0 && Math.min(ms, en) / Math.max(ms, en) >= 0.3) {
    return "mixed";
  }
  return ms > en ? "ms" : "en";
}

// ── Escalation triggers in the customer's own words (BM + EN) ───────────────

export type EscalationReason =
  | "human_request"
  | "complaint"
  | "payment_dispute"
  | "legal"
  | "frustration";

const HUMAN_WORDS = ["agent", "manusia", "admin", "staff", "seller"];
const COMPLAINT_WORDS = [
  "complaint",
  "complain",
  "aduan",
  "kecewa",
  "marah",
  "teruk",
  "buruk",
  "masalah",
  "problem",
  "lambat",
  "tipu",
  "scam",
];
const PAYMENT_PHRASES = [
  "refund",
  "chargeback",
  "double charge",
  "salah bayar",
  "wang balik",
];
const LEGAL_WORDS = [
  "lawyer",
  "peguam",
  "mahkamah",
  "court",
  "polis",
  "police",
  "saman",
];

export interface EscalationTriggers {
  escalate: boolean;
  reasons: EscalationReason[];
}

export function detectEscalationTriggers(text: string): EscalationTriggers {
  const tokens = tokenize(text);
  const joined = ` ${tokens.join(" ")} `;
  const reasons: EscalationReason[] = [];
  const hasWord = (words: readonly string[]) =>
    words.some((w) => tokens.includes(w));

  if (hasWord(HUMAN_WORDS)) reasons.push("human_request");
  if (hasWord(COMPLAINT_WORDS)) reasons.push("complaint");
  if (PAYMENT_PHRASES.some((p) => joined.includes(p))) {
    reasons.push("payment_dispute");
  }
  if (hasWord(LEGAL_WORDS)) reasons.push("legal");
  if (/[!?]{3,}/.test(text)) reasons.push("frustration");

  return { escalate: reasons.length > 0, reasons };
}

// ── The guard itself ─────────────────────────────────────────────────────────

export interface AiGuardInput {
  intent: AiIntent;
  action: AiAction;
  /** True only when the answer is backed by approved knowledge / catalogue. */
  hasSource: boolean;
  confidence: number;
}

export interface AiGuardDecision {
  allowed: boolean;
  escalate: boolean;
  /** Stable reason code when not allowed; null when allowed. */
  reason: string | null;
}

// "payment" is deliberately absent: informational payment-method answers
// (how/where to pay, from approved knowledge) may auto-answer when sourced
// and confident. Confirming receipt stays blocked via NEVER_AUTO_ACTIONS,
// and payment disputes still escalate via PAYMENT_PHRASES above.
const ESCALATING_INTENTS: readonly AiIntent[] = [
  "complaint",
  "human_request",
];

export function guardAiReply(input: AiGuardInput): AiGuardDecision {
  if (NEVER_AUTO_ACTIONS.includes(input.action)) {
    return { allowed: false, escalate: true, reason: "action_not_allowed" };
  }
  if (ESCALATING_INTENTS.includes(input.intent)) {
    return { allowed: false, escalate: true, reason: "intent_escalation" };
  }
  if (!input.hasSource) {
    return { allowed: false, escalate: true, reason: "no_source" };
  }
  const confidence = Number.isNaN(input.confidence) ? 0 : input.confidence;
  if (confidence < MIN_AUTO_CONFIDENCE) {
    return { allowed: false, escalate: true, reason: "low_confidence" };
  }
  return { allowed: true, escalate: false, reason: null };
}

export interface AiAnswerDecision {
  /** True when the AI may send its reply itself right now. */
  answer: boolean;
  escalate: boolean;
  reasons: string[];
}

/**
 * Full §7 check for one customer message + proposed AI reply:
 * customer-word triggers first, then the guard rules. Anything not
 * explicitly allowed escalates to a human with reasons attached.
 */
export function shouldAiAnswer(
  text: string,
  input: AiGuardInput,
): AiAnswerDecision {
  const triggers = detectEscalationTriggers(text);
  if (triggers.escalate) {
    return { answer: false, escalate: true, reasons: [...triggers.reasons] };
  }
  const guard = guardAiReply(input);
  if (guard.allowed) return { answer: true, escalate: false, reasons: [] };
  return { answer: false, escalate: true, reasons: [guard.reason ?? "guard"] };
}
