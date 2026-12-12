import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * One HMAC secret per server box (Ruling 686 c).
 *
 * A game server box signs what it sends to the site (a record upload, a live
 * feed chunk) with a secret of its own. The site keeps a map `box id ->
 * secret`, so a secret that leaks from one box signs nothing for another,
 * and one box is retired by removing its line.
 *
 * Configuration (docs/mapi-shadow-ingest.md, "One secret per server box"):
 *
 *   MAPI_BOX_HMAC_SECRETS       a JSON object, box id to secret:
 *                               {"riverside-1":"<secret>","dallas-2":"<secret>"}
 *   MAPI_BOX_HMAC_SECRETS_FILE  a file holding the same JSON object
 *   MAPI_SHADOW_HMAC_SECRET     the older single secret, kept for a test
 *                               harness and for a fleet that is moving over
 *
 * A box id is 1 to 64 characters of a-z 0-9 . _ - and begins with a letter
 * or digit. A secret is its UTF-8 text, trimmed; shorter than 32 characters
 * is accepted with a warning. Both variables may be set: the file is read
 * first and the variable adds to it; a box named in both with different
 * secrets is an error. An error (unreadable file, not a JSON object, a bad
 * box id, an empty secret) is fatal for the keyring: boxKeyringFromEnv
 * reports it and the server registers no signed route with half a map.
 *
 * Modes:
 *   per-box  the map has a box: a request names its box (x-mapi-server) and
 *            its signature is checked with that box's secret and no other.
 *   single   no map, one secret: every box is checked with the one secret.
 *            The record upload keeps its older signing string unchanged.
 *   none     neither: there is nothing to check with.
 * A fleet that is moving over sets both. A request that names its box is
 * then checked per box, never with the single secret; only an upload that
 * names no box (an uploader not yet updated) is checked the older way.
 *
 * Checks are constant time: the comparison is timingSafeEqual over equal
 * lengths, and a box the map does not know is still run through an HMAC
 * with a throwaway key, so the time a refusal takes does not say whether
 * the box exists. A caller answers an unknown box and a wrong signature the
 * same way (reason is for the log, not for the reply).
 */

export const BOX_HEADER = 'x-mapi-server';
export const BOX_SIGNATURE_HEADER = 'x-mapi-signature';
export const BOX_SECRETS_ENV = 'MAPI_BOX_HMAC_SECRETS';
export const BOX_SECRETS_FILE_ENV = 'MAPI_BOX_HMAC_SECRETS_FILE';
export const BOX_SINGLE_SECRET_ENV = 'MAPI_SHADOW_HMAC_SECRET';
export const BOX_SECRET_MIN_CHARS = 32;

const BOX_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const isBoxId = (s: unknown): s is string => typeof s === 'string' && BOX_ID_RE.test(s);

export interface BoxSecretsParse {
  secrets: Map<string, string>;
  errors: string[];
  warnings: string[];
}

/**
 * Reads a `box id -> secret` JSON object. Never throws and never puts a
 * secret in a message: errors and warnings name the box only.
 */
export function parseBoxSecrets(text: string, source = BOX_SECRETS_ENV): BoxSecretsParse {
  const out: BoxSecretsParse = { secrets: new Map(), errors: [], warnings: [] };
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    out.errors.push(`${source}: not JSON (want an object of box id to secret)`);
    return out;
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    out.errors.push(`${source}: want a JSON object of box id to secret`);
    return out;
  }
  const seen = new Map<string, string>();
  for (const [box, raw] of Object.entries(v as Record<string, unknown>)) {
    if (!isBoxId(box)) { out.errors.push(`${source}: ${JSON.stringify(box)} is not a box id (1 to 64 of a-z 0-9 . _ -, beginning with a letter or digit)`); continue; }
    if (typeof raw !== 'string' || raw.trim() === '') { out.errors.push(`${source}: box ${box} has no secret (want a string that is not empty)`); continue; }
    const secret = raw.trim();
    if (secret.length < BOX_SECRET_MIN_CHARS) out.warnings.push(`${source}: the secret of box ${box} is shorter than ${BOX_SECRET_MIN_CHARS} characters`);
    const twin = seen.get(secret);
    if (twin !== undefined) out.warnings.push(`${source}: boxes ${twin} and ${box} have the same secret (one secret per box is the point)`);
    else seen.set(secret, box);
    out.secrets.set(box, secret);
  }
  if (out.errors.length === 0 && out.secrets.size === 0) out.warnings.push(`${source}: the object names no box`);
  return out;
}

export type BoxKeyMode = 'per-box' | 'single' | 'none';

export type BoxVerifyReason = 'no_box' | 'unknown_box' | 'missing' | 'malformed' | 'bad_signature' | 'no_keys';

export type BoxVerify =
  | { ok: true; box: string | null; mode: 'per-box' | 'single' }
  | { ok: false; reason: BoxVerifyReason };

export interface BoxKeyringInit {
  /** box id -> secret. A plain object or a Map. */
  boxSecrets?: ReadonlyMap<string, string> | Readonly<Record<string, string>> | null;
  /** The older single secret, or null. */
  singleSecret?: string | null;
}

const SIG_RE = /^sha256=([0-9a-fA-F]{64})$/;

/** HMAC-SHA256 of a signing string in lowercase hex. The key is the secret's UTF-8 text, trimmed. */
export function boxSignature(secret: string, signingString: string): string {
  return createHmac('sha256', secret.trim()).update(signingString).digest('hex');
}

/** The header value a box sends: `sha256=<hex>`. */
export const boxSignatureHeader = (secret: string, signingString: string) => `sha256=${boxSignature(secret, signingString)}`;

export class BoxKeyring {
  private readonly keys = new Map<string, string>();
  private readonly single: string;
  /** Used for a box the map does not know, so its refusal costs one HMAC like any other. */
  private readonly decoy = randomBytes(32).toString('hex');

  constructor(init: BoxKeyringInit = {}) {
    const src = init.boxSecrets;
    const entries: Iterable<[string, string]> = !src ? [] : src instanceof Map ? src : Object.entries(src as Record<string, string>);
    for (const [box, secret] of entries) {
      if (!isBoxId(box)) throw new RangeError(`box keyring: ${JSON.stringify(box)} is not a box id`);
      if (typeof secret !== 'string' || secret.trim() === '') throw new RangeError(`box keyring: box ${box} has no secret`);
      this.keys.set(box, secret.trim());
    }
    this.single = init.singleSecret?.trim() ?? '';
  }

  get mode(): BoxKeyMode { return this.keys.size > 0 ? 'per-box' : this.single ? 'single' : 'none'; }
  /** True when the older single secret is also set beside a box map (a fleet moving over). */
  get legacySingle(): boolean { return this.keys.size > 0 && this.single !== ''; }
  /** The box ids of the map, sorted. Never the secrets. */
  get boxes(): string[] { return [...this.keys.keys()].sort(); }
  has(box: string): boolean { return this.keys.has(box); }

  /**
   * Checks a signature a request made in the name of `box`.
   *
   * per-box: the box must be in the map and the signature must be that
   * box's. single: any box id (or none) is checked with the one secret.
   * `got` is the header as received (`sha256=<64 hex>`).
   */
  verify(box: string | null | undefined, signingString: string, got: string | string[] | undefined): BoxVerify {
    const mode = this.mode;
    if (mode === 'none') return { ok: false, reason: 'no_keys' };
    const sig = typeof got === 'string' ? SIG_RE.exec(got.trim()) : null;
    let key: string;
    let known = true;
    let named: string | null = null;
    if (mode === 'per-box') {
      if (box === null || box === undefined || box === '') return { ok: false, reason: 'no_box' };
      named = isBoxId(box) ? box : null;
      const k = named === null ? undefined : this.keys.get(named);
      known = k !== undefined;
      key = k ?? this.decoy;
    } else {
      named = isBoxId(box) ? box : null;
      key = this.single;
    }
    // One HMAC and one comparison whatever the outcome.
    const want = createHmac('sha256', key).update(signingString).digest();
    const have = sig ? Buffer.from(sig[1].toLowerCase(), 'hex') : Buffer.alloc(32);
    const equal = timingSafeEqual(have, want);
    if (!known) return { ok: false, reason: 'unknown_box' };
    if (typeof got !== 'string' || got.trim() === '') return { ok: false, reason: 'missing' };
    if (!sig) return { ok: false, reason: 'malformed' };
    if (!equal) return { ok: false, reason: 'bad_signature' };
    return { ok: true, box: named, mode };
  }

  /**
   * The older check, for an upload that names no box: the single secret
   * only. Refused (no_keys) when no single secret is set.
   */
  verifySingle(signingString: string, got: string | string[] | undefined): BoxVerify {
    if (!this.single) return { ok: false, reason: this.keys.size > 0 ? 'no_box' : 'no_keys' };
    const sig = typeof got === 'string' ? SIG_RE.exec(got.trim()) : null;
    const want = createHmac('sha256', this.single).update(signingString).digest();
    const have = sig ? Buffer.from(sig[1].toLowerCase(), 'hex') : Buffer.alloc(32);
    const equal = timingSafeEqual(have, want);
    if (typeof got !== 'string' || got.trim() === '') return { ok: false, reason: 'missing' };
    if (!sig) return { ok: false, reason: 'malformed' };
    if (!equal) return { ok: false, reason: 'bad_signature' };
    return { ok: true, box: null, mode: 'single' };
  }
}

export interface BoxKeyringFromEnv {
  /** Null when the configuration has an error: nothing signed may be served with it. */
  keyring: BoxKeyring | null;
  errors: string[];
  warnings: string[];
}

/**
 * The keyring the environment describes. `readFile` is injected by tests.
 * With neither variable set and no single secret the keyring's mode is
 * 'none' and there are no errors: signing is simply not configured.
 */
export function boxKeyringFromEnv(
  env: Record<string, string | undefined>,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): BoxKeyringFromEnv {
  const errors: string[] = [];
  const warnings: string[] = [];
  const secrets = new Map<string, string>();
  const take = (p: BoxSecretsParse) => {
    errors.push(...p.errors);
    warnings.push(...p.warnings);
    for (const [box, secret] of p.secrets) {
      const had = secrets.get(box);
      if (had !== undefined && had !== secret) errors.push(`box ${box} has two different secrets (${BOX_SECRETS_FILE_ENV} and ${BOX_SECRETS_ENV})`);
      secrets.set(box, secret);
    }
  };
  const file = env[BOX_SECRETS_FILE_ENV]?.trim();
  if (file) {
    let text: string | null = null;
    try { text = readFile(file); } catch { errors.push(`${BOX_SECRETS_FILE_ENV}: cannot read ${file}`); }
    if (text !== null) take(parseBoxSecrets(text, BOX_SECRETS_FILE_ENV));
  }
  const inline = env[BOX_SECRETS_ENV]?.trim();
  if (inline) take(parseBoxSecrets(inline, BOX_SECRETS_ENV));
  const single = env[BOX_SINGLE_SECRET_ENV]?.trim() ?? '';
  if (errors.length > 0) return { keyring: null, errors, warnings };
  const keyring = new BoxKeyring({ boxSecrets: secrets, singleSecret: single });
  if (keyring.legacySingle) {
    warnings.push(`${BOX_SINGLE_SECRET_ENV} is set beside a box map: an upload that names no box is still accepted with the single secret; remove it once every box signs as itself`);
    for (const [box, secret] of secrets) if (secret === single) warnings.push(`box ${box} uses the single secret as its own`);
  }
  return { keyring, errors, warnings };
}
