/**
 * What the provisioning client (a super admin ClientApplication) does to a practice's project after provisioning:
 * change the integration client's secret, end every token it was given, read the signed-content lock setting and turn
 * off people's direct logins (billing docs/specs/practice-provisioning.md PRV-REQ-11, 15, 16, 28).
 *
 * Every call names one practice project and refuses anything outside it: a super admin could write anywhere, these
 * functions do not. Every update carries If-Match, so a change made in between fails with 412 instead of being lost.
 */
import { OperationOutcomeError, getStatus } from '@medplum/core';
import type { ClientApplication, Project, ProjectMembership, Reference, Resource } from '@medplum/fhirtypes';
import { PROVISIONING_SYSTEMS } from '../content/constants';
import { SIGNED_LOCK_PROJECT_SETTING } from '../policies/constants';
import { ProvisioningError } from './errors';
import type { SecretInput } from './secret';
import { suppliedSecret, withoutSecrets } from './secret';
import type { AdminClient } from './types';

type WithId<T> = T & { id: string };

/** A practice's project and its integration ClientApplication. */
export interface IntegrationRef {
  projectId: string;
  clientId: string;
}

const PAGE = 1000;
const FRESH = { cache: 'reload' } as const;

async function searchMemberships(admin: AdminClient, query: Record<string, string>): Promise<WithId<ProjectMembership>[]> {
  const all: WithId<ProjectMembership>[] = [];
  for (;;) {
    const page = await admin.searchResources('ProjectMembership', { ...query, _sort: '_id', _count: String(PAGE), _offset: String(all.length) }, FRESH);
    all.push(...page);
    if (page.length < PAGE) return all;
  }
}

function update<T extends Resource>(admin: AdminClient, resource: WithId<T>): Promise<unknown> {
  return admin.updateResource(resource, { headers: { 'If-Match': `W/"${resource.meta?.versionId ?? ''}"` } });
}

/** The project, only when provisioning made it for a practice: never the Super Admin project or anybody else's. */
export async function readPracticeProject(admin: AdminClient, projectId: string): Promise<WithId<Project>> {
  const project = await admin.readResource('Project', projectId, FRESH);
  if (project.superAdmin || !project.identifier?.some((i) => i.system === PROVISIONING_SYSTEMS.organizationId && i.value)) {
    throw new ProvisioningError(`Project/${projectId} is not a practice project`);
  }
  return project;
}

async function readIntegrationClient(admin: AdminClient, ref: IntegrationRef): Promise<WithId<ClientApplication>> {
  await readPracticeProject(admin, ref.projectId);
  const client = await admin.readResource('ClientApplication', ref.clientId, FRESH);
  if (client.meta?.project !== ref.projectId) throw new ProvisioningError(`ClientApplication/${ref.clientId} is not in Project/${ref.projectId}`);
  return client;
}

// ------------------------------------------------------------------ the integration client's secret

async function writeSecrets(admin: AdminClient, client: WithId<ClientApplication>, secret: string | undefined, retiring: string | undefined): Promise<'updated' | 'unchanged'> {
  if (client.secret === secret && client.retiringSecret === retiring) return 'unchanged';
  const { retiringSecret: _old, ...rest } = client;
  await withoutSecrets([secret, retiring, client.secret, client.retiringSecret], () =>
    update<ClientApplication>(admin, { ...rest, secret, ...(retiring === undefined ? {} : { retiringSecret: retiring }) }),
  );
  return 'updated';
}

/** The client accepts `secret`, and `retiringSecret` beside it (null: nothing else). Repeating changes nothing. */
export async function setIntegrationSecrets(
  admin: AdminClient,
  ref: IntegrationRef,
  secrets: { secret: SecretInput; retiringSecret: SecretInput | null },
): Promise<'updated' | 'unchanged'> {
  const secret = suppliedSecret(secrets.secret);
  // The retiring value was accepted before: it may be older than the rules for a new one.
  const retiring = secrets.retiringSecret === null ? undefined : reveal(secrets.retiringSecret);
  if (retiring === secret) throw new ProvisioningError('the new secret and the retiring secret are the same');
  return writeSecrets(admin, await readIntegrationClient(admin, ref), secret, retiring);
}

/**
 * Gives the client the supplied secret; the one it has now keeps working as `retiringSecret`. Repeating with the same
 * secret changes nothing. An earlier retiring secret, if one is left, stops working here (there is room for one).
 */
export async function rotateIntegrationSecret(admin: AdminClient, ref: IntegrationRef, newSecret: SecretInput): Promise<'updated' | 'unchanged'> {
  const secret = suppliedSecret(newSecret);
  const client = await readIntegrationClient(admin, ref);
  return client.secret === secret ? 'unchanged' : writeSecrets(admin, client, secret, client.secret);
}

/** The retiring secret stops working for new logins. Tokens it already bought live on: see revokeIntegrationTokens. */
export async function clearRetiringSecret(admin: AdminClient, ref: IntegrationRef): Promise<'updated' | 'unchanged'> {
  const client = await readIntegrationClient(admin, ref);
  return writeSecrets(admin, client, client.secret, undefined);
}

function reveal(secret: SecretInput): string {
  const value = typeof secret === 'string' ? secret : secret.reveal();
  if (!value) throw new ProvisioningError('the retiring secret is empty');
  return value;
}

// ------------------------------------------------------------------ the integration client's tokens

/**
 * Ends every login and access token issued to the integration client, at once. Its secrets are not touched: change
 * them first (rotate, then clear the retiring one), or whoever holds the old secret signs in again.
 *
 * The client's `Login` resources cannot be used for this. The server keeps a client-credentials Login in its cache only,
 * never in the database (packages/server/src/fhir/repo.ts `isCacheOnly`), so no search finds them. But it reads the
 * Login's ProjectMembership on every request and refuses the token (401) when that membership is inactive
 * (packages/server/src/oauth/utils.ts `getLoginForAccessToken`). So the client gets a new membership with the same
 * policy, for its next logins, and the one every earlier token hangs on is made inactive.
 *
 * The old membership also stops naming the client as its `user`: the login looks the membership up by user and does not
 * skip inactive ones. It stays as a record (never deleted: the token of a deleted membership is answered 400, not 401, and the billing app signs in again on 401).
 *
 * The new membership comes first, so there is no moment without one. It names the one it follows as its `identifier` and is
 * created only when no membership follows that one yet: calls that run at the same time, or a repeat after an
 * interruption, share it instead of each making its own, and none can end the last one.
 * @returns The memberships ended: none when the client had no active one, and so no working token (nothing is changed).
 */
export async function revokeIntegrationTokens(admin: AdminClient, ref: IntegrationRef): Promise<{ endedMemberships: string[] }> {
  await readIntegrationClient(admin, ref);
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = await searchMemberships(admin, { project: `Project/${ref.projectId}`, user: `ClientApplication/${ref.clientId}` });
    if (!before.some((m) => m.active !== false)) return { endedMemberships: [] };
    if (!(await hasSuccessor(admin, ref, before))) continue; // all of these are being replaced by another call: look again
    for (const m of before) await endMembership(admin, m, ref);
    return { endedMemberships: before.map((m) => m.id) };
  }
  throw new ProvisioningError(`ClientApplication/${ref.clientId}: its memberships keep changing, try again`);
}

const follows = (m: ProjectMembership): string | undefined => m.identifier?.find((i) => i.system === PROVISIONING_SYSTEMS.followsMembership)?.value;

/** An active membership of the client that is not one of `before`, made when there is none. */
async function hasSuccessor(admin: AdminClient, ref: IntegrationRef, before: WithId<ProjectMembership>[]): Promise<boolean> {
  const followed = new Set(before.map(follows));
  for (const last of before.filter((m) => m.active !== false && !followed.has(m.id))) {
    if (!last.accessPolicy && !last.access?.length) {
      throw new ProvisioningError(`ProjectMembership/${last.id} has no AccessPolicy: provision the practice again first`);
    }
    // `admin` is not carried over: no client of a practice is a project admin.
    const next = await admin.createResourceIfNoneExist<ProjectMembership>(
      {
        resourceType: 'ProjectMembership',
        meta: { project: ref.projectId },
        identifier: [{ system: PROVISIONING_SYSTEMS.followsMembership, value: last.id }],
        project: last.project,
        user: last.user,
        profile: last.profile,
        ...(last.accessPolicy ? { accessPolicy: last.accessPolicy } : {}),
        ...(last.access ? { access: last.access } : {}),
        ...(last.userConfiguration ? { userConfiguration: last.userConfiguration } : {}),
      },
      new URLSearchParams({ project: `Project/${ref.projectId}`, identifier: `${PROVISIONING_SYSTEMS.followsMembership}|${last.id}` }).toString(),
    );
    // It may be there already and have ended since: then it is no successor.
    if (next.active !== false && next.user?.reference === last.user?.reference) return true;
  }
  return false;
}

async function endMembership(admin: AdminClient, membership: WithId<ProjectMembership>, ref: IntegrationRef): Promise<void> {
  const ended = (m: ProjectMembership): boolean => m.active === false && !m.user?.reference;
  // Read again after writing: the server answers reads and checks tokens from the same cache, so this is what a token meets.
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await admin.readResource('ProjectMembership', membership.id, FRESH);
    if (ended(current)) return;
    const user: Reference = { display: `Ended: ClientApplication/${ref.clientId}` };
    try {
      await update<ProjectMembership>(admin, { ...current, active: false, admin: undefined, user: user as ProjectMembership['user'] });
    } catch (err) {
      // Somebody else changed it in between (another call of this, most likely): look again.
      if (!(err instanceof OperationOutcomeError && getStatus(err.outcome) === 412)) throw err;
    }
  }
  if (!ended(await admin.readResource('ProjectMembership', membership.id, FRESH))) {
    throw new ProvisioningError(`ProjectMembership/${membership.id} could not be ended: tokens issued before may still work, try again`);
  }
}

// ------------------------------------------------------------------ project facts and people's logins

/** Is the server's signed-content guard on for this practice (`Project.systemSetting` `practiceai-signed-lock`)? */
export async function readSignedLock(admin: AdminClient, projectId: string): Promise<boolean> {
  const project = await readPracticeProject(admin, projectId);
  return project.systemSetting?.some((s) => s.name === SIGNED_LOCK_PROJECT_SETTING && s.valueBoolean === true) ?? false;
}

function isPersonMembership(m: ProjectMembership): boolean {
  return m.user?.reference?.startsWith('User/') ?? false;
}

/** The memberships of people (never of a client or bot) in the practice's project, inactive ones included. */
export async function listPersonMemberships(admin: AdminClient, projectId: string): Promise<WithId<ProjectMembership>[]> {
  await readPracticeProject(admin, projectId);
  return (await searchMemberships(admin, { project: `Project/${projectId}` })).filter(isPersonMembership);
}

/**
 * Nobody signs in to the practice's project directly any more: every person membership is made inactive, which also
 * refuses the tokens they hold. Nothing is deleted, and the Practitioner behind each stays (they signed notes).
 * Repeating changes nothing. The integration client is not touched.
 */
export async function deactivatePersonMemberships(admin: AdminClient, projectId: string): Promise<{ deactivated: string[]; alreadyInactive: string[] }> {
  const result = { deactivated: [] as string[], alreadyInactive: [] as string[] };
  for (const m of await listPersonMemberships(admin, projectId)) {
    if (m.active === false) {
      result.alreadyInactive.push(m.id);
      continue;
    }
    await update<ProjectMembership>(admin, { ...m, active: false });
    result.deactivated.push(m.id);
  }
  return result;
}
