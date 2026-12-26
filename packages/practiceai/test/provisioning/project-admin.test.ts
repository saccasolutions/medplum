/** The provisioning client's calls after provisioning, on the in-memory server; library.live.test.ts proves them on a real one. */
import { getResourceTypes, indexStructureDefinitionBundle, projectAdminResourceTypes, protectedResourceTypes } from '@medplum/core';
import { readJson } from '@medplum/definitions';
import type { Bundle, ClientApplication, Project, ProjectMembership, StructureDefinition } from '@medplum/fhirtypes';
import { inspect } from 'node:util';
import { beforeEach, describe, expect, test } from 'vitest';
import { RECORD_EXPORT_TYPES, buildRecordExportPolicy } from '../../src/policies';
import {
  ProvisioningError,
  clearRetiringSecret,
  deactivatePersonMemberships,
  exportRecord,
  provisionPractice,
  readSignedLock,
  revokeIntegrationTokens,
  rotateIntegrationSecret,
  setIntegrationSecrets,
} from '../../src/provisioning';
import type { AdminClient, ExportClient, IntegrationRef } from '../../src/provisioning';
import { FakeAdmin } from './fake-admin';

const A = 'synthetic-supplied-secret-a-0000000000001';
const B = 'synthetic-supplied-secret-b-0000000000001';
const C = 'synthetic-supplied-secret-c-0000000000001';

let fake: FakeAdmin;
let admin: AdminClient;
let ref: IntegrationRef;
let other: IntegrationRef;

async function practice(organizationId: string): Promise<IntegrationRef> {
  const r = await provisionPractice(
    admin,
    { practiceName: 'Synthetic', organizationId, adminEmail: `admin@${organizationId.slice(0, 8)}.example` },
    { integrationSecret: A, personMemberships: true, aiServiceClient: true },
  );
  return { projectId: r.projectId as string, clientId: r.integration.clientId as string };
}

const client = (): ClientApplication => fake.store.get(`ClientApplication/${ref.clientId}`) as ClientApplication;
const memberships = (query: Record<string, string>): ProjectMembership[] => fake.search('ProjectMembership', query) as ProjectMembership[];

beforeEach(async () => {
  fake = new FakeAdmin();
  admin = fake.client();
  ref = await practice('3b0f6f0e-8a57-4a39-9a55-2f2d8d5d0c11');
  other = await practice('9d7c7a9e-3a4b-4c55-8d66-777788889999');
});

describe('the integration secret', () => {
  test('rotate with a supplied secret, then clear the retiring one; repeating each changes nothing', async () => {
    expect(await rotateIntegrationSecret(admin, ref, { reveal: () => B })).toBe('updated');
    expect(client()).toMatchObject({ secret: B, retiringSecret: A });
    expect(await rotateIntegrationSecret(admin, ref, B)).toBe('unchanged');
    expect(client()).toMatchObject({ secret: B, retiringSecret: A });
    expect(await clearRetiringSecret(admin, ref)).toBe('updated');
    expect(client().secret).toBe(B);
    expect(client()).not.toHaveProperty('retiringSecret');
    expect(await clearRetiringSecret(admin, ref)).toBe('unchanged');
  });

  test('set both at once, as the billing app does', async () => {
    expect(await setIntegrationSecrets(admin, ref, { secret: B, retiringSecret: A })).toBe('updated');
    expect(await setIntegrationSecrets(admin, ref, { secret: B, retiringSecret: A })).toBe('unchanged');
    expect(await setIntegrationSecrets(admin, ref, { secret: B, retiringSecret: null })).toBe('updated');
    expect(client()).not.toHaveProperty('retiringSecret');
    await expect(setIntegrationSecrets(admin, ref, { secret: B, retiringSecret: B })).rejects.toBeInstanceOf(ProvisioningError);
  });

  test('a change made in between is not overwritten, and the error names no secret', async () => {
    const racing = Object.create(admin) as AdminClient;
    racing.readResource = (async (type: 'ClientApplication', id: string) => {
      const found = await admin.readResource(type, id);
      if (type === 'ClientApplication') await admin.updateResource({ ...found, description: 'changed by hand' });
      return found;
    }) as AdminClient['readResource'];
    const error = await rotateIntegrationSecret(racing, ref, C).catch((e: unknown) => e);
    expect(String(error)).toMatch(/precondition/i);
    expect(inspect(error, { depth: 10 })).not.toMatch(new RegExp(`${A}|${C}`));
    expect(client().secret).toBe(A);
  });
});

describe('ending the integration client’s tokens', () => {
  test('one new membership with the same policy; the old one is inactive and no longer found by the client', async () => {
    const [old] = memberships({ user: `ClientApplication/${ref.clientId}` });
    expect(await revokeIntegrationTokens(admin, ref)).toEqual({ endedMemberships: [old?.id] });
    const [fresh, ...more] = memberships({ user: `ClientApplication/${ref.clientId}` });
    expect(more).toEqual([]);
    expect(fresh?.id).not.toBe(old?.id);
    expect(fresh).toMatchObject({ accessPolicy: old?.accessPolicy, profile: old?.profile, project: old?.project });
    expect(fresh?.active).not.toBe(false);
    expect(fake.store.get(`ProjectMembership/${old?.id}`)).toMatchObject({ active: false, user: { display: `Ended: ClientApplication/${ref.clientId}` } });
    // The other practice, this one's people and its AI client keep theirs.
    expect((fake.all('ProjectMembership') as ProjectMembership[]).filter((m) => m.active === false)).toHaveLength(1);
    // Provisioning again finds one membership and changes nothing.
    const settled = fake.writes;
    await provisionPractice(admin, { practiceName: 'Synthetic', organizationId: '3b0f6f0e-8a57-4a39-9a55-2f2d8d5d0c11' }, { integrationSecret: A });
    expect(fake.writes).toBe(settled);
  });

  test('interrupted at any write, a repeat ends everything issued before it', async () => {
    const old = memberships({ user: `ClientApplication/${ref.clientId}` })[0]?.id;
    const dying = Object.create(admin) as AdminClient;
    dying.updateResource = () => Promise.reject(new Error('the process died'));
    await expect(revokeIntegrationTokens(dying, ref)).rejects.toThrow('the process died');
    expect(memberships({ user: `ClientApplication/${ref.clientId}` })).toHaveLength(2);
    expect((await revokeIntegrationTokens(admin, ref)).endedMemberships).toContain(old);
    expect(memberships({ user: `ClientApplication/${ref.clientId}` })).toHaveLength(1);
  });

  test('several at once, in any order of their calls, leave exactly one active membership', async () => {
    // Every call waits a pseudo-random number of turns first, so the calls of the revocations interleave differently per seed.
    for (let seed = 1; seed <= 300; seed++) {
      let state = seed;
      const slow = (): AdminClient =>
        new Proxy(admin, {
          get: (target, prop) => {
            const value = Reflect.get(target, prop) as unknown;
            if (typeof value !== 'function') return value;
            return async (...args: unknown[]) => {
              state = (state * 48271) % 2147483647;
              for (let turns = state % 40; turns > 0; turns--) await Promise.resolve();
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          },
        });
      const issuedOn = memberships({ user: `ClientApplication/${ref.clientId}` }).map((m) => m.id as string);
      const results = await Promise.allSettled([1, 2, 3].map(() => revokeIntegrationTokens(slow(), ref)));
      const left = memberships({ user: `ClientApplication/${ref.clientId}` }).filter((m) => m.active !== false);
      expect(left, `seed ${seed}`).toHaveLength(1);
      expect(issuedOn).not.toContain(left[0]?.id);
      expect(results.map((r) => r.status), `seed ${seed}`).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
    }
  });

  test('a client that was cut off stays cut off', async () => {
    const [m] = memberships({ user: `ClientApplication/${ref.clientId}` });
    await admin.updateResource({ ...(m as ProjectMembership), active: false });
    const settled = fake.writes;
    expect(await revokeIntegrationTokens(admin, ref)).toEqual({ endedMemberships: [] });
    expect(fake.writes).toBe(settled);
  });

  test('a membership without a policy is not copied', async () => {
    const [m] = memberships({ user: `ClientApplication/${ref.clientId}` });
    await admin.updateResource({ ...(m as ProjectMembership), accessPolicy: undefined });
    await expect(revokeIntegrationTokens(admin, ref)).rejects.toThrow(/no AccessPolicy/);
  });
});

describe('the project', () => {
  test('the signed-content lock setting is read as it is', async () => {
    expect(await readSignedLock(admin, ref.projectId)).toBe(true);
    const project = fake.store.get(`Project/${ref.projectId}`) as Project & { id: string };
    for (const systemSetting of [undefined, [], [{ name: 'practiceai-signed-lock', valueBoolean: false }], [{ name: 'practiceai-signed-lock', valueString: 'true' }]]) {
      fake.store.set(`Project/${ref.projectId}`, { ...project, systemSetting } as never);
      expect(await readSignedLock(admin, ref.projectId)).toBe(false);
    }
  });

  test('people’s memberships are made inactive, in this project only; clients keep theirs', async () => {
    const done = await deactivatePersonMemberships(admin, ref.projectId);
    expect(done.deactivated).toHaveLength(1);
    const inactive = (fake.all('ProjectMembership') as ProjectMembership[]).filter((m) => m.active === false);
    expect(inactive.map((m) => [m.id, m.project?.reference, m.user?.reference?.split('/')[0]])).toEqual([[done.deactivated[0], `Project/${ref.projectId}`, 'User']]);
    expect(await deactivatePersonMemberships(admin, ref.projectId)).toEqual({ deactivated: [], alreadyInactive: done.deactivated });
  });

  test('another practice’s client, the Super Admin project and a project that is no practice are refused', async () => {
    fake.store.set('Project/super', { resourceType: 'Project', id: 'super', superAdmin: true, identifier: (fake.store.get(`Project/${ref.projectId}`) as Project).identifier });
    fake.store.set('Project/plain', { resourceType: 'Project', id: 'plain' });
    const settled = fake.writes;
    for (const bad of [{ ...ref, clientId: other.clientId }, { ...ref, projectId: 'super' }, { ...ref, projectId: 'plain' }]) {
      await expect(rotateIntegrationSecret(admin, bad, B)).rejects.toBeInstanceOf(ProvisioningError);
      await expect(clearRetiringSecret(admin, bad)).rejects.toBeInstanceOf(ProvisioningError);
      await expect(revokeIntegrationTokens(admin, bad)).rejects.toBeInstanceOf(ProvisioningError);
    }
    for (const id of ['super', 'plain']) {
      await expect(deactivatePersonMemberships(admin, id)).rejects.toBeInstanceOf(ProvisioningError);
      await expect(readSignedLock(admin, id)).rejects.toBeInstanceOf(ProvisioningError);
      await expect(exportRecord(admin as ExportClient, id)).rejects.toBeInstanceOf(ProvisioningError);
    }
    expect(fake.writes).toBe(settled);
  });
});

describe('the export policy', () => {
  test('names every type a record can hold, and nothing with a credential in it', () => {
    indexStructureDefinitionBundle(readJson('fhir/r4/profiles-types.json') as Bundle<StructureDefinition>);
    indexStructureDefinitionBundle(readJson('fhir/r4/profiles-resources.json') as Bundle<StructureDefinition>);
    indexStructureDefinitionBundle(readJson('fhir/r4/profiles-medplum.json') as Bundle<StructureDefinition>);
    // packages/server/src/fhir/operations/export.ts leaves these out by itself.
    const notByTheServer = ['Binary', 'CodeSystem', 'SearchParameter', 'StructureDefinition', 'ValueSet', 'BulkDataExport', 'AsyncJob', 'AuditEvent', ...protectedResourceTypes];
    const left = new Set<string>([...notByTheServer, ...RECORD_EXPORT_TYPES]);
    expect(getResourceTypes().filter((t) => !left.has(t)).sort()).toEqual(
      // Configuration and credentials, messages that are no records, and the specification's own definitions.
      ['AccessPolicy', 'Agent', 'Bot', 'ClientApplication', 'OperationDefinition', 'OperationOutcome', 'Parameters', 'SmartAppLaunch', 'SmartHealthLink', 'Subscription', 'SubscriptionStatus', 'UserConfiguration', ...projectAdminResourceTypes].sort(),
    );
    expect(RECORD_EXPORT_TYPES.filter((t) => !(getResourceTypes() as string[]).includes(t))).toEqual([]);
  });

  test('only reads', () => {
    for (const entry of buildRecordExportPolicy('p').resource ?? []) expect(entry).toEqual({ resourceType: entry.resourceType, interaction: ['search', 'read'] });
  });

  test('a type that cannot be exported is refused, not left out', async () => {
    for (const types of [['Patient', 'ClientApplication'], ['Binary'], ['patient'], []]) {
      await expect(exportRecord(admin as ExportClient, ref.projectId, { types })).rejects.toThrow(/not exportable/);
    }
  });
});
