/**
 * What the billing app's provisioning client relies on, against a REAL Medplum server (skipped unless MEDPLUM_BASE_URL is
 * set): billing docs/specs/practice-provisioning.md section 8, fork items 1 to 7. Synthetic data only; two fresh practices
 * per run.
 */
import type { MedplumClient } from '@medplum/core';
import type { Practitioner, Project, ProjectMembership, Provenance, Resource } from '@medplum/fhirtypes';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { beforeAll, describe, expect, test } from 'vitest';
import {
  INTEGRATION_CLIENT_NAME,
  ProvisioningError,
  RECORD_EXPORT_CLIENT_NAME,
  clearRetiringSecret,
  deactivatePersonMemberships,
  exportRecord,
  listPersonMemberships,
  npiWithCheckDigit,
  provisionPractice,
  readRecordExport,
  readSignedLock,
  revokeIntegrationTokens,
  rotateIntegrationSecret,
  startRecordExport,
} from '../../src/provisioning';
import type { IntegrationRef, ProvisionAction, ProvisionPracticeInput, ProvisionResult } from '../../src/provisioning';
import { RECORD_EXPORT_TYPES } from '../../src/policies';
import { addendum, signNote, writeDraftNote } from '../policies/fixture';
import { Actor, passwordLogin } from '../policies/harness';
import { LIVE, clientLogin, superAdminClient } from './live-helpers';

const RUN = randomUUID().slice(0, 8);
const SERVER_LOG = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '.run', 'server.log');
/** 32 random bytes, base64url: what the billing app supplies. */
const newSecret = (): string => randomBytes(32).toString('base64url');

function input(label: string, npiPrefix: string): ProvisionPracticeInput {
  return {
    practiceName: `PracticeAI library test ${label} ${RUN}`,
    organizationId: randomUUID(),
    adminEmail: `admin-${label}-${RUN}@synthetic-pt.example`,
    providers: [{ npi: npiWithCheckDigit(npiPrefix), firstName: 'Pat', lastName: `Synthetic${label}`, email: `pat-${label}-${RUN}@synthetic-pt.example` }],
  };
}

interface Practice {
  input: ProvisionPracticeInput;
  secret: string;
  result: ProvisionResult;
  ref: IntegrationRef;
  actions: ProvisionAction[];
}

describe.skipIf(!LIVE)('the provisioning library (live server)', () => {
  let admin: MedplumClient;
  let a: Practice;
  let b: Practice;

  const provision = async (label: string, npiPrefix: string): Promise<Practice> => {
    const actions: ProvisionAction[] = [];
    const secret = newSecret();
    const given = input(label, npiPrefix);
    const result = await provisionPractice(admin, given, { integrationSecret: secret, onAction: (x) => actions.push(x) });
    return { input: given, secret, result, ref: { projectId: result.projectId as string, clientId: result.integration.clientId as string }, actions };
  };
  const integration = async (p: Practice, secret = p.secret): Promise<Actor> => new Actor(p.input.practiceName, await clientLogin(p.ref.clientId, secret));
  const refusedLogin = (p: Practice, secret: string): Promise<boolean> =>
    clientLogin(p.ref.clientId, secret).then(
      () => false,
      () => true,
    );
  const superAdmin = (): Actor => new Actor('super admin', admin);
  const entries = async (query: string): Promise<Resource[]> => ((await superAdmin().get(query)).body.entry ?? []).map((e: { resource: Resource }) => e.resource);

  beforeAll(async () => {
    admin = await superAdminClient();
    [a, b] = [await provision('A', '192837465'), await provision('B', '564738291')];
  }, 180_000);

  describe('1, 2: a supplied secret, no people, no AI client', () => {
    test('the integration client signs in with the supplied secret, in its own project only', async () => {
      const client = await clientLogin(a.ref.clientId, a.secret);
      expect(client.getActiveLogin()?.project.reference).toBe(`Project/${a.ref.projectId}`);
      expect(a.result.integration).toEqual({ clientId: a.ref.clientId, clientSecret: null, secretSupplied: true });
      expect(inspect([a.result, a.actions], { depth: 10 })).not.toContain(a.secret);
      expect(await refusedLogin(a, b.secret)).toBe(true);
    });

    test('the project holds one client and one membership, and no user', async () => {
      const inA = `_project=${a.ref.projectId}`;
      expect((await entries(`ClientApplication?${inA}`)).map((c) => (c as { name?: string }).name)).toEqual([INTEGRATION_CLIENT_NAME]);
      expect((await entries(`ProjectMembership?project=Project/${a.ref.projectId}`)).map((m) => (m as ProjectMembership).user?.reference)).toEqual([`ClientApplication/${a.ref.clientId}`]);
      expect(await entries(`User?${inA}`)).toEqual([]);
      expect(a.result.providers[0]).toMatchObject({ membershipId: null });
      expect((await entries(`Practitioner?${inA}`)).map((p) => p.id)).toEqual([a.result.providers[0]?.practitionerId]);
    });

    test('again by practice id: the same project and client, nothing written; another secret is refused', async () => {
      const again = await provisionPractice(admin, a.input, { integrationSecret: a.secret });
      expect([again.projectId, again.integration.clientId, again.accessPolicies]).toEqual([a.result.projectId, a.result.integration.clientId, a.result.accessPolicies]);
      expect(again.actions.filter((x) => x.status !== 'unchanged')).toEqual([]);
      await expect(provisionPractice(admin, a.input, { integrationSecret: newSecret() })).rejects.toBeInstanceOf(ProvisioningError);
      expect(await refusedLogin(a, a.secret)).toBe(false);
    });
  });

  describe('5: Provenance beside clinical writes', () => {
    test('a practice made before gets the new policy by provisioning it again, and nothing else changes', async () => {
      const id = b.result.accessPolicies.integration as string;
      const policy = await admin.readResource('AccessPolicy', id, { cache: 'reload' });
      await admin.updateResource({ ...policy, resource: policy.resource?.filter((r) => r.resourceType !== 'Provenance') });
      const write = async () => (await (await integration(b)).create(provenance('Patient/synthetic'))).status;
      expect(await write()).toBe(403);
      const again = await provisionPractice(admin, { practiceName: b.input.practiceName, organizationId: b.input.organizationId }, { loadContent: false });
      expect(again.actions.filter((x) => x.status !== 'unchanged').map((x) => [x.step, x.status])).toEqual([['access-policy:integration', 'updated']]);
      expect(again.integration.clientSecret).toBeNull();
      expect(await write()).toBe(201);
    });

    const provenance = (target: string): Provenance => ({
      resourceType: 'Provenance',
      target: [{ reference: target }],
      recorded: '2026-09-01T10:00:00.000Z',
      agent: [{ who: { identifier: { system: 'https://practiceai.example/fhir/sid/user', value: 'synthetic-user' } } }],
    });

    test('is written in the transaction it belongs to, then never changed or deleted by the integration client', async () => {
      const actor = await integration(a);
      const made = await actor.transaction([
        { fullUrl: 'urn:uuid:7b0f3c52-5f1c-4c39-9b0e-0f6d5a1c2e01', request: { method: 'POST', url: 'Patient' }, resource: { resourceType: 'Patient', name: [{ family: 'Synthetic' }] } },
        { request: { method: 'POST', url: 'Provenance' }, resource: provenance('urn:uuid:7b0f3c52-5f1c-4c39-9b0e-0f6d5a1c2e01') },
      ]);
      expect(made.status).toBe(200);
      const [patient, saved] = made.body.entry.map((e: { resource: Resource }) => e.resource) as [Resource, Provenance & { id: string }];
      expect(saved.target[0]?.reference).toBe(`Patient/${patient.id}`);

      const forged = { ...saved, agent: [{ who: { display: 'somebody else' } }] };
      const path = `Provenance/${saved.id}`;
      const entry = (request: object, resource?: Resource) => ({ resourceType: 'Bundle', type: 'batch', entry: [{ request, ...(resource ? { resource } : {}) }] });
      const refused = {
        put: (await actor.update(forged)).status,
        conditionalPut: (await actor.request('PUT', `Provenance?_id=${saved.id}`, forged)).status,
        patch: (await actor.patch(path, [{ op: 'replace', path: '/recorded', value: '2020-01-01T00:00:00Z' }])).status,
        delete: (await actor.delete(path)).status,
        conditionalDelete: (await actor.delete(`Provenance?_id=${saved.id}`)).status,
        expunge: (await actor.request('POST', `${path}/$expunge`)).status,
        batchPut: Number((await actor.request('POST', '', entry({ method: 'PUT', url: path }, forged))).body.entry[0].response.status),
        batchDelete: Number((await actor.request('POST', '', entry({ method: 'DELETE', url: path }))).body.entry[0].response.status),
        transactionPut: (await actor.transaction([{ request: { method: 'PUT', url: path }, resource: forged }])).status,
      };
      expect(refused).toEqual(Object.fromEntries(Object.keys(refused).map((k) => [k, 403])));
      const graphql = await actor.request('POST', '$graphql', { query: `mutation { ProvenanceDelete(id: "${saved.id}") { id } }` });
      expect(graphql.body.errors?.length ?? 0).toBeGreaterThan(0);

      const history = await superAdmin().get(`${path}/_history`);
      expect(history.body.entry).toHaveLength(1);
      expect((await actor.get(path)).body.agent).toEqual(saved.agent);
    });

    test('does not open signed content: a refused edit takes its Provenance back with it, an addendum keeps it', async () => {
      const actor = await integration(a);
      const author = `Practitioner/${a.result.providers[0]?.practitionerId}`;
      const patient = await actor.create({ resourceType: 'Patient', name: [{ family: 'Synthetic' }] });
      const signed = await signNote(actor, await writeDraftNote(actor, `Patient/${patient.body.id}`, author), author);
      const note = `DocumentReference/${signed.noteDocument.id}`;
      const encounter = `Encounter/${signed.encounter.id}`;

      const count = async (): Promise<number> => (await entries(`Provenance?target=${encounter}&_project=${a.ref.projectId}`)).length;
      const edits = [
        { request: { method: 'PUT', url: encounter }, resource: { ...signed.encounter, status: 'in-progress' } },
        { request: { method: 'PUT', url: note }, resource: { ...signed.noteDocument, description: 'forged' } },
        { request: { method: 'PUT', url: `Procedure/${signed.procedure.id}` }, resource: { ...signed.procedure, status: 'entered-in-error' } },
        { request: { method: 'DELETE', url: note } },
      ];
      for (const edit of edits) {
        const r = await actor.transaction([{ request: { method: 'POST', url: 'Provenance' }, resource: provenance(encounter) }, edit]);
        expect(r.status, JSON.stringify(edit.request)).toBe(403);
      }
      expect(await count()).toBe(0);
      expect((await superAdmin().get(`${note}/_history`)).body.entry).toHaveLength(1);

      const added = await actor.transaction([
        { request: { method: 'POST', url: 'DocumentReference' }, resource: addendum(signed, author) },
        { request: { method: 'POST', url: 'Provenance' }, resource: provenance(encounter) },
      ]);
      expect(added.status).toBe(200);
      expect(await count()).toBe(1);
    });

    test('stays in its own practice', async () => {
      const [actorA, actorB] = [await integration(a), await integration(b)];
      const patientB = await actorB.create({ resourceType: 'Patient', name: [{ family: 'SyntheticB' }] });
      const inB = await actorB.create(provenance(`Patient/${patientB.body.id}`));
      expect(inB.status).toBe(201);
      expect((await actorA.get(`Provenance/${inB.body.id}`)).status).toBe(404);
      expect((await actorA.get(`Provenance?_id=${inB.body.id}`)).body.entry ?? []).toEqual([]);
      expect((await actorA.update({ ...inB.body, recorded: '2020-01-01T00:00:00Z' })).status).toBe(403);
      expect((await actorA.delete(`Provenance/${inB.body.id}`)).status).toBe(404);
      expect((await superAdmin().get(`Provenance/${inB.body.id}/_history`)).body.entry).toHaveLength(1);
      // Named into the other project, it is written into the writer's own.
      const spoofed = await actorA.create({ ...provenance(`Patient/${patientB.body.id}`), meta: { project: b.ref.projectId } });
      expect(spoofed.status).toBe(201);
      expect((await actorB.get(`Provenance/${spoofed.body.id}`)).status).toBe(404);
      expect((await actorA.get(`Patient/${patientB.body.id}`)).status).toBe(404);
    });
  });

  describe('6: the lock setting and the export of one practice', () => {
    test('the setting is read as it is', async () => {
      expect(await readSignedLock(admin, a.ref.projectId)).toBe(true);
      const project = (await admin.readResource('Project', b.ref.projectId, { cache: 'reload' })) as Project;
      await admin.updateResource<Project>({ ...project, systemSetting: [{ name: 'practiceai-signed-lock', valueBoolean: false }] });
      expect(await readSignedLock(admin, b.ref.projectId)).toBe(false);
      await provisionPractice(admin, b.input, { integrationSecret: b.secret });
      expect(await readSignedLock(admin, b.ref.projectId)).toBe(true);
    });

    test('the export has the practice’s record, no other practice’s and no secret; repeated, it reuses its identity', async () => {
      const [actorA, actorB] = [await integration(a), await integration(b)];
      const mine = await actorA.create({ resourceType: 'Patient', name: [{ family: `ExportA${RUN}` }] });
      const theirs = await actorB.create({ resourceType: 'Patient', name: [{ family: `ExportB${RUN}` }] });

      const done = await exportRecord(admin, a.ref.projectId, { pollMs: 200, timeoutMs: 60_000 });
      const files = new Map<string, string>();
      for (const f of done.files) files.set(f.type, await (await fetch(f.url)).text());
      const lines = [...files.values()].flatMap((t) => t.trim().split('\n')).map((l) => JSON.parse(l) as Resource);
      expect(lines.filter((r) => r.meta?.project !== a.ref.projectId).map((r) => `${r.resourceType}/${r.id}`)).toEqual([]);
      expect(files.get('Patient')).toContain(mine.body.id);
      expect([...files.values()].join('')).not.toContain(theirs.body.id);
      expect([...files.keys()]).toEqual(expect.arrayContaining(['Organization', 'Patient', 'Practitioner', 'Provenance', 'Questionnaire']));
      expect([...files.keys()].filter((t) => !RECORD_EXPORT_TYPES.includes(t))).toEqual([]);
      expect([...files.values()].join('')).not.toContain(a.secret);
      const count = (await superAdmin().get(`Patient?_project=${a.ref.projectId}&_total=accurate&_count=0`)).body.total;
      expect(files.get('Patient')?.trim().split('\n')).toHaveLength(count);

      const only = await exportRecord(admin, a.ref.projectId, { types: ['Patient'], since: (mine.body as Resource).meta?.lastUpdated, pollMs: 200 });
      expect(only.files.map((f) => f.type)).toEqual(['Patient']);
      expect((await entries(`ClientApplication?_project=${a.ref.projectId}&name:exact=${encodeURIComponent(RECORD_EXPORT_CLIENT_NAME)}`)).length).toBe(1);
    });

    test('the files stay out of reach of the practice’s own client', async () => {
      const jobId = await startRecordExport(admin, a.ref.projectId, { types: ['Organization'] });
      while ((await readRecordExport(admin, a.ref.projectId, jobId)).status === 'running') await new Promise((r) => setTimeout(r, 100));
      const job = await admin.readResource('AsyncJob', jobId, { cache: 'reload' });
      const file = job.output?.parameter?.[0]?.part?.find((p) => p.name === 'url')?.valueUri as string;
      expect(file).toMatch(/^Binary\//);
      for (const p of [a, b]) {
        const actor = await integration(p);
        expect([403, 404]).toContain((await actor.get(file)).status);
        expect([403, 404]).toContain((await actor.get(`${file}/$presigned-url`)).status);
        expect([403, 404]).toContain((await actor.get(`bulkdata/export/${jobId}`)).status);
      }
      await expect(readRecordExport(admin, b.ref.projectId, jobId)).rejects.toBeInstanceOf(ProvisioningError);
    });

    test('the export identity signs in nowhere, and nobody of a practice can act as it', async () => {
      const [exporter] = (await entries(`ClientApplication?_project=${a.ref.projectId}&name:exact=${encodeURIComponent(RECORD_EXPORT_CLIENT_NAME)}`)) as { id: string; secret?: string; status?: string }[];
      expect(exporter).toMatchObject({ status: 'off' });
      expect(exporter?.secret).toBeUndefined();
      const [membership] = (await entries(`ProjectMembership?user=ClientApplication/${exporter?.id}`)) as ProjectMembership[];
      expect(membership?.active).toBe(false);
      // Even with a secret and switched on by hand, its tokens are refused: the membership is inactive.
      const secret = newSecret();
      await admin.updateResource({ resourceType: 'ClientApplication', meta: { project: a.ref.projectId }, id: exporter?.id, name: RECORD_EXPORT_CLIENT_NAME, status: 'active', secret });
      const res = await fetch(`${process.env.MEDPLUM_BASE_URL?.replace(/\/?$/, '/')}oauth2/token`, {
        method: 'POST',
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: String(exporter?.id), client_secret: secret }),
      });
      const token = ((await res.json()) as { access_token?: string }).access_token;
      expect(await statusWith(token ?? 'none', 'fhir/R4/Patient?_count=1')).toBe(401);
      await exportRecord(admin, a.ref.projectId, { types: ['Organization'], pollMs: 200 });
      const [reset] = (await entries(`ClientApplication?_id=${exporter?.id}`)) as { secret?: string; status?: string }[];
      expect([reset?.status, reset?.secret]).toEqual(['off', undefined]);

      for (const p of [a, b]) {
        const own = (await integration(p)).client.getAccessToken() as string;
        // The server answers every failure to authenticate with 400.
        expect(await statusWith(own, 'fhir/R4/Patient?_count=1', { 'x-medplum-on-behalf-of': `ProjectMembership/${membership?.id}` })).toBe(400);
      }
    });

    test('WHY it runs on behalf of a membership: the provisioning client’s own $export mixes practices', async () => {
      const mixed = await admin.bulkExport('', 'Organization', undefined, { pollStatusOnAccepted: true, pollStatusPeriod: 200 });
      const text = await (await fetch(mixed.output?.[0]?.url as string)).text();
      expect(text).toContain(a.result.practiceOrganizationId);
      expect(text).toContain(b.result.practiceOrganizationId);
    });
  });

  const statusWith = async (token: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<number> =>
    (
      await fetch(`${process.env.MEDPLUM_BASE_URL?.replace(/\/?$/, '/')}${path}`, {
        ...(body ? { method: 'POST', body } : {}),
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/fhir+json' } : {}), ...headers },
      })
    ).status;

  describe('3, 7: a new secret, the old one cleared, every token ended', () => {
    test('scheduled, then emergency: what was issued before is refused with 401, the next login works', async () => {
      const old = a.secret;
      const next = newSecret();
      const issued = [(await integration(a)).client.getAccessToken() as string, (await integration(a)).client.getAccessToken() as string];
      const neighbour = (await integration(b)).client.getAccessToken() as string;

      expect(await rotateIntegrationSecret(admin, a.ref, next)).toBe('updated');
      expect(await rotateIntegrationSecret(admin, a.ref, next)).toBe('unchanged');
      expect([await refusedLogin(a, old), await refusedLogin(a, next)]).toEqual([false, false]);
      issued.push((await integration(a, next)).client.getAccessToken() as string);

      expect(await clearRetiringSecret(admin, a.ref)).toBe('updated');
      expect([await refusedLogin(a, old), await refusedLogin(a, next)]).toEqual([true, false]);
      a.secret = next;

      // The server's own Login resources do not show them (cache only): why the membership is replaced instead.
      expect(await entries(`Login?user=ClientApplication/${a.ref.clientId}`)).toEqual([]);
      for (const token of issued) expect(await statusWith(token, 'fhir/R4/Organization?_count=1')).toBe(200);

      const { endedMemberships } = await revokeIntegrationTokens(admin, a.ref);
      expect(endedMemberships).toHaveLength(1);
      const patient = '{"resourceType":"Patient","name":[{"family":"Synthetic"}]}';
      for (const token of issued) {
        expect(await statusWith(token, 'fhir/R4/Organization?_count=1')).toBe(401);
        expect(await statusWith(token, 'fhir/R4/Patient', {}, patient)).toBe(401);
        expect(await statusWith(token, 'fhir/R4/', {}, `{"resourceType":"Bundle","type":"batch","entry":[{"request":{"method":"GET","url":"Patient"}}]}`)).toBe(401);
        expect(await statusWith(token, 'fhir/R4/$graphql', {}, '{"query":"{ PatientList { id } }"}')).toBe(401);
        expect(await statusWith(token, 'fhir/R4/$export')).toBe(401);
        expect(await statusWith(token, 'auth/me')).toBe(401);
      }
      expect(await statusWith(neighbour, 'fhir/R4/Organization?_count=1')).toBe(200);

      // The same client under the same policy, and only that.
      const actor = await integration(a);
      expect((await actor.create({ resourceType: 'Patient', name: [{ family: 'Synthetic' }] })).status).toBe(201);
      expect((await actor.create({ resourceType: 'Practitioner', name: [{ family: 'Synthetic' }] } as Practitioner)).status).toBe(403);
      expect((await actor.get(`Organization/${b.result.practiceOrganizationId}`)).status).toBe(404);

      // Again and again; provisioning still finds one client with one membership.
      const before = (await integration(a)).client.getAccessToken() as string;
      const others = [await superAdminClient(), await superAdminClient(), admin];
      for (let round = 0; round < 5; round++) await Promise.all(others.map((x) => revokeIntegrationTokens(x, a.ref)));
      expect(await statusWith(before, 'fhir/R4/Organization?_count=1')).toBe(401);
      expect(await entries(`ProjectMembership?user=ClientApplication/${a.ref.clientId}`)).toHaveLength(1);
      expect(await refusedLogin(a, next)).toBe(false);
      const again = await provisionPractice(admin, a.input, { integrationSecret: next });
      expect(again.actions.filter((x) => x.status !== 'unchanged')).toEqual([]);
    });

    test('no request fails while tokens are ended under load: a refused token signs in again once', async () => {
      let client = await integration(b);
      let [done, refetched, failed, stop] = [0, 0, 0, false];
      const load = (async () => {
        while (!stop) {
          let status = (await client.get('Organization?_count=1')).status;
          if (status === 401) {
            refetched++;
            client = await integration(b);
            status = (await client.get('Organization?_count=1')).status;
          }
          if (status === 200) done++;
          else failed++;
        }
      })();
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 100));
        await revokeIntegrationTokens(admin, b.ref);
      }
      await new Promise((r) => setTimeout(r, 200));
      stop = true;
      await load;
      expect(failed).toBe(0);
      expect(done).toBeGreaterThan(5);
      expect(refetched).toBeGreaterThanOrEqual(5);
    });
  });

  describe('4: people’s direct logins', () => {
    test('are turned off with the tokens they hold, in this practice only; the Practitioner stays', async () => {
      const people = async (label: string, prefix: string) => {
        const given = input(label, prefix);
        const r = await provisionPractice(admin, given, { personMemberships: true, loadContent: false });
        const password = `Syn-${randomBytes(18).toString('base64url')}`;
        await admin.post(admin.getBaseUrl() + 'admin/super/setpassword', { email: given.adminEmail, password, projectId: r.projectId });
        const login = () => passwordLogin(given.adminEmail as string, password, r.projectId as string);
        return { r, login, token: (await login()).getAccessToken() as string };
      };
      const [c, d] = [await people('C', '918273645'), await people('D', '645546645')];
      const projectId = c.r.projectId as string;
      expect(await statusWith(c.token, 'fhir/R4/Organization?_count=1')).toBe(200);

      const done = await deactivatePersonMemberships(admin, projectId);
      expect(done.deactivated.sort()).toEqual([c.r.admin.membershipId, c.r.providers[0]?.membershipId].sort());
      expect(await statusWith(c.token, 'fhir/R4/Organization?_count=1')).toBe(401);
      await expect(c.login()).rejects.toThrow();
      expect(await deactivatePersonMemberships(admin, projectId)).toMatchObject({ deactivated: [] });
      expect((await listPersonMemberships(admin, projectId)).map((m) => m.active)).toEqual([false, false]);
      const signer = await admin.readResource('Practitioner', c.r.providers[0]?.practitionerId as string, { cache: 'reload' });
      expect(signer.active).toBe(true);

      const client = await clientLogin(c.r.integration.clientId as string, c.r.integration.clientSecret?.reveal() as string);
      expect(client.getActiveLogin()?.project.reference).toBe(`Project/${projectId}`);
      expect(await statusWith(d.token, 'fhir/R4/Organization?_count=1')).toBe(200);

      // The people's accounts (password hashes) are no part of the practice's record.
      const record = await exportRecord(admin, projectId, { pollMs: 200 });
      expect(record.files.map((f) => f.type).sort()).toEqual(['Organization', 'Practitioner']);
    });
  });

  test('the calls are the provisioning client’s: a practice’s own client can make none of them, for no project', async () => {
    const own = (await integration(a)).client;
    for (const ref of [a.ref, b.ref]) {
      await expect(rotateIntegrationSecret(own, ref, newSecret())).rejects.toThrow();
      await expect(clearRetiringSecret(own, ref)).rejects.toThrow();
      await expect(revokeIntegrationTokens(own, ref)).rejects.toThrow();
      await expect(deactivatePersonMemberships(own, ref.projectId)).rejects.toThrow();
      await expect(readSignedLock(own, ref.projectId)).rejects.toThrow();
      await expect(exportRecord(own, ref.projectId)).rejects.toThrow();
    }
    await expect(provisionPractice(own, a.input, { integrationSecret: a.secret })).rejects.toThrow(/Super Admin/);
    expect(await refusedLogin(a, a.secret)).toBe(false);
  });

  test.skipIf(!existsSync(SERVER_LOG))('no supplied secret is in the server log', () => {
    const log = readFileSync(SERVER_LOG, 'utf8');
    for (const p of [a, b]) expect(log.includes(p.secret)).toBe(false);
  });
});
