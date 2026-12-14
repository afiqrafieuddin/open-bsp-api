// Brunei chatbot glue for the WhatsApp webhook (PROJECT-SCOPE.md §3 #3,
// §7). Decision layer only: the webhook passes each new customer message
// in and executes the effects through injected deps (DB inserts). Sending
// is OpenBSP's own path — inserted outgoing `messages` rows (sender null)
// are dispatched by whatsapp-dispatcher like any staff reply.
//
// Effects by chatbot action:
//   reply         -> outgoing text message (+ ai_interactions log)
//   send_catalogue-> outgoing text built from the tenant `products` table
//   launch_flow   -> outgoing interactive Flow message with a signed
//                    flow_token (falls back to a text reply when the Flow
//                    id / token secret isn't configured for this tenant)
//   escalate      -> no customer message; assignment_events audit row
//                    (chat waits in the unassigned pool) + ai log
// Every handled message is logged to ai_interactions (§7 audit trail).

import {
  detectLanguage,
  shouldAiAnswer,
  type AiIntent,
} from "./ai-guardrails.ts";
import type { AiProposal, AiProposalInput } from "./ai-provider.ts";
import {
  defaultChatbotRules,
  evaluateChatbot,
  type BusinessSchedule,
  type ChatbotDecision,
  type Lang,
} from "./chatbot.ts";
import {
  signFlowToken,
  type FlowKind,
} from "../../whatsapp-flows/token.ts";

export interface BruneiInbound {
  organizationId: string;
  organizationAddress: string;
  service: string;
  /** The customer's address (conversation peer). */
  peerAddress: string;
  /** Meta message id (external_id) — the idempotency key for replies. */
  externalId: string;
  text: string | null;
  buttonId: string | null;
  conversationId: string | null;
  /** Inbound media kind ("image" | "video" | ...) when the message carried
   * media; `text` then holds the media caption (may be null). */
  mediaKind?: string | null;
  /** Internal messages.id of the inbound row (payment-proof pointer). */
  messageId?: string | null;
}

export interface CatalogueItem {
  name: string;
  nameMs: string | null;
  priceCents: number;
  currency: string;
}

export type BruneiRow = Record<string, unknown>;

/** Minimal order shape the payment-proof branch needs. */
export interface ProofOrder {
  id: string;
  reference: string;
  paymentStatus: string;
}

export interface BruneiDeps {
  findConversationId(
    organizationId: string,
    organizationAddress: string,
    peerAddress: string,
    service: string,
  ): Promise<string | null>;
  /** True when a chatbot reply already answers this inbound message. */
  hasChatbotReply(
    organizationId: string,
    externalId: string,
  ): Promise<boolean>;
  insertMessage(row: BruneiRow): Promise<void>;
  insertAiInteraction(row: BruneiRow): Promise<void>;
  insertAssignmentEvent(row: BruneiRow): Promise<void>;
  listProducts(organizationId: string): Promise<CatalogueItem[]>;
  /** Payment proof (§3 #6): find the order an image proof belongs to —
   * by caption reference when given, else the customer's most recent open
   * unpaid order. Absent deps = image messages fall through to rules. */
  findOrderForProof?(
    organizationId: string,
    peerAddress: string,
    reference: string | null,
  ): Promise<ProofOrder | null>;
  /** unpaid/proof_rejected -> awaiting_proof; false when already moved. */
  markProofReceived?(
    orderId: string,
    messageId: string,
  ): Promise<boolean>;
  insertOrderEvent?(row: BruneiRow): Promise<void>;
  /** Optional LLM proposal source (shadow mode); absent = rules only. */
  proposeAiAnswer?(
    input: AiProposalInput,
  ): Promise<AiProposal | null>;
}

export interface BruneiConfig {
  /** Published Flow ids per kind (tenant WABA). Missing = text fallback. */
  flowIds: Partial<Record<FlowKind, string>>;
  /** WHATSAPP_FLOW_TOKEN_SECRET; null disables Flow launches. */
  flowTokenSecret: string | null;
  schedule: BusinessSchedule | null;
  outsideHoursReply: { en: string; ms: string };
  fallbackReply: { en: string; ms: string };
  catalogueEmptyReply: { en: string; ms: string };
  flowUnavailableReply: { en: string; ms: string };
  /** Payment-proof replies (§3 #6); `{reference}` is filled in. */
  proofReceivedReply: { en: string; ms: string };
  proofAlreadyReceivedReply: { en: string; ms: string };
  proofAlreadyConfirmedReply: { en: string; ms: string };
  proofUnmatchedReply: { en: string; ms: string };
  /** "off" = rules only. "shadow" = log proposals, never send. "auto" =
   * send a guardrail-allowed proposal instead of a rules text reply. */
  aiMode: "off" | "shadow" | "auto";
  /** Approved tenant facts handed to the model as source material. */
  aiKnowledgeText: string;
}

/** Default tenant schedule (Asia/Brunei): Mon–Fri 09:00–17:00 with the
 * Friday Jumu'ah break 12:00–14:00; weekends closed. Tenant-configurable
 * later (government Fri–Sat weekend differs). */
export function defaultBruneiSchedule(): BusinessSchedule {
  const weekday = { start: "09:00", end: "17:00" };
  return {
    hoursByWeekday: { 1: weekday, 2: weekday, 3: weekday, 4: weekday, 5: weekday },
    jummahBreak: { start: "12:00", end: "14:00" },
  };
}

export function sandboxBruneiConfig(
  overrides: Partial<BruneiConfig> = {},
): BruneiConfig {
  return {
    flowIds: {},
    flowTokenSecret: null,
    schedule: defaultBruneiSchedule(),
    outsideHoursReply: {
      en: "Thanks for your message! We are closed right now and will reply " +
        "when we open. For urgent matters, please call us.",
      ms: "Terima kasih atas mesej anda! Kami tutup sekarang dan akan " +
        "membalas apabila dibuka. Untuk perkara mendesak, sila hubungi kami.",
    },
    fallbackReply: {
      en: "Thanks for your message — our team will get back to you shortly. " +
        "You can also type 'order', 'booking', 'quote' or 'catalogue'.",
      ms: "Terima kasih atas mesej anda — pasukan kami akan membalas " +
        "sekejap lagi. Anda juga boleh taip 'order', 'booking', 'quote' " +
        "atau 'katalog'.",
    },
    catalogueEmptyReply: {
      en: "Our catalogue is being updated. Please tell us what you are " +
        "looking for and we will check.",
      ms: "Katalog kami sedang dikemas kini. Sila beritahu apa yang " +
        "anda cari dan kami akan semak.",
    },
    flowUnavailableReply: {
      en: "Our online form isn't available just yet — please type your " +
        "details here and our team will help you right away.",
      ms: "Borang dalam talian kami belum tersedia — sila taip butiran " +
        "anda di sini dan pasukan kami akan membantu anda.",
    },
    proofReceivedReply: {
      en: "Thank you! Your payment proof for order {reference} has been " +
        "received. Our team will verify it shortly.",
      ms: "Terima kasih! Bukti bayaran untuk pesanan {reference} telah " +
        "diterima. Pasukan kami akan menyemak dan mengesahkannya tidak lama lagi.",
    },
    proofAlreadyReceivedReply: {
      en: "Thank you — we have already received your payment proof for " +
        "order {reference} and are checking it.",
      ms: "Terima kasih — bukti bayaran anda untuk pesanan {reference} " +
        "telah pun kami terima dan sedang disemak.",
    },
    proofAlreadyConfirmedReply: {
      en: "Thank you — payment for order {reference} is already confirmed.",
      ms: "Terima kasih — bayaran untuk pesanan {reference} telah pun disahkan.",
    },
    proofUnmatchedReply: {
      en: "Thank you for the image. To match your payment, please reply " +
        "with your order number (for example BN-202612-0001).",
      ms: "Terima kasih atas gambar tersebut. Untuk memadankan bayaran " +
        "anda, sila balas dengan nombor pesanan anda (contoh: BN-202612-0001).",
    },
    aiMode: "off",
    aiKnowledgeText: "",
    ...overrides,
  };
}

export interface BruneiResult {
  handled: boolean;
  action: string | null;
  reason: string;
  lang: Lang;
}

const FLOW_COPY: Record<FlowKind, { en: string; ms: string }> = {
  order: {
    ms: "Tekan di bawah untuk buat pesanan anda.",
    en: "Tap below to place your order.",
  },
  booking: {
    ms: "Tekan di bawah untuk membuat tempahan anda.",
    en: "Tap below to make your booking.",
  },
  quote: {
    ms: "Tekan di bawah untuk meminta sebut harga.",
    en: "Tap below to request a quote.",
  },
  feedback: {
    ms: "Tekan di bawah untuk memberi maklum balas.",
    en: "Tap below to leave feedback.",
  },
};

const FLOW_CTA: Record<FlowKind, { ms: string; en: string }> = {
  order: { ms: "Buat pesanan", en: "Place order" },
  booking: { ms: "Buat tempahan", en: "Book now" },
  quote: { ms: "Minta sebut harga", en: "Request quote" },
  feedback: { ms: "Beri maklum balas", en: "Leave feedback" },
};

// First-screen data the Flow JSON cannot hold statically (option lists for
// data-source components), supplied via flow_action_payload so opening the
// Flow needs no endpoint INIT round-trip. Keep in sync with
// commerce/flows/scripts/send-flow.mjs FLOW_INIT_DATA.
const FLOW_INIT_DATA: Partial<Record<FlowKind, Record<string, unknown>>> = {
  order: {
    fulfilment_options: [
      { id: "pickup", title: "Ambil sendiri / Pickup" },
      { id: "delivery", title: "Penghantaran / Delivery" },
    ],
  },
  // booking has no data-source components, so it needs no init data.
  quote: {
    preferred_contact_options: [
      { id: "whatsapp", title: "WhatsApp" },
      { id: "call", title: "Panggilan / Call" },
    ],
  },
  feedback: {
    rating_options: [
      { id: "5", title: "5 — Sangat puas / Great" },
      { id: "4", title: "4 — Puas / Good" },
      { id: "3", title: "3 — Biasa / Average" },
      { id: "2", title: "2 — Kurang puas / Poor" },
      { id: "1", title: "1 — Kecewa / Very poor" },
    ],
    follow_up_options: [
      { id: "yes", title: "Ya / Yes" },
      { id: "no", title: "Tidak / No" },
    ],
  },
};

function pick(copy: { en: string; ms: string }, lang: Lang): string {
  return lang === "en" ? copy.en : copy.ms;
}

/** Order reference in a proof caption, e.g. "BN-TEST-001", "BN-202612-0001".
 * First hyphenated token containing a digit, upper-cased for lookup. */
function extractReference(caption: string): string | null {
  const candidates = caption.match(/\b[A-Za-z]{2,}(?:-[A-Za-z0-9]+)+\b/g) ??
    [];
  for (const candidate of candidates) {
    if (/\d/.test(candidate)) return candidate.toUpperCase();
  }
  return null;
}

function fillReference(template: string, reference: string): string {
  return template.replace("{reference}", reference);
}

function formatPrice(item: CatalogueItem): string {
  return `${item.currency} ${(item.priceCents / 100).toFixed(2)}`;
}

function catalogueText(items: CatalogueItem[], lang: Lang): string {
  const header = lang === "en" ? "Our catalogue:" : "Katalog kami:";
  const lines = items.slice(0, 15).map((item) => {
    const name = lang === "ms" && item.nameMs ? item.nameMs : item.name;
    return `• ${name} — ${formatPrice(item)}`;
  });
  return [header, ...lines].join("\n");
}

function intentForRule(ruleId: string | null): AiIntent {
  switch (ruleId) {
    case "order_flow":
      return "order";
    case "booking_flow":
      return "booking";
    case "catalogue":
      return "price";
    case "human":
      return "human_request";
    default:
      return "other";
  }
}

function intentForEscalation(reasons: readonly string[]): AiIntent {
  if (reasons.includes("payment_dispute")) return "payment";
  if (reasons.includes("complaint")) return "complaint";
  if (reasons.includes("human_request")) return "human_request";
  return "other";
}

function intentForFlow(kind: FlowKind): AiIntent {
  if (kind === "order") return "order";
  if (kind === "booking") return "booking";
  return "other";
}

export async function handleBruneiChatbot(
  input: BruneiInbound,
  deps: BruneiDeps,
  config: BruneiConfig,
  now: Date = new Date(),
): Promise<BruneiResult> {
  const text = input.text ?? "";
  const isImageProof = input.mediaKind === "image" &&
    !!deps.findOrderForProof && !!deps.markProofReceived;
  if (!text && !input.buttonId && !isImageProof) {
    return { handled: false, action: null, reason: "empty", lang: "ms" };
  }
  if (await deps.hasChatbotReply(input.organizationId, input.externalId)) {
    return { handled: false, action: null, reason: "duplicate", lang: "ms" };
  }

  // Payment proof (§3 #6): an image is a bank-transfer screenshot until
  // staff say otherwise. Match by caption reference, else the customer's
  // most recent open unpaid order; mark awaiting_proof for staff to verify
  // in the Orders UI. Never auto-confirms payment. Runs regardless of
  // business hours — a proof arriving at night still gets its receipt.
  if (isImageProof) {
    const proofLang: Lang = text && detectLanguage(text) === "en"
      ? "en"
      : "ms";
    const proofConversationId = input.conversationId ??
      await deps.findConversationId(
        input.organizationId,
        input.organizationAddress,
        input.peerAddress,
        input.service,
      );
    const sendProofText = async (body: string) => {
      await deps.insertMessage({
        id: crypto.randomUUID(),
        organization_id: input.organizationId,
        conversation_id: proofConversationId ?? undefined,
        service: input.service,
        organization_address: input.organizationAddress,
        conversation_address: input.peerAddress,
        sender_address: null,
        content: {
          version: "1",
          type: "text",
          kind: "text",
          text: body,
          re_message_id: input.externalId,
        },
        agent_id: null,
      });
    };
    const logProof = async (body: string | null, escalated: boolean) => {
      await deps.insertAiInteraction({
        organization_id: input.organizationId,
        conversation_id: proofConversationId,
        contact_address: input.peerAddress,
        intent: "payment",
        action: escalated ? null : "answer",
        question: text || null,
        answer: body,
        sources: [],
        confidence: null,
        language: proofLang,
        escalated,
        escalation_reasons: escalated ? ["proof_unmatched"] : [],
        ai_cost_cents: null,
      });
    };

    const reference = text ? extractReference(text) : null;
    const order = await deps.findOrderForProof!(
      input.organizationId,
      input.peerAddress,
      reference,
    );

    if (!order) {
      const body = pick(config.proofUnmatchedReply, proofLang);
      await sendProofText(body);
      await logProof(body, true);
      if (proofConversationId) {
        await deps.insertAssignmentEvent({
          organization_id: input.organizationId,
          conversation_id: proofConversationId,
          actor: "system",
          event: "unassigned",
          note: "payment proof unmatched" +
            (reference ? ` (caption ref ${reference})` : ""),
        });
      }
      return {
        handled: true,
        action: "payment_proof_unmatched",
        reason: "proof_unmatched",
        lang: proofLang,
      };
    }

    if (order.paymentStatus === "awaiting_proof") {
      const body = fillReference(
        pick(config.proofAlreadyReceivedReply, proofLang),
        order.reference,
      );
      await sendProofText(body);
      await logProof(body, false);
      return {
        handled: true,
        action: "payment_proof_duplicate",
        reason: "proof_already_received",
        lang: proofLang,
      };
    }

    if (order.paymentStatus !== "unpaid" &&
      order.paymentStatus !== "proof_rejected") {
      const body = fillReference(
        pick(config.proofAlreadyConfirmedReply, proofLang),
        order.reference,
      );
      await sendProofText(body);
      await logProof(body, false);
      return {
        handled: true,
        action: "payment_proof_duplicate",
        reason: "proof_already_confirmed",
        lang: proofLang,
      };
    }

    const marked = await deps.markProofReceived!(
      order.id,
      input.messageId ?? input.externalId,
    );
    if (!marked) {
      // Lost a race: another proof marked this order first.
      const body = fillReference(
        pick(config.proofAlreadyReceivedReply, proofLang),
        order.reference,
      );
      await sendProofText(body);
      await logProof(body, false);
      return {
        handled: true,
        action: "payment_proof_duplicate",
        reason: "proof_already_received",
        lang: proofLang,
      };
    }
    if (deps.insertOrderEvent) {
      await deps.insertOrderEvent({
        organization_id: input.organizationId,
        order_id: order.id,
        actor: "customer",
        event: "payment_proof_received",
        from_payment_status: order.paymentStatus,
        to_payment_status: "awaiting_proof",
        note: text || null,
      });
    }
    const body = fillReference(
      pick(config.proofReceivedReply, proofLang),
      order.reference,
    );
    await sendProofText(body);
    await logProof(body, false);
    return {
      handled: true,
      action: "payment_proof",
      reason: "proof_matched",
      lang: proofLang,
    };
  }

  const decision: ChatbotDecision = evaluateChatbot(
    { text, buttonId: input.buttonId },
    defaultChatbotRules(),
    {
      now,
      schedule: config.schedule,
      outsideHoursReply: config.outsideHoursReply,
      fallbackReply: config.fallbackReply,
    },
  );
  const lang = decision.lang;

  const conversationId = input.conversationId ??
    await deps.findConversationId(
      input.organizationId,
      input.organizationAddress,
      input.peerAddress,
      input.service,
    );

  const logInteraction = async (fields: {
    intent: AiIntent;
    sentText: string | null;
    escalated: boolean;
  }) => {
    await deps.insertAiInteraction({
      organization_id: input.organizationId,
      conversation_id: conversationId,
      contact_address: input.peerAddress,
      intent: fields.intent,
      action: fields.escalated ? null : "answer",
      question: text || null,
      answer: fields.sentText,
      sources: [],
      confidence: null,
      language: lang,
      escalated: fields.escalated,
      escalation_reasons: decision.escalationReasons,
      ai_cost_cents: null,
    });
  };

  const sendText = async (body: string) => {
    await deps.insertMessage({
      id: crypto.randomUUID(),
      organization_id: input.organizationId,
      conversation_id: conversationId ?? undefined,
      service: input.service,
      organization_address: input.organizationAddress,
      conversation_address: input.peerAddress,
      sender_address: null,
      content: {
        version: "1",
        type: "text",
        kind: "text",
        text: body,
        re_message_id: input.externalId,
      },
      agent_id: null,
    });
  };

  // AI layer: prepare the LLM proposal once (shadow/auto), judged by the
  // §7 guardrails. Shadow never sends it; auto may send it in place of a
  // rules text reply (reply/send_catalogue only — escalations, Flow
  // launches and the after-hours notice always stand) when the guard
  // allows. Failures yield null: AI must never break the rules outcome.
  const preparedAi = (async () => {
    if (config.aiMode === "off" || !deps.proposeAiAnswer || !text) {
      return null;
    }
    try {
      const products = await deps.listProducts(input.organizationId);
      const proposal = await deps.proposeAiAnswer({
        text,
        lang,
        products,
        knowledgeText: config.aiKnowledgeText,
      });
      if (!proposal) return null;
      const guard = shouldAiAnswer(text, {
        intent: proposal.intent,
        action: proposal.action,
        hasSource: proposal.hasSource,
        confidence: proposal.confidence,
      });
      const sources: string[] = [];
      if (proposal.hasSource && products.length > 0) {
        sources.push("catalogue");
      }
      if (proposal.hasSource && config.aiKnowledgeText.trim()) {
        sources.push("knowledge");
      }
      return { proposal, answer: guard.answer, reasons: guard.reasons, sources };
    } catch {
      return null;
    }
  })();

  const ai = await preparedAi;
  const aiSendText =
    config.aiMode === "auto" && ai?.answer &&
      decision.reason !== "outside_hours" &&
      (decision.action?.kind === "reply" ||
        decision.action?.kind === "send_catalogue")
      ? ai.proposal.answer
      : null;

  const logAiProposal = async () => {
    if (!ai) return;
    try {
      await deps.insertAiInteraction({
        organization_id: input.organizationId,
        conversation_id: conversationId,
        contact_address: input.peerAddress,
        intent: ai.proposal.intent,
        action: ai.proposal.action,
        question: text,
        answer: ai.proposal.answer,
        sources: ai.sources,
        confidence: ai.proposal.confidence,
        language: lang,
        escalated: !ai.answer,
        escalation_reasons: ai.reasons,
        ai_cost_cents: null,
      });
    } catch {
      // Logging only — the customer already got the outcome.
    }
  };

  const action = decision.action;
  if (action === null) {
    await logInteraction({ intent: "other", sentText: null, escalated: false });
    await logAiProposal();
    return { handled: false, action: null, reason: decision.reason, lang };
  }

  if (action.kind === "escalate") {
    if (conversationId) {
      await deps.insertAssignmentEvent({
        organization_id: input.organizationId,
        conversation_id: conversationId,
        actor: "system",
        event: "unassigned",
        note: "chatbot escalation: " +
          (decision.escalationReasons.join(", ") || "human rule"),
      });
    }
    await logInteraction({
      // Trigger overrides carry reasons; a directly-matched escalate rule
      // (e.g. "human") has none — take the intent from the rule instead.
      intent: decision.escalationReasons.length > 0
        ? intentForEscalation(decision.escalationReasons)
        : intentForRule(decision.matchedRuleId),
      sentText: null,
      escalated: true,
    });
    await logAiProposal();
    return { handled: true, action: "escalate", reason: decision.reason, lang };
  }

  if (action.kind === "reply") {
    const body = aiSendText ?? decision.replyText ?? "";
    await sendText(body);
    await logInteraction({
      intent: intentForRule(decision.matchedRuleId),
      sentText: body,
      escalated: false,
    });
    await logAiProposal();
    return { handled: true, action: "reply", reason: decision.reason, lang };
  }

  if (action.kind === "send_catalogue") {
    const items = await deps.listProducts(input.organizationId);
    const body = aiSendText ??
      (items.length > 0
        ? catalogueText(items, lang)
        : pick(config.catalogueEmptyReply, lang));
    await sendText(body);
    await logInteraction({ intent: "price", sentText: body, escalated: false });
    await logAiProposal();
    return {
      handled: true,
      action: "send_catalogue",
      reason: decision.reason,
      lang,
    };
  }

  // launch_flow
  const kind = action.flow;
  const flowId = config.flowIds[kind];
  const secret = config.flowTokenSecret;
  if (!flowId || !secret) {
    const body = pick(config.flowUnavailableReply, lang);
    await sendText(body);
    await logInteraction({
      intent: intentForFlow(kind),
      sentText: body,
      escalated: false,
    });
    await logAiProposal();
    return {
      handled: true,
      action: "launch_flow_unavailable",
      reason: decision.reason,
      lang,
    };
  }

  const flowToken = await signFlowToken(
    {
      org: input.organizationId,
      conv: conversationId,
      contact: input.peerAddress,
      kind,
      lang,
    },
    secret,
  );
  const bodyText = pick(FLOW_COPY[kind], lang);
  await deps.insertMessage({
    id: crypto.randomUUID(),
    organization_id: input.organizationId,
    conversation_id: conversationId ?? undefined,
    service: input.service,
    organization_address: input.organizationAddress,
    conversation_address: input.peerAddress,
    sender_address: null,
    content: {
      version: "1",
      type: "data",
      kind: "interactive",
      re_message_id: input.externalId,
      data: {
        type: "flow",
        body: { text: bodyText },
        action: {
          name: "flow",
          parameters: {
            flow_id: flowId,
            flow_token: flowToken,
            flow_cta: FLOW_CTA[kind][lang],
            mode: "published",
            ...(FLOW_INIT_DATA[kind]
              ? { flow_action_payload: { data: FLOW_INIT_DATA[kind] } }
              : {}),
          },
        },
      },
    },
    agent_id: null,
  });
  await logInteraction({
    intent: intentForFlow(kind),
    sentText: bodyText,
    escalated: false,
  });
  await logAiProposal();
  return {
    handled: true,
    action: "launch_flow",
    reason: decision.reason,
    lang,
  };
}
