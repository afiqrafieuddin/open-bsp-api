// Vendored copy of wa-saas/commerce-ui/src/chatbot.ts (the tested source
// of truth — keep behavior in sync when editing either). Only the imports
// differ: FlowKind comes from the Flows endpoint's token module, Lang is
// local.
//
// Deterministic auto-replies / chatbot (PROJECT-SCOPE.md §3 #3, §5 journey 1).
// Keyword and button rules answer instantly: greetings/menus, catalogue
// sends, Flow launches (order/booking/quote/feedback) and human escalation.
// Anything the AI guardrails flag (complaints, payment disputes, human
// requests) is escalated instead of auto-answered. Outside Brunei business
// hours the outside-hours reply covers and the chat queues for opening time.

import {
  detectEscalationTriggers,
  detectLanguage,
  type EscalationReason,
} from "./ai-guardrails.ts";
import type { FlowKind } from "../../whatsapp-flows/token.ts";

export type Lang = "en" | "ms";

export type ChatbotAction =
  | { kind: "reply"; textEn: string; textMs: string }
  | { kind: "send_catalogue"; category?: string | null }
  | { kind: "launch_flow"; flow: FlowKind }
  | { kind: "escalate" };

export interface ChatbotRule {
  id: string;
  /** BM/EN keywords or phrases; any one match fires the rule. */
  keywords?: readonly string[];
  /** Exact WhatsApp button/list id; matched before keywords at the same
   * priority. */
  buttonId?: string | null;
  action: ChatbotAction;
  /** Higher fires first; default 0. Button rules win ties over keywords. */
  priority?: number;
  enabled?: boolean; // default true
  onlyWithinHours?: boolean;
  onlyOutsideHours?: boolean;
}

export interface ChatbotMessage {
  text?: string | null;
  buttonId?: string | null;
}

export interface TimeWindow {
  start: string; // 'HH:MM' local (Asia/Brunei) time
  end: string; // exclusive
}

export interface BusinessSchedule {
  /** Keyed by JS weekday (0 = Sunday … 6 = Saturday); missing/null = closed. */
  hoursByWeekday: Readonly<Partial<Record<number, TimeWindow | null>>>;
  /** Friday Jumu'ah break, e.g. { start: '12:00', end: '14:00' }. */
  jummahBreak?: TimeWindow | null;
}

function parseMinutes(time: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time.trim());
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/**
 * True when `date` (in Brunei local time) falls inside opening hours:
 * within that weekday's window and outside the Friday Jumu'ah break.
 */
export function isWithinBusinessHours(
  date: Date,
  schedule: BusinessSchedule,
): boolean {
  const window = schedule.hoursByWeekday[date.getDay()];
  if (!window) return false;
  const open = parseMinutes(window.start);
  const close = parseMinutes(window.end);
  if (open === null || close === null) return false;
  const minutes = date.getHours() * 60 + date.getMinutes();
  if (minutes < open || minutes >= close) return false;
  if (date.getDay() === 5 && schedule.jummahBreak) {
    const breakStart = parseMinutes(schedule.jummahBreak.start);
    const breakEnd = parseMinutes(schedule.jummahBreak.end);
    if (
      breakStart !== null && breakEnd !== null && minutes >= breakStart &&
      minutes < breakEnd
    ) {
      return false;
    }
  }
  return true;
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9']+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function keywordMatches(
  normalizedText: string,
  keywords: readonly string[],
): boolean {
  if (!normalizedText) return false;
  const padded = ` ${normalizedText} `;
  return keywords.some((raw) => {
    const keyword = normalize(raw);
    return keyword.length > 0 && padded.includes(` ${keyword} `);
  });
}

export interface ChatbotContext {
  now?: Date;
  schedule?: BusinessSchedule | null;
  outsideHoursReply?: { en: string; ms: string } | null;
  fallbackReply?: { en: string; ms: string } | null;
}

export interface ChatbotDecision {
  matchedRuleId: string | null;
  action: ChatbotAction | null;
  /** Reply language: customer's, with mixed defaulting to BM. */
  lang: Lang;
  /** Resolved text when the action is a reply; null otherwise. */
  replyText: string | null;
  reason: "matched" | "outside_hours" | "no_match";
  /** Present when an escalation trigger overrode an auto-reply rule. */
  escalationReasons: EscalationReason[];
}

function replyDecision(
  matchedRuleId: string | null,
  action: ChatbotAction | null,
  lang: Lang,
  reason: ChatbotDecision["reason"],
  escalationReasons: EscalationReason[] = [],
): ChatbotDecision {
  const replyText = action?.kind === "reply"
    ? lang === "en"
      ? action.textEn || action.textMs
      : action.textMs || action.textEn
    : null;
  return { matchedRuleId, action, lang, replyText, reason, escalationReasons };
}

/**
 * Evaluate one incoming message against the tenant's rules.
 * Order: escalation triggers (complaint/payment/human) override any
 * auto-answer, then rules by priority (button matches win ties), then the
 * outside-hours reply, then the fallback reply.
 */
export function evaluateChatbot(
  message: ChatbotMessage,
  rules: readonly ChatbotRule[],
  context: ChatbotContext = {},
): ChatbotDecision {
  const text = message.text ?? "";
  const lang: Lang = detectLanguage(text) === "en" ? "en" : "ms";
  const now = context.now ?? new Date();
  const outsideHours = context.schedule
    ? !isWithinBusinessHours(now, context.schedule)
    : false;

  const ordered = rules
    .map((rule, index) => ({ rule, index }))
    .filter(({ rule }) => rule.enabled !== false)
    .filter(({ rule }) => !(rule.onlyWithinHours && outsideHours))
    .filter(({ rule }) => !(rule.onlyOutsideHours && !outsideHours))
    .sort((a, b) => {
      const priorityDiff = (b.rule.priority ?? 0) - (a.rule.priority ?? 0);
      if (priorityDiff !== 0) return priorityDiff;
      const buttonDiff = Number(b.rule.buttonId != null) -
        Number(a.rule.buttonId != null);
      return buttonDiff !== 0 ? buttonDiff : a.index - b.index;
    });

  const normalized = normalize(text);
  for (const { rule } of ordered) {
    const buttonHit = rule.buttonId != null &&
      message.buttonId === rule.buttonId;
    const keywordHit = rule.keywords
      ? keywordMatches(normalized, rule.keywords)
      : false;
    if (!buttonHit && !keywordHit) continue;

    if (rule.action.kind !== "escalate") {
      const triggers = detectEscalationTriggers(text);
      if (triggers.escalate) {
        return replyDecision(
          rule.id,
          { kind: "escalate" },
          lang,
          "matched",
          triggers.reasons,
        );
      }
    }
    return replyDecision(rule.id, rule.action, lang, "matched");
  }

  if (outsideHours && context.outsideHoursReply) {
    return replyDecision(
      null,
      {
        kind: "reply",
        textEn: context.outsideHoursReply.en,
        textMs: context.outsideHoursReply.ms,
      },
      lang,
      "outside_hours",
    );
  }
  if (context.fallbackReply) {
    return replyDecision(
      null,
      {
        kind: "reply",
        textEn: context.fallbackReply.en,
        textMs: context.fallbackReply.ms,
      },
      lang,
      "no_match",
    );
  }
  return replyDecision(
    null,
    null,
    lang,
    outsideHours ? "outside_hours" : "no_match",
  );
}

/**
 * Starter rule set a tenant can edit (PROJECT-SCOPE.md §5 journeys 1, 4, 5).
 * Priorities keep specific intents (Flow launches, escalation) ahead of the
 * greeting menu.
 */
export function defaultChatbotRules(): ChatbotRule[] {
  return [
    {
      id: "human",
      keywords: ["agent", "manusia", "admin", "staff", "seller"],
      action: { kind: "escalate" },
      priority: 100,
    },
    {
      id: "order_flow",
      keywords: ["order", "beli", "nak order", "tempahan"],
      action: { kind: "launch_flow", flow: "order" },
      priority: 80,
    },
    {
      id: "booking_flow",
      keywords: ["booking", "book", "appointment", "janji temu", "slot"],
      action: { kind: "launch_flow", flow: "booking" },
      priority: 80,
    },
    {
      id: "quote_flow",
      keywords: ["quote", "quotation", "sebut harga"],
      action: { kind: "launch_flow", flow: "quote" },
      priority: 80,
    },
    {
      id: "feedback_flow",
      keywords: ["feedback", "maklum balas", "review"],
      action: { kind: "launch_flow", flow: "feedback" },
      priority: 80,
    },
    {
      id: "catalogue",
      keywords: [
        "catalogue",
        "catalog",
        "katalog",
        "produk",
        "senarai harga",
        "price list",
      ],
      action: { kind: "send_catalogue" },
      priority: 50,
    },
    {
      id: "greeting",
      keywords: [
        "assalamualaikum",
        "hello",
        "hi",
        "hai",
        "selamat pagi",
        "selamat petang",
        "selamat malam",
      ],
      action: {
        kind: "reply",
        textMs:
          "Waalaikumsalam! Selamat datang. Boleh saya bantu — tengok katalog, buat tempahan, atau tanya harga?",
        textEn:
          "Hello! Welcome. How can I help — browse the catalogue, place an order, or check a price?",
      },
      priority: 10,
    },
  ];
}

/**
 * Validation error codes for a rule set; empty array means usable.
 * Codes are stable and carry the rule id where one exists.
 */
export function validateChatbotRules(rules: readonly ChatbotRule[]): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const rule of rules) {
    if (!rule.id.trim()) {
      errors.push("rule.id_required");
      continue;
    }
    if (seen.has(rule.id)) errors.push(`rule.id_duplicate:${rule.id}`);
    seen.add(rule.id);
    const hasKeywords = (rule.keywords ?? []).some((k) => k.trim().length > 0);
    if (!hasKeywords && rule.buttonId == null) {
      errors.push(`rule.match_required:${rule.id}`);
    }
    if (
      rule.action.kind === "reply" && !rule.action.textMs.trim() &&
      !rule.action.textEn.trim()
    ) {
      errors.push(`rule.reply_text_required:${rule.id}`);
    }
    if (rule.priority != null && !Number.isFinite(rule.priority)) {
      errors.push(`rule.priority_invalid:${rule.id}`);
    }
  }
  return errors;
}
