/**
 * A practice project's FHIR Bulk Data `$export`, run by the provisioning client (billing PRV-REQ-63).
 *
 * NEVER call `$export` with the provisioning client directly: the server exports whatever the caller may search, and a
 * super admin may search every project, so all practices would land in one file. Here the export runs on behalf of a
 * membership of the practice's own project (header `x-medplum-on-behalf-of`, which the server allows a super admin
 * across projects): the server then works in that project only, with that membership's AccessPolicy.
 *
 * The types are always named. For a super admin acting on behalf of a membership the server adds the administrative types
 * (Project, ProjectMembership, User with its password hash) to that membership's policy, so the policy alone does not
 * keep them out (packages/server/src/fhir/accesspolicy.ts `applyProjectAdminAccessPolicy`).
 *
 * That membership is made for exports and is good for nothing else: it is inactive and its ClientApplication is `off`
 * and has no secret, so nothing can sign in with it, and its policy only reads (src/policies/record-export.ts).
 */
import type { AccessPolicy, AsyncJob, ClientApplication, OperationOutcome, ProjectMembership, Resource } from '@medplum/fhirtypes';
import { RECORD_EXPORT_TYPES, buildRecordExportPolicy } from '../policies/record-export';
import { ProvisioningError } from './errors';
import { readPracticeProject } from './project-admin';
import { canonical } from './provision';
import type { ExportClient } from './types';

export const RECORD_EXPORT_CLIENT_NAME = 'PracticeAI Record Export (no sign-in)';

export interface RecordExportFile {
  type: string;
  /** Signed URL of the NDJSON file; it works without a token and expires after an hour. Ask again for a new one. */
  url: string;
}

export type RecordExport = { status: 'running' } | { status: 'completed'; transactionTime: string; files: RecordExportFile[] };

const FRESH = { cache: 'reload' } as const;

type WithId<T> = T & { id: string };

async function findOne<T extends Resource>(admin: ExportClient, type: T['resourceType'], query: Record<string, string>): Promise<WithId<T> | undefined> {
  const found = (await admin.searchResources(type, { ...query, _count: '2' }, FRESH)) as unknown as WithId<T>[];
  if (found.length > 1) throw new ProvisioningError(`record export: more than one ${type} matches ${JSON.stringify(query)}; resolve the duplicates manually`);
  return found[0];
}

/** The project's export membership, made on first use and put right when it was changed. */
async function ensureExportMembership(admin: ExportClient, projectId: string): Promise<string> {
  const inProject = { _project: projectId };
  const meta = { project: projectId };

  const wantedPolicy = buildRecordExportPolicy(projectId);
  let policy = await findOne<AccessPolicy>(admin, 'AccessPolicy', { 'name:exact': wantedPolicy.name as string, ...inProject });
  if (!policy) policy = await admin.createResource(wantedPolicy);
  else if (canonical(policy.resource) !== canonical(wantedPolicy.resource) || policy.compartment || policy.basedOn) {
    policy = await admin.updateResource({ ...wantedPolicy, id: policy.id });
  }

  let client = await findOne<ClientApplication>(admin, 'ClientApplication', { 'name:exact': RECORD_EXPORT_CLIENT_NAME, ...inProject });
  const wantedClient: ClientApplication = { resourceType: 'ClientApplication', meta, name: RECORD_EXPORT_CLIENT_NAME, status: 'off' };
  if (!client) client = await admin.createResource(wantedClient);
  else if (client.status !== 'off' || client.secret) await admin.updateResource<ClientApplication>({ ...wantedClient, id: client.id });

  const self = { reference: `ClientApplication/${client.id}` };
  const wanted: ProjectMembership = {
    resourceType: 'ProjectMembership',
    meta,
    project: { reference: `Project/${projectId}` },
    user: self,
    profile: self,
    accessPolicy: { reference: `AccessPolicy/${policy.id}` },
    active: false,
  };
  const membership = await findOne<ProjectMembership>(admin, 'ProjectMembership', { project: `Project/${projectId}`, user: self.reference });
  if (!membership) return (await admin.createResource(wanted)).id;
  if (membership.active !== false || membership.admin || membership.access || membership.accessPolicy?.reference !== wanted.accessPolicy?.reference) {
    await admin.updateResource<ProjectMembership>({ ...wanted, id: membership.id });
  }
  return membership.id;
}

/**
 * Starts the export of one practice's record and answers its job id. Only resources of that project are in it.
 * @param options.types - Only these resource types (default: all of RECORD_EXPORT_TYPES).
 * @param options.since - Only what changed at or after this instant.
 */
export async function startRecordExport(admin: ExportClient, projectId: string, options: { types?: readonly string[]; since?: string } = {}): Promise<string> {
  // The server silently leaves out a type it does not export: refuse it, or the package would look complete.
  const unknown = options.types?.filter((t) => !RECORD_EXPORT_TYPES.includes(t)) ?? [];
  if (unknown.length > 0 || options.types?.length === 0) throw new ProvisioningError(`record export: not exportable: ${unknown.join(', ') || '(no types)'}`);
  await readPracticeProject(admin, projectId);
  const membershipId = await ensureExportMembership(admin, projectId);

  const url = admin.fhirUrl('$export');
  url.searchParams.set('_type', (options.types ?? RECORD_EXPORT_TYPES).join(','));
  if (options.since) url.searchParams.set('_since', options.since);
  const accepted = await admin.startAsyncRequest<OperationOutcome>(url.toString(), {
    headers: { 'x-medplum-on-behalf-of': `ProjectMembership/${membershipId}` },
  });
  const jobId = /\/bulkdata\/export\/([0-9a-f-]{36})$/.exec(accepted?.issue?.[0]?.diagnostics ?? '')?.[1];
  if (!jobId) throw new ProvisioningError('record export: the server did not answer with a job');
  // The guarantee this module exists for, checked rather than assumed.
  await readJob(admin, projectId, jobId);
  return jobId;
}

async function readJob(admin: ExportClient, projectId: string, jobId: string): Promise<AsyncJob> {
  const job = await admin.readResource('AsyncJob', jobId, FRESH);
  if (job.meta?.project !== projectId) throw new ProvisioningError(`record export: AsyncJob/${jobId} is not of Project/${projectId}`);
  return job;
}

/** How far the export is; once completed, a signed URL per file (one NDJSON file per resource type that has data). */
export async function readRecordExport(admin: ExportClient, projectId: string, jobId: string): Promise<RecordExport> {
  const job = await readJob(admin, projectId, jobId);
  if (job.status === 'cancelled' || job.status === 'error') throw new ProvisioningError(`record export: AsyncJob/${jobId} ended as ${job.status}`);
  if (job.status !== 'completed') return { status: 'running' };
  const manifest = await admin.get<{ transactionTime: string; output: RecordExportFile[] }>(admin.fhirUrl('bulkdata', 'export', jobId), FRESH);
  return { status: 'completed', transactionTime: manifest.transactionTime, files: manifest.output };
}

/**
 * Starts the export and waits for it. The server runs it in the process that took the request and does not record a
 * failure, so a job that is not done in time counts as failed: start a new one.
 */
export async function exportRecord(
  admin: ExportClient,
  projectId: string,
  options: { types?: readonly string[]; since?: string; pollMs?: number; timeoutMs?: number } = {},
): Promise<Extract<RecordExport, { status: 'completed' }>> {
  const jobId = await startRecordExport(admin, projectId, options);
  const deadline = Date.now() + (options.timeoutMs ?? 15 * 60_000);
  for (;;) {
    const state = await readRecordExport(admin, projectId, jobId);
    if (state.status === 'completed') return state;
    if (Date.now() > deadline) throw new ProvisioningError(`record export: AsyncJob/${jobId} did not finish in time`);
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 2000));
  }
}
