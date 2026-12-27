// Hashes, encryption and signatures. Only node:crypto primitives.
import { createCipheriv, createDecipheriv, createHash, createHmac, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto';
import type { Stream } from './policy.ts';

export interface Plain { key: string; body: string; blind: Buffer }

/** Length-prefixed, so two different field lists can never hash the same bytes. */
function digest(label: string, parts: (string | Buffer)[]): Buffer {
  const h = createHash('sha256');
  for (const p of [label, ...parts]) {
    const b = typeof p === 'string' ? Buffer.from(p, 'utf8') : p;
    const n = Buffer.alloc(4); n.writeUInt32BE(b.length);
    h.update(n).update(b);
  }
  return h.digest();
}

export const newBlind = (): Buffer => randomBytes(32);
export const commitment = (stream: Stream, seq: number, p: Plain): Buffer => digest('C', [stream, String(seq), p.blind, p.key, p.body]);
export const cipherHash = (stream: Stream, seq: number, kid: string, ct: Buffer): Buffer => digest('E', [stream, String(seq), kid, ct]);
export const keyTag = (tagKey: Buffer, stream: Stream, key: string): Buffer =>
  createHmac('sha256', tagKey).update(`${stream}\0${key}`).digest().subarray(0, 16);

const aad = (stream: Stream, seq: number, kid: string): Buffer => Buffer.from(`${stream}|${seq}|${kid}`);
/** The marker lets the independent scanner recognise a ciphertext of a class that may not leave. */
export const envelopeMark = (stream: Stream): string => `SEALED1|${stream}|`;

export function encrypt(dek: Buffer, stream: Stream, seq: number, kid: string, p: Plain): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', dek, iv).setAAD(aad(stream, seq, kid));
  const text = Buffer.from(JSON.stringify([p.key, p.body, p.blind.toString('base64')]));
  const ct = Buffer.concat([c.update(text), c.final()]);
  return Buffer.concat([Buffer.from(envelopeMark(stream)), iv, c.getAuthTag(), ct]);
}

export function decrypt(dek: Buffer, stream: Stream, seq: number, kid: string, sealed: Buffer): Plain {
  const at = envelopeMark(stream).length;
  const d = createDecipheriv('aes-256-gcm', dek, sealed.subarray(at, at + 12)).setAAD(aad(stream, seq, kid)).setAuthTag(sealed.subarray(at + 12, at + 28));
  const [key, body, blind] = JSON.parse(Buffer.concat([d.update(sealed.subarray(at + 28)), d.final()]).toString('utf8')) as [string, string, string];
  return { key, body, blind: Buffer.from(blind, 'base64') };
}

export interface Signer { place: string; key: KeyObject }
export const newSigningKey = (): { priv: string; pub: string } => {
  const k = generateKeyPairSync('ed25519');
  return { priv: k.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), pub: k.publicKey.export({ type: 'spki', format: 'pem' }).toString() };
};
export const signText = (s: Signer, text: string): string => sign(null, Buffer.from(text), s.key).toString('base64');
export function checkText(pub: string, text: string, sig: string): boolean {
  try { return verify(null, Buffer.from(text), createPublicKey(pub), Buffer.from(sig, 'base64')); } catch { return false; }
}
export const hashText = (text: string): string => createHash('sha256').update(text).digest('hex');
