// Flow action handling (INIT / BACK / data_exchange) for the four Brunei
// form drafts in commerce/flows/*.json. Screen ids and data keys must match
// those JSON files. Validation mirrors commerce-ui/src/flows.ts; order
// prices/stock always come from the tenant catalogue (deps), never from
// anything the client sends.

import type { FlowRequestPayload } from "./crypto.ts";
import type { FlowKind, FlowTokenPayload } from "./token.ts";

export type FlowResponse = Record<string, unknown>;

export const SCREEN_BY_KIND: Record<FlowKind, string> = {
  order: "ORDER_FORM",
  booking: "BOOKING_FORM",
  quote: "QUOTE_FORM",
  feedback: "FEEDBACK_FORM",
};

export interface CatalogueProduct {
  id: string;
  sku: string | null;
  name: string;
  price_cents: number;
  active: boolean;
  stock_status: string;
}

export interface FlowSubmissionRow {
  organization_id: string;
  conversation_id: string | null;
  contact_address: string | null;
  kind: FlowKind;
  payload: Record<string, unknown>;
  status: "new";
}

export interface FlowDeps {
  findProductBySku(
    organizationId: string,
    sku: string,
  ): Promise<CatalogueProduct | null>;
  saveSubmission(
    row: FlowSubmissionRow,
  ): Promise<{ submissionId: string; orderId?: string; orderTotalCents?: number }>;
}

function str(data: Record<string, unknown> | undefined, key: string): string {
  const value = data?.[key];
  return typeof value === "string" ? value.trim() : "";
}

function num(data: Record<string, unknown> | undefined, key: string): number {
  const value = data?.[key];
  return typeof value === "number" ? value : NaN;
}

/** "12.50" / "12" (B$) → integer cents; null when unparseable or negative. */
export function parseBudgetCents(text: string): number | null {
  const trimmed = text.trim().replace(/^B\$/, "").replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return null;
  const [dollars, sen = ""] = trimmed.split(".");
  return Number(dollars) * 100 + Number(sen.padEnd(2, "0") || "0");
}

function errorScreen(
  screen: string,
  lang: "ms" | "en",
  ms: string,
  en: string,
): FlowResponse {
  return {
    screen,
    data: { error_message: lang === "ms" ? ms : en },
  };
}

export async function handleFlowRequest(
  req: FlowRequestPayload,
  token: FlowTokenPayload | null,
  deps: FlowDeps,
): Promise<FlowResponse> {
  // Health check WhatsApp sends to published Flows.
  if (req.action === "ping") {
    return { data: { status: "active" } };
  }

  // Error notification: the client reports our previous response was invalid.
  if (typeof req.data?.error === "string") {
    return { data: { acknowledged: true } };
  }

  // Everything past ping/error notices needs a verified token (the caller
  // rejects token-less requests with 400 before dispatch; this is defense
  // in depth for direct callers/tests).
  if (!token) throw new Error(`Flow token required for action ${req.action}`);

  const screen = SCREEN_BY_KIND[token.kind];
  const lang = token.lang;

  if (req.action === "INIT" || req.action === "BACK") {
    return { screen, data: {} };
  }

  if (req.action !== "data_exchange") {
    return errorScreen(
      screen,
      lang,
      "Tindakan tidak disokong.",
      "Unsupported action.",
    );
  }

  const data = req.data ?? {};
  let payload: Record<string, unknown>;

  switch (token.kind) {
    case "order": {
      const sku = str(data, "item_sku");
      const qty = num(data, "qty");
      const fulfilment = str(data, "fulfilment");
      if (!sku) {
        return errorScreen(screen, lang, "Sila isi kod produk.", "Please enter the product code.");
      }
      if (!Number.isInteger(qty) || qty < 1) {
        return errorScreen(screen, lang, "Kuantiti mesti sekurang-kurangnya 1.", "Quantity must be at least 1.");
      }
      if (fulfilment !== "pickup" && fulfilment !== "delivery") {
        return errorScreen(screen, lang, "Sila pilih ambil sendiri atau penghantaran.", "Please choose pickup or delivery.");
      }
      const product = await deps.findProductBySku(token.org, sku);
      if (!product || !product.active || product.stock_status === "out_of_stock") {
        return errorScreen(screen, lang, "Produk tidak tersedia sekarang.", "That item is not available right now.");
      }
      payload = {
        items: [{
          name: product.name,
          qty,
          unit_price_cents: product.price_cents,
          sku: product.sku,
          product_id: product.id,
        }],
        fulfilment,
        customer_name: str(data, "customer_name") || null,
        phone: str(data, "phone") || null,
        address: str(data, "address") || null,
        notes: str(data, "notes") || null,
      };
      break;
    }
    case "booking": {
      const service = str(data, "service");
      const date = str(data, "date");
      if (!service) {
        return errorScreen(screen, lang, "Sila pilih servis.", "Please choose a service.");
      }
      if (!date || Number.isNaN(Date.parse(date))) {
        return errorScreen(screen, lang, "Sila pilih tarikh yang sah.", "Please choose a valid date.");
      }
      payload = {
        service,
        date,
        time: str(data, "time") || null,
        preferred_staff_name: str(data, "preferred_staff") || null,
        notes: str(data, "notes") || null,
      };
      break;
    }
    case "quote": {
      const category = str(data, "category");
      const details = str(data, "details");
      if (!details) {
        return errorScreen(screen, lang, "Sila terangkan keperluan anda.", "Please describe what you need.");
      }
      const budgetText = str(data, "budget");
      let budgetCents: number | null = null;
      if (budgetText) {
        budgetCents = parseBudgetCents(budgetText);
        if (budgetCents === null) {
          return errorScreen(screen, lang, "Bajet tidak sah. Contoh: 50.00", "Invalid budget. Example: 50.00");
        }
      }
      payload = {
        category: category || null,
        details,
        budget_cents: budgetCents,
        timeline: str(data, "timeline") || null,
        preferred_contact: str(data, "preferred_contact") || null,
      };
      break;
    }
    case "feedback": {
      const rating = Number(str(data, "rating"));
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
        return errorScreen(screen, lang, "Sila pilih rating 1 hingga 5.", "Please pick a rating from 1 to 5.");
      }
      payload = {
        rating,
        comment: str(data, "comment") || null,
        order_reference: str(data, "order_reference") || null,
        follow_up_consent: str(data, "follow_up") === "yes",
      };
      break;
    }
  }

  const saved = await deps.saveSubmission({
    organization_id: token.org,
    conversation_id: token.conv,
    contact_address: token.contact,
    kind: token.kind,
    payload,
    status: "new",
  });

  return {
    screen: "SUCCESS",
    data: {
      extension_message_response: {
        params: {
          flow_token: req.flow_token ?? "",
          submission_id: saved.submissionId,
          ...(saved.orderId ? { order_id: saved.orderId } : {}),
          ...(saved.orderTotalCents != null
            ? { order_total_cents: saved.orderTotalCents }
            : {}),
        },
      },
    },
  };
}
