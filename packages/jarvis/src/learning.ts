import { createHash } from 'node:crypto';

export type LearningRequest = Readonly<{
  kind: 'owner-correction' | 'simplification';
  capability: string;
  instruction: string;
}>;

export interface TypeScriptChange {
  readonly path: string;
  readonly source: string;
}

export interface StagedProposal {
  readonly request: LearningRequest;
  readonly changes: readonly TypeScriptChange[];
  readonly digest: string;
}

type MaybePromise<T> = T | Promise<T>;

export type ProposalGenerator = (
  request: LearningRequest,
) => MaybePromise<readonly TypeScriptChange[]>;

export interface ProposalVerifiers<Reality> {
  /** Check the proposed sources using a trusted verifier that does not run them on the host. */
  check(proposal: StagedProposal): MaybePromise<boolean>;
  /** Compare the exact proposal with recorded behavior and the requested outcome. */
  verifyRecordedReality(proposal: StagedProposal, recordedReality: Reality): MaybePromise<boolean>;
}

export type ProposalVerification =
  | Readonly<{ passed: false; gate: 'check' | 'recorded-reality' }>
  | Readonly<{ passed: true; proposal: StagedProposal }>;

const verifiedReceipts = new WeakSet<ProposalVerification>();

function snapshot(
  request: LearningRequest,
  changes: readonly TypeScriptChange[],
): StagedProposal {
  const { kind, capability, instruction } = request;
  if (changes.length === 0) {
    throw new RangeError('A proposal requires at least one TypeScript change');
  }
  const files = changes.map(({ path, source }) => {
    if (typeof path !== 'string' || typeof source !== 'string') {
      throw new TypeError('Proposed paths and sources must be strings');
    }
    return Object.freeze({ path, source });
  });
  const digest = createHash('sha256')
    .update(JSON.stringify([kind, capability, instruction, files]))
    .digest('hex');
  return Object.freeze({
    request: Object.freeze({ kind, capability, instruction }),
    changes: Object.freeze(files),
    digest,
  });
}

/** Treat generator output as source text and stage an immutable snapshot. */
export async function stageProposal(
  request: LearningRequest,
  generate: ProposalGenerator,
): Promise<StagedProposal> {
  const { kind, capability, instruction } = request;
  const intent = Object.freeze({ kind, capability, instruction });
  return snapshot(intent, await generate(intent));
}

/** Both gates inspect the same immutable snapshot. Verifier errors propagate without a receipt. */
export async function verifyProposal<Reality>(
  proposal: StagedProposal,
  recordedReality: Reality,
  verifiers: ProposalVerifiers<Reality>,
): Promise<ProposalVerification> {
  const exact = snapshot(proposal.request, proposal.changes);
  if (exact.digest !== proposal.digest) {
    throw new Error('Staged proposal content does not match its digest');
  }
  if (await verifiers.check(exact) !== true) {
    return Object.freeze({ passed: false, gate: 'check' });
  }
  if (await verifiers.verifyRecordedReality(exact, recordedReality) !== true) {
    return Object.freeze({ passed: false, gate: 'recorded-reality' });
  }
  const receipt = Object.freeze({ passed: true as const, proposal: exact });
  verifiedReceipts.add(receipt);
  return receipt;
}

/** Return the accepted source for a separate integration step. No files are written. */
export function acceptProposal(
  proposal: StagedProposal,
  verification: ProposalVerification,
): StagedProposal {
  if (
    !verification.passed ||
    !verifiedReceipts.has(verification) ||
    verification.proposal.digest !== proposal.digest ||
    snapshot(proposal.request, proposal.changes).digest !== proposal.digest
  ) {
    throw new Error('Acceptance requires successful verification of the exact proposal');
  }
  return verification.proposal;
}
