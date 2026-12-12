// Request/response encryption for WhatsApp Flows data endpoints
// (data_api_version 3.0), WebCrypto port of the spec Meta documents:
//
// Request:  encrypted_aes_key   -> RSA-OAEP (SHA-256) with the business
//           RSA private key (the public half is registered with Meta per
//           WABA; the private half lives in WHATSAPP_FLOW_PRIVATE_KEY_PEM)
//           encrypted_flow_data -> AES-128-GCM, 16-byte auth tag appended
//           initial_vector      -> IV used for the request
// Response: AES-128-GCM with the same key and the request IV with every
//           byte flipped (XOR 0xFF), auth tag appended, base64 text/plain.
//
// No Deno APIs — pure WebCrypto, so the same module runs under Node tests.

const TAG_LENGTH = 16;
const AES_KEY_LENGTH = 16;

export interface EncryptedFlowRequest {
  encrypted_flow_data: string;
  encrypted_aes_key: string;
  initial_vector: string;
}

export interface FlowRequestPayload {
  version?: string;
  action?: string;
  screen?: string;
  data?: Record<string, unknown>;
  flow_token?: string;
  [key: string]: unknown;
}

export interface DecryptedFlowRequest {
  payload: FlowRequestPayload;
  aesKey: Uint8Array;
  iv: Uint8Array;
}

/** Thrown when a request cannot be decrypted. The server maps this to 421. */
export class FlowDecryptionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "FlowDecryptionError";
  }
}

export function isEncryptedFlowRequest(
  body: unknown,
): body is EncryptedFlowRequest {
  if (typeof body !== "object" || body === null) return false;
  const b = body as Record<string, unknown>;
  return (
    typeof b.encrypted_flow_data === "string" &&
    typeof b.encrypted_aes_key === "string" &&
    typeof b.initial_vector === "string"
  );
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function pemToDer(pem: string): Uint8Array {
  const base64 = pem
    .replace(/-----BEGIN [^-]+-----/, "")
    .replace(/-----END [^-]+-----/, "")
    .replace(/\s+/g, "");
  return base64ToBytes(base64);
}

async function importRsaPrivateKey(pem: string): Promise<CryptoKey> {
  return await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(pem) as BufferSource,
    { name: "RSA-OAEP", hash: "SHA-256" },
    false,
    ["decrypt"],
  );
}

/** Flip every IV byte (XOR 0xFF) — the response IV derivation Meta requires. */
export function flipIv(iv: Uint8Array): Uint8Array {
  return Uint8Array.from(iv, (byte) => byte ^ 0xff);
}

export async function decryptRequest(
  body: EncryptedFlowRequest,
  privateKeyPem: string,
): Promise<DecryptedFlowRequest> {
  if (!isEncryptedFlowRequest(body)) {
    throw new FlowDecryptionError(
      "Request is missing encrypted_flow_data, encrypted_aes_key or initial_vector",
    );
  }

  let aesKeyBytes: Uint8Array;
  try {
    const privateKey = await importRsaPrivateKey(privateKeyPem);
    aesKeyBytes = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "RSA-OAEP" },
        privateKey,
        base64ToBytes(body.encrypted_aes_key) as BufferSource,
      ),
    );
  } catch (err) {
    throw new FlowDecryptionError(
      "Could not decrypt the AES key with the configured private key",
      { cause: err },
    );
  }
  if (aesKeyBytes.length !== AES_KEY_LENGTH) {
    throw new FlowDecryptionError(
      `Expected a ${AES_KEY_LENGTH}-byte AES key, got ${aesKeyBytes.length} bytes`,
    );
  }

  const iv = base64ToBytes(body.initial_vector);
  const flowData = base64ToBytes(body.encrypted_flow_data);
  if (iv.length === 0) throw new FlowDecryptionError("initial_vector is empty");
  if (flowData.length <= TAG_LENGTH) {
    throw new FlowDecryptionError("encrypted_flow_data is too short");
  }

  let plaintext: string;
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      aesKeyBytes as BufferSource,
      "AES-GCM",
      false,
      ["decrypt", "encrypt"],
    );
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource, tagLength: TAG_LENGTH * 8 },
      key,
      flowData as BufferSource,
    );
    plaintext = new TextDecoder().decode(decrypted);
  } catch (err) {
    throw new FlowDecryptionError(
      "AES-GCM authentication failed for encrypted_flow_data",
      { cause: err },
    );
  }

  let payload: FlowRequestPayload;
  try {
    payload = JSON.parse(plaintext) as FlowRequestPayload;
  } catch (err) {
    throw new FlowDecryptionError("Decrypted payload is not valid JSON", {
      cause: err,
    });
  }

  return { payload, aesKey: aesKeyBytes, iv };
}

/**
 * Verify Meta's X-Hub-Signature-256 header: hex HMAC-SHA256 of the raw
 * request body keyed with the connected app's App Secret, sent as
 * "sha256=<hex>". Constant-time comparison; malformed headers fail closed.
 */
export async function verifyHubSignature(
  rawBody: string,
  appSecret: string,
  signatureHeader: string | null,
): Promise<boolean> {
  if (!signatureHeader?.startsWith("sha256=")) return false;
  const expectedHex = signatureHeader.slice("sha256=".length).trim()
    .toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expectedHex)) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(appSecret) as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(rawBody) as BufferSource,
  );
  const actualHex = Array.from(new Uint8Array(mac), (b) =>
    b.toString(16).padStart(2, "0")).join("");

  let diff = 0;
  for (let i = 0; i < expectedHex.length; i++) {
    diff |= expectedHex.charCodeAt(i) ^ actualHex.charCodeAt(i);
  }
  return diff === 0;
}

export async function encryptResponse(
  response: unknown,
  aesKey: Uint8Array,
  iv: Uint8Array,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    aesKey as BufferSource,
    "AES-GCM",
    false,
    ["encrypt"],
  );
  const encrypted = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: flipIv(iv) as BufferSource,
      tagLength: TAG_LENGTH * 8,
    },
    key,
    new TextEncoder().encode(JSON.stringify(response)) as BufferSource,
  );
  // WebCrypto appends the auth tag to the ciphertext — exactly Meta's format.
  return bytesToBase64(new Uint8Array(encrypted));
}
