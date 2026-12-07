/**
 * Post-quantum cryptography (FIPS 203 / FIPS 204) for Polytech AI — hybrid E2E v2.
 *
 * Scheme ("polytech-ai/e2e-pqc/v2"):
 *   - Server holds a long-term ML-KEM-768 keypair (KEM) and ML-DSA-65 keypair (signatures),
 *     persisted in KV (or provided via env). Public keys are served at GET /pqc/keys.
 *   - Client encapsulates to the server KEM public key per message → (kemCt, pqSecret).
 *   - E2E key = HKDF-SHA256( ikm = SHA-256(sessionToken) || pqSecret, salt = kemCt,
 *                            info = "polytech-ai/e2e-pqc/v2" ) → AES-256-GCM payload.
 *     Hybrid: secure against a quantum adversary as long as ML-KEM-768 holds (IND-CCA),
 *     and against a classical one as long as AES/HKDF holds.
 *   - Server signs the canonical ciphertext ("v2|iv|tag|ct") with ML-DSA-65; the client
 *     verifies before decrypting → tamper-proof, quantum-safe authenticity.
 *
 * v1 (HKDF(sessionToken) → AES-256-GCM, unsigned) remains accepted for backward
 * compatibility unless E2E_PQC_ENFORCE=true.
 *
 * Implemented with @noble/post-quantum (pure TS, FIPS 203/204) so the exact same code
 * runs in the browser, the Nest backend and the Workers runtime.
 */
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { createHash, hkdfSync } from 'node:crypto';

export const KEM_ALG = 'ML-KEM-768';
export const SIG_ALG = 'ML-DSA-65';
export const E2E_V2_INFO = 'polytech-ai/e2e-pqc/v2';

export interface ServerKeys {
  kemPk: Uint8Array;
  kemSk: Uint8Array;
  sigPk: Uint8Array;
  sigSk: Uint8Array;
}

export const b64 = (b: Uint8Array | Buffer): string => Buffer.from(b).toString('base64');
export const unb64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64'));

export function generateServerKeys(): ServerKeys {
  const kem = ml_kem768.keygen();
  const sig = ml_dsa65.keygen();
  return { kemPk: kem.publicKey, kemSk: kem.secretKey, sigPk: sig.publicKey, sigSk: sig.secretKey };
}

export function publicKeysJson(k: ServerKeys) {
  return { v: 2, kemAlg: KEM_ALG, sigAlg: SIG_ALG, kemPk: b64(k.kemPk), sigPk: b64(k.sigPk) };
}

/** Hybrid v2 key: HKDF-SHA256(SHA-256(token) || pqSecret, salt=kemCt, info=v2). */
export function deriveKeyV2(sessionToken: string, pqSecret: Uint8Array, kemCt: Uint8Array): Buffer {
  const ikm = Buffer.concat([createHash('sha256').update(sessionToken, 'utf8').digest(), Buffer.from(pqSecret)]);
  return Buffer.from(hkdfSync('sha256', ikm, Buffer.from(kemCt), E2E_V2_INFO, 32));
}

export function kemEncapsulate(kemPkB64: string): { ct: string; secret: Uint8Array } {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(unb64(kemPkB64));
  return { ct: b64(cipherText), secret: sharedSecret };
}

export function kemDecapsulate(kemSk: Uint8Array, ctB64: string): Uint8Array {
  return ml_kem768.decapsulate(unb64(ctB64), kemSk);
}

/** Canonical string that the server signs and the client verifies. */
export function canonicalEncBlob(iv: string, tag: string, ct: string): string {
  return [E2E_V2_INFO, iv, tag, ct].join('|');
}

export function signCanonical(sigSk: Uint8Array, data: string): string {
  return b64(ml_dsa65.sign(new TextEncoder().encode(data), sigSk));
}

export function verifyCanonical(sigPkB64: string, data: string, sigB64: string): boolean {
  try {
    return ml_dsa65.verify(unb64(sigB64), new TextEncoder().encode(data), unb64(sigPkB64));
  } catch {
    return false;
  }
}

/* ---------- server key storage (KV in the worker; env overrides) ---------- */

interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
}

function keysFromSecretKeys(kemSkB64: string, sigSkB64: string): ServerKeys {
  const kemSk = unb64(kemSkB64);
  const sigSk = unb64(sigSkB64);
  return { kemSk, sigSk, kemPk: ml_kem768.getPublicKey(kemSk), sigPk: ml_dsa65.getPublicKey(sigSk) };
}

export async function loadServerKeys(kv: KvLike | undefined, envSk?: { kem?: string; sig?: string }): Promise<ServerKeys> {
  if (envSk?.kem && envSk?.sig) return keysFromSecretKeys(envSk.kem, envSk.sig);
  const g = globalThis as any;
  if (g.__PQC_KEYS) return g.__PQC_KEYS as ServerKeys;
  let kemSkB64: string | null = null;
  let sigSkB64: string | null = null;
  if (kv) {
    kemSkB64 = await kv.get('pqc:kem:sk');
    sigSkB64 = await kv.get('pqc:sig:sk');
    // KV reads are eventually consistent right after a write — if we miss, re-read
    // once before generating new keys, otherwise isolates would rotate the keypair
    // and clients holding the old public key would fail decapsulation.
    if (!kemSkB64 || !sigSkB64) {
      await new Promise((r) => setTimeout(r, 1000));
      kemSkB64 = kemSkB64 || (await kv.get('pqc:kem:sk'));
      sigSkB64 = sigSkB64 || (await kv.get('pqc:sig:sk'));
    }
  }
  if (!kemSkB64 || !sigSkB64) {
    const k = generateServerKeys();
    kemSkB64 = b64(k.kemSk);
    sigSkB64 = b64(k.sigSk);
    if (kv) {
      await kv.put('pqc:kem:sk', kemSkB64);
      await kv.put('pqc:sig:sk', sigSkB64);
    }
    g.__PQC_KEYS = k;
    return k;
  }
  const keys = keysFromSecretKeys(kemSkB64, sigSkB64);
  g.__PQC_KEYS = keys;
  return keys;
}
