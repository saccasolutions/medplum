import type { MedplumClient } from '@medplum/core';
import type { AccessPolicy } from '@medplum/fhirtypes';
import type { OneTimeSecret, SecretInput } from './secret';

/**
 * The MedplumClient surface provisioning uses. Must be authenticated as a
 * member of the Medplum Super Admin project (client credentials of a super
 * admin ClientApplication, or a super admin user login).
 */
export type AdminClient = Pick<
  MedplumClient,
  'searchResources' | 'createResource' | 'createResourceIfNoneExist' | 'updateResource' | 'readResource' | 'post' | 'getBaseUrl'
> &
  Partial<Pick<MedplumClient, 'getProject'>>;

export interface ProviderInput {
  /** 10-digit NPI (check digit validated). Keys the Practitioner inside the project. */
  npi: string;
  firstName: string;
  lastName: string;
  /** The Practitioner's work e-mail. With `personMemberships` the provider is also invited as a project user with the Provider policy. */
  email?: string;
  /** Credential suffix, e.g. "PT", "DPT". */
  suffix?: string;
  /** NUCC taxonomy code (default 225100000X Physical Therapist). */
  taxonomy?: string;
}

export interface ProvisionPracticeInput {
  practiceName: string;
  /** Billing-app organization UUID (the MEDPLUM_PROJECTS key). */
  organizationId: string;
  /** The practice admin's e-mail. Needed only with `personMemberships`; ignored without it. */
  adminEmail?: string;
  adminFirstName?: string;
  adminLastName?: string;
  providers?: ProviderInput[];
  /** Group (type 2) NPI of the practice, optional. */
  groupNpi?: string;
  /** Practice NUCC taxonomy (default 225100000X). */
  taxonomy?: string;
}

/** The calls of a project `$export` beside provisioning's own (src/provisioning/record-export.ts). */
export type ExportClient = AdminClient & Pick<MedplumClient, 'get' | 'fhirUrl' | 'startAsyncRequest'>;

/** Role name -> AccessPolicy (the policies module's buildRolePolicies). */
export type RolePolicyBuilder = (projectId: string) => Record<string, AccessPolicy>;

export interface ProvisionOptions {
  /** Base URL written into the MEDPLUM_PROJECTS entry (default: the admin client's base URL). */
  baseUrl?: string;
  /** Read-only: report what would change, write nothing. */
  dryRun?: boolean;
  /**
   * The integration client's secret, made and kept by the caller (billing PRV-REQ-38 step 3). It is never returned,
   * logged or put in an error. Repeating a run with the same value changes nothing; a value that differs from the
   * client's is refused before anything is written, unless `rotateIntegrationSecret` is set too.
   * Without it the server makes the secret and the result carries it once.
   */
  integrationSecret?: SecretInput;
  /** Give the integration client a new secret: `integrationSecret`, or a generated one. The old one stays valid as retiringSecret. */
  rotateIntegrationSecret?: boolean;
  /**
   * Create Medplum logins for people: the practice admin (`adminEmail`) and every provider with an e-mail. Default
   * false: nobody signs in to Medplum (billing PRV-REQ-26). Without it existing person memberships are left as they are;
   * with it one that was made inactive stays inactive.
   */
  personMemberships?: boolean;
  /** Create the "PracticeAI AI Service" client. Default false. Its AccessPolicy is installed either way. */
  aiServiceClient?: boolean;
  /** Send Medplum invite e-mails (default false: set passwords via the reset flow later). */
  sendInviteEmails?: boolean;
  /** Scope of invited users (default 'project': one login per practice, no cross-project users). */
  userScope?: 'project' | 'server';
  /** Override the AccessPolicy builder (default: ../policies buildRolePolicies). */
  policies?: RolePolicyBuilder;
  /** Load the PT content (default true). */
  loadContent?: boolean;
  /** Receives each action as it happens. Actions never contain secrets. */
  onAction?: (action: ProvisionAction) => void;
}

export type ProvisionStatus = 'created' | 'updated' | 'unchanged' | 'would-create' | 'would-update';

export interface ProvisionAction {
  step: string;
  status: ProvisionStatus;
  /** "Type/id" when known. */
  reference?: string;
  detail?: string;
}

export interface ProvisionedProvider {
  npi: string;
  practitionerId: string | null;
  membershipId: string | null;
}

/** One MEDPLUM_PROJECTS entry (billing src/lib/server/config.ts MedplumProjectEnv). */
export interface MedplumProjectEnv {
  projectId: string;
  clientId: string;
  clientSecret: string;
  baseUrl?: string;
}

export interface ProvisionResult {
  organizationId: string;
  dryRun: boolean;
  projectId: string | null;
  practiceOrganizationId: string | null;
  /** Role -> AccessPolicy id. */
  accessPolicies: Record<string, string | null>;
  integration: {
    clientId: string | null;
    /** Present only when a secret was issued by this run (new client or rotation, no supplied secret). Redacted in JSON/inspect. */
    clientSecret: OneTimeSecret | null;
    /** The caller supplied the secret and the client has it now; it is not repeated here. */
    secretSupplied: boolean;
  };
  /** null: not created (the default). */
  aiService: { clientId: string | null };
  /** null ids: no practice admin login (the default). */
  admin: { email: string | null; practitionerId: string | null; membershipId: string | null };
  providers: ProvisionedProvider[];
  content: { reference: string | null; url: string; version: string }[];
  baseUrl: string;
  actions: ProvisionAction[];
}
