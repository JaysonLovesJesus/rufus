import { randomUUID } from 'node:crypto';
import type { Model } from './providers.ts';
import { openState } from './state.ts';
import { investigateBug } from './tasks.ts';

export type InvestigationJob = {
  id: string;
  request: string;
  projectRoot: string;
  files: string[];
  at: string;
  startedAt?: string;
} & ({ status: 'queued' | 'running' | 'failed' } | { status: 'prepared'; proposalId: string });

type State = ReturnType<typeof openState>;

export function queueInvestigation(state: State, projectRoot: string, files: string[], request: string) {
  if (!files.length || files.length > 12 || !request.trim() || request.length > 4000) {
    throw new Error('Supply one to twelve project-relative files and a bug report up to 4000 characters.');
  }
  const job: InvestigationJob = { id: randomUUID(), projectRoot, files, request, at: new Date().toISOString(), status: 'queued' };
  state.update(() => ({ event: { kind: 'job', job }, value: job.id }));
  return job.id;
}

export async function investigateNext(directory: string, model: Model, signal: AbortSignal) {
  const state = openState(directory);
  const job = state.update(snapshot => {
    if (signal.aborted) return;
    const next = [...snapshot.jobs.values()].find(candidate => candidate.status === 'queued'
      || (candidate.status === 'running' && Date.now() - Date.parse(candidate.startedAt ?? candidate.at) > 300_000));
    if (!next) return;
    const running = { ...next, status: 'running' as const, startedAt: new Date().toISOString() };
    return { event: { kind: 'job', job: running }, value: running };
  });
  if (!job) return;
  let result: InvestigationJob;
  try {
    const proposal = await investigateBug({
      model, projectRoot: job.projectRoot, files: job.files, stateDirectory: directory,
    }, job.request, AbortSignal.any([signal, AbortSignal.timeout(120_000)]));
    result = { ...job, proposalId: proposal.id, status: 'prepared' };
  } catch {
    result = { ...job, status: 'failed' };
  }
  state.update(() => ({ event: { kind: 'job', job: result }, value: result }));
  return result;
}
