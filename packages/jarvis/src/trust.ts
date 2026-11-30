import { createHash } from 'node:crypto';

export type TrustLevel = 'suggest' | 'ask' | 'act';

export interface TrustGrant {
  readonly level: 'ask' | 'act';
  readonly behaviorDigest: string;
}

export type TrustGrants = ReadonlyMap<string, TrustGrant>;

/** Include every source file that affects the capability, keyed by stable relative path. */
export function digestBehaviorCode(files: Readonly<Record<string, string>>): string {
  const paths = Object.keys(files).sort();
  if (paths.length === 0) {
    throw new RangeError('Behavior digest requires at least one source file');
  }
  return createHash('sha256')
    .update(JSON.stringify(paths.map((path) => [path, files[path]])))
    .digest('hex');
}

/** Return a new grant table. Setting suggest revokes any elevated trust. */
export function setTrust(
  grants: TrustGrants,
  capability: string,
  level: TrustLevel,
  behaviorDigest: string,
): TrustGrants {
  const next = new Map(grants);
  if (level === 'suggest') {
    next.delete(capability);
  } else {
    if (!/^[a-f0-9]{64}$/.test(behaviorDigest)) {
      throw new TypeError('Elevated trust requires a SHA-256 behavior digest');
    }
    next.set(capability, Object.freeze({ level, behaviorDigest }));
  }
  return next;
}

export function resolveTrust(
  grants: TrustGrants,
  capability: string,
  currentBehaviorDigest: string,
): TrustLevel {
  const grant = grants.get(capability);
  if (
    grant?.behaviorDigest === currentBehaviorDigest &&
    /^[a-f0-9]{64}$/.test(currentBehaviorDigest) &&
    (grant.level === 'ask' || grant.level === 'act')
  ) {
    return grant.level;
  }
  return 'suggest';
}
