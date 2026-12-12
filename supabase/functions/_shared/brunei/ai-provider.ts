// OpenRouter client for the Brunei AI layer (PROJECT-SCOPE.md §7).
// The model only PROPOSES an answer + intent + confidence as JSON; the
// deterministic guardrails in ai-guardrails.ts decide whether it may ever
// be sent. This client never throws: any failure returns null so shadow
// logging (and, later, copilot drafts) can never break the rules engine.

import type { AiAction, AiIntent } from "./ai-guardrails.ts";
import type { CatalogueItem } from "./handler.ts";

export interface AiProposalInput {
  text: string;
  lang: "ms" | "en";
  products: CatalogueItem[];
  knowledgeText: string;
}

export interface AiProposal {
  answer: string;
  intent: AiIntent;
  action: AiAction;
  confidence: number;
  hasSource: boolean;
}

const INTENTS: readonly AiIntent[] = [
  "faq",
  "price",
  "stock",
  "booking",
  "order",
  "complaint",
  "payment",
  "human_request",
  "other",
];

const ACTIONS: readonly AiAction[] = [
  "answer",
  "set_price",
  "confirm_payment",
  "promise_discount",
  "promise_timeline",
];

function catalogueLines(products: CatalogueItem[]): string {
  if (products.length === 0) return "(catalogue is empty)";
  return products
    .slice(0, 15)
    .map((p) =>
      `- ${p.name} — ${p.currency} ${(p.priceCents / 100).toFixed(2)}`
    )
    .join("\n");
}

function parseProposal(content: string): AiProposal | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    const start = content.indexOf("{");
    const end = content.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      parsed = JSON.parse(content.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  const answer = typeof obj.answer === "string" ? obj.answer.trim() : "";
  if (!answer) return null;
  const intent = INTENTS.includes(obj.intent as AiIntent)
    ? (obj.intent as AiIntent)
    : "other";
  const action = ACTIONS.includes(obj.action as AiAction)
    ? (obj.action as AiAction)
    : "answer";
  const rawConfidence = typeof obj.confidence === "number"
    ? obj.confidence
    : 0;
  const clamped = Number.isNaN(rawConfidence) ? 0 : rawConfidence;
  const confidence = Math.min(1, Math.max(0, clamped));
  const hasSource = obj.has_source === true || obj.hasSource === true;
  return { answer, intent, action, confidence, hasSource };
}

export async function proposeAiAnswerOpenRouter(
  fetchFn: typeof fetch,
  opts: {
    apiKey: string;
    model: string;
    input: AiProposalInput;
  },
): Promise<AiProposal | null> {
  const { input } = opts;
  const system = [
    "You are the WhatsApp assistant for a Brunei business.",
    "Reply in the customer's language (Bahasa Melayu, English, or mixed",
    "Malay-English — mirror the customer).",
    "Answer ONLY from the catalogue and business facts below. Never",
    "invent products, prices, stock, or policies, and never quote a",
    "price that is not listed. Never confirm a payment was received,",
    "promise a discount, or promise a delivery/ready time.",
    "If the customer complains, disputes a payment, asks for a human,",
    "or the answer is not in the sources, do not answer: set intent",
    "and action accordingly and confidence below 0.7.",
    'Return ONLY a JSON object: {"answer": "<proposed short WhatsApp',
    'reply>", "intent": "faq|price|stock|booking|order|complaint|',
    'payment|human_request|other", "action": "answer|set_price|',
    'confirm_payment|promise_discount|promise_timeline",',
    '"confidence": <0.0-1.0>, "has_source": <true|false>}.',
    "confidence = how sure you are the proposed answer is correct AND",
    "backed by the sources below.",
    "",
    "Catalogue:",
    catalogueLines(input.products),
    "",
    "Business facts:",
    input.knowledgeText.trim() || "(none provided)",
  ].join("\n");

  try {
    const res = await fetchFn(
      "https://openrouter.ai/api/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${opts.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: opts.model,
          temperature: 0.2,
          messages: [
            { role: "system", content: system },
            {
              role: "user",
              content: `Customer message: ${input.text}`,
            },
          ],
        }),
      },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      choices?: { message?: { content?: unknown } }[];
    };
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== "string") return null;
    return parseProposal(content);
  } catch {
    return null;
  }
}
