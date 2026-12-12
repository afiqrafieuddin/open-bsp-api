// Signed flow_token for WhatsApp Flows sends.
//
// We mint the token when sending a Flow (template CTA payload) so the data
// endpoint can resolve tenant + conversation without trusting anything the
// client sends back: token = base64url(json).base64url(hmac-sha256(json)).
// The secret (WHATSAPP_FLOW_TOKEN_SECRET) never leaves the server.

import { timingSafeEqual } from "../_shared/crypto.ts";

export type FlowKind = "order" | "booking" | "quote" | "feedback";

export interface FlowTokenPayload {
  org: string;
  conv: string | null;
  contact: string | null;
  kind: FlowKind;
  lang: "ms" | "en";
  exp: number; // unix seconds
}

const DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60; // a Flow link finishes within days

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll(
    "=",
    "",
  );
}

function base64UrlToBytes(text: string): Uint8Array {
  const base64 = text.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret) as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function signFlowToken(
  payload: Omit<FlowTokenPayload, "exp">,
  secret: string,
  ttlSeconds: number = DEFAULT_TTL_SECONDS,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  const full: FlowTokenPayload = { ...payload, exp: nowSeconds + ttlSeconds };
  const json = JSON.stringify(full);
  const key = await hmacKey(secret);
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(json) as BufferSource,
  );
  return `${bytesToBase64Url(new TextEncoder().encode(json))}.${
    bytesToBase64Url(new Uint8Array(signature))
  }`;
}

/** Returns the payload when the signature is valid and the token unexpired. */
export async function verifyFlowToken(
  token: string,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<FlowTokenPayload | null> {
  const [encodedPayload, encodedSignature] = token.split(".");
  if (!encodedPayload || !encodedSignature) return null;

  let jsonBytes: Uint8Array;
  try {
    jsonBytes = base64UrlToBytes(encodedPayload);
  } catch {
    return null;
  }

  let payload: FlowTokenPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(jsonBytes)) as FlowTokenPayload;
  } catch {
    return null;
  }
  if (typeof payload.org !== "string" || typeof payload.exp !== "number") {
    return null;
  }
  if (payload.exp < nowSeconds) return null;

  const key = await hmacKey(secret);
  const expected = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      jsonBytes as BufferSource,
    ),
  );
  if (!timingSafeEqual(bytesToBase64Url(expected), encodedSignature)) {
    return null;
  }
  return payload;
}
