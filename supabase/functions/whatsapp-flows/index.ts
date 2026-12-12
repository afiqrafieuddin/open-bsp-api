import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createUnsecureClient } from "../_shared/supabase.ts";
import * as log from "../_shared/logger.ts";
import {
  decryptRequest,
  encryptResponse,
  FlowDecryptionError,
  isEncryptedFlowRequest,
  verifyHubSignature,
} from "./crypto.ts";
import { handleFlowRequest, type FlowDeps } from "./flow.ts";
import { verifyFlowToken } from "./token.ts";

/**
 * WhatsApp Flows data endpoint (data_api_version 3.0).
 *
 * Meta POSTs an encrypted envelope {encrypted_flow_data, encrypted_aes_key,
 * initial_vector}; the RSA public key registered with Meta per WABA
 * encrypts the AES key to us. Secrets (Vault / function env):
 *   WHATSAPP_FLOW_PRIVATE_KEY_PEM  RSA private key matching the registered
 *                                  public key (PEM; "\n" escapes accepted)
 *   WHATSAPP_FLOW_TOKEN_SECRET     HMAC secret for flow_tokens we mint
 *   WHATSAPP_APP_SECRET            optional; when set, X-Hub-Signature-256
 *                                  (HMAC of the raw body) must verify
 *
 * On a valid data_exchange submission a flow_submissions row is inserted
 * (orders also become pipeline orders in `enquiry`). Decryption failures
 * return 421 so Meta re-fetches the public key and retries, per spec.
 */

const MAX_BODY_BYTES = 1_000_000;

// flow_submissions / products / orders are Brunei-layer tables (see
// commerce/migrations) not yet in the generated Database types.
// deno-lint-ignore no-explicit-any
type AnyClient = { from(table: string): any };

function flowDeps(client: ReturnType<typeof createUnsecureClient>): FlowDeps {
  const db = client as unknown as AnyClient;
  return {
    async findProductBySku(organizationId, sku) {
      const { data, error } = await db
        .from("products")
        .select("id, sku, name, price_cents, active, stock_status")
        .eq("organization_id", organizationId)
        .eq("sku", sku)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
    async saveSubmission(row) {
      const { data: submission, error } = await db
        .from("flow_submissions")
        .insert(row)
        .select("id")
        .single();
      if (error) throw error;

      if (row.kind !== "order") return { submissionId: submission.id };

      const items = row.payload.items as Array<
        { qty: number; unit_price_cents: number }
      >;
      const totalCents = items.reduce(
        (sum, i) => sum + i.qty * i.unit_price_cents,
        0,
      );
      const { data: order, error: orderError } = await db
        .from("orders")
        .insert({
          organization_id: row.organization_id,
          conversation_id: row.conversation_id,
          contact_address: row.contact_address,
          reference: `WA-${submission.id.slice(0, 8).toUpperCase()}`,
          status: "enquiry",
          payment_status: "unpaid",
          fulfilment: row.payload.fulfilment,
          items: row.payload.items,
          total_cents: totalCents,
          currency: "BND",
          notes: row.payload.notes ?? null,
        })
        .select("id")
        .single();
      if (orderError) throw orderError;

      const { error: eventError } = await db.from("order_events").insert({
        order_id: order.id,
        organization_id: row.organization_id,
        actor: "whatsapp-flow",
        event: "created",
        from_status: null,
        to_status: "enquiry",
        from_payment_status: null,
        to_payment_status: null,
        note: null,
      });
      if (eventError) throw eventError;

      return {
        submissionId: submission.id,
        orderId: order.id,
        orderTotalCents: totalCents,
      };
    },
  };
}

Deno.serve(async (req) => {
  if (req.method === "GET" || req.method === "HEAD") {
    return new Response("OK");
  }
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) {
    return new Response("Payload too large", { status: 413 });
  }

  // Meta signs requests with the connected app's App Secret
  // (X-Hub-Signature-256). Enforced only when WHATSAPP_APP_SECRET is set, so
  // the sandbox deploy keeps working until the secret is configured.
  const appSecret = Deno.env.get("WHATSAPP_APP_SECRET");
  if (
    appSecret &&
    !(await verifyHubSignature(
      text,
      appSecret,
      req.headers.get("X-Hub-Signature-256"),
    ))
  ) {
    log.warn("whatsapp-flows: invalid X-Hub-Signature-256");
    return new Response("Invalid signature", { status: 401 });
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }
  if (!isEncryptedFlowRequest(body)) {
    return new Response(
      "Missing encrypted_flow_data, encrypted_aes_key or initial_vector",
      { status: 400 },
    );
  }

  const privateKeyPem = Deno.env.get("WHATSAPP_FLOW_PRIVATE_KEY_PEM")
    ?.replaceAll("\\n", "\n");
  const tokenSecret = Deno.env.get("WHATSAPP_FLOW_TOKEN_SECRET");
  if (!privateKeyPem || !tokenSecret) {
    log.error("whatsapp-flows: missing WHATSAPP_FLOW_* secrets");
    return new Response("Internal error", { status: 500 });
  }

  let decrypted;
  try {
    decrypted = await decryptRequest(body, privateKeyPem);
  } catch (err) {
    if (err instanceof FlowDecryptionError) {
      log.warn("whatsapp-flows: decryption failed", { error: err.message });
      return new Response("Decryption failed", { status: 421 });
    }
    throw err;
  }

  const flowToken = decrypted.payload.flow_token;
  const token = flowToken
    ? await verifyFlowToken(flowToken, tokenSecret)
    : null;
  // Meta's health-check ping (and client error notices) carry no flow token;
  // answer those without verification, require a valid token for all else.
  const tokenFree = decrypted.payload.action === "ping" ||
    typeof decrypted.payload.data?.error === "string";
  if (!token && !tokenFree) {
    log.warn("whatsapp-flows: invalid or expired flow_token");
    return new Response("Invalid flow token", { status: 400 });
  }

  try {
    const response = await handleFlowRequest(
      decrypted.payload,
      token,
      flowDeps(createUnsecureClient()),
    );
    const encrypted = await encryptResponse(
      response,
      decrypted.aesKey,
      decrypted.iv,
    );
    return new Response(encrypted, {
      headers: { "Content-Type": "text/plain" },
    });
  } catch (err) {
    log.error("whatsapp-flows: handler failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return new Response("Internal error", { status: 500 });
  }
});
