/**
 * Post-quantum cryptography (FIPS 203 / FIPS 204) — browser side of the hybrid E2E v2.
 *
 *   ML-KEM-768 encapsulation to the server KEM public key → (kemCt, pqSecret)
 *   key = HKDF-SHA256( SHA-256(sessionToken) || pqSecret, salt=kemCt, info="polytech-ai/e2e-pqc/v2" )
 *   payload = AES-256-GCM(key); server signs "v2|iv|tag|ct" with ML-DSA-65, we verify before decrypting.
 *
 * Pure-TS @noble/post-quantum, so no native browser PQC support is required.
 */
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

export const KEM_ALG = 'ML-KEM-768';
export const SIG_ALG = 'ML-DSA-65';
export const E2E_V2_INFO = 'polytech-ai/e2e-pqc/v2';

export interface PqcKeys {
  v: number;
  kemAlg: string;
  sigAlg: string;
  kemPk: string; // base64
  sigPk: string; // base64
}

export interface PqcEnvelope {
  alg: string;
  ct: string; // base64 ML-KEM-768 ciphertext
}

export const b64 = {
  enc: (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf))),
  dec: (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)),
};

let cachedKeys: PqcKeys | null = null;

/** Fetch (and cache) the server's public PQC keys via the same-origin API proxy. */
export async function fetchPqcKeys(force = false): Promise<PqcKeys | null> {
  if (cachedKeys && !force) return cachedKeys;
  try {
    const r = await fetch('/api/pqc-keys', { cache: 'no-store' });
    if (!r.ok) return null;
    const k = (await r.json()) as PqcKeys;
    if (k.kemAlg === KEM_ALG && k.sigAlg === SIG_ALG) cachedKeys = k;
    return cachedKeys;
  } catch {
    return null;
  }
}

/** Encapsulate to the server KEM public key → { ct (b64), secret }. */
export function encapsulate(kemPkB64: string): { ct: string; secret: Uint8Array } {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(b64.dec(kemPkB64));
  return { ct: b64.enc(cipherText), secret: sharedSecret };
}

/** Hybrid v2 AES-256-GCM key from session token + ML-KEM shared secret. */
export async function deriveKeyV2(token: string, pqSecret: Uint8Array, kemCt: Uint8Array): Promise<CryptoKey> {
  const tokenHash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  const ikm = new Uint8Array(tokenHash.length + pqSecret.length);
  ikm.set(tokenHash, 0);
  ikm.set(pqSecret, tokenHash.length);
  const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: kemCt, info: new TextEncoder().encode(E2E_V2_INFO) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Canonical string signed by the server with ML-DSA-65. */
export function canonicalEncBlob(iv: string, tag: string, ct: string): string {
  return [E2E_V2_INFO, iv, tag, ct].join('|');
}

/** Verify the server's ML-DSA-65 signature over the canonical ciphertext. */
export function verifyCanonical(sigPkB64: string, data: string, sigB64: string): boolean {
  try {
    return ml_dsa65.verify(b64.dec(sigB64), new TextEncoder().encode(data), b64.dec(sigPkB64));
  } catch {
    return false;
  }
}
