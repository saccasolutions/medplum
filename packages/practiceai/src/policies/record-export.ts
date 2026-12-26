// AccessPolicy of a project `$export` (billing PRV-REQ-63).
//
// The server exports whatever the caller may search. A super admin may search EVERY project, so its own `$export`
// would put all practices into one file. The provisioning client therefore exports on behalf of a membership of the
// practice's project that is bound to this policy (src/provisioning/record-export.ts): the server then builds the
// repository of that one project with that policy.

import type { AccessPolicy } from '@medplum/fhirtypes';

export const RECORD_EXPORT_POLICY_NAME = 'PracticeAI Record Export';

/**
 * Every resource type that can hold a practice's record, read only. An explicit list like the role policies, never
 * '*': a wildcard would put ClientApplication (its secret), Bot, AccessPolicy and Subscription (endpoint headers)
 * into the package. test/provisioning/project-admin.test.ts compares it with the server's type definitions, so a
 * type added by an upstream upgrade is noticed.
 *
 * OperationDefinition is left out as well: it is the FHIR specification's own content, which every project reads from the
 * server's shared "FHIR R4" project. The server itself never exports AuditEvent, Binary, CodeSystem, SearchParameter, StructureDefinition or ValueSet.
 */
export const RECORD_EXPORT_TYPES = [
  // prettier-ignore
  ...('Account ActivityDefinition AdverseEvent AllergyIntolerance Appointment AppointmentResponse Basic ' +
    'BiologicallyDerivedProduct BodyStructure Bundle CapabilityStatement CarePlan CareTeam CatalogEntry ChargeItem ' +
    'ChargeItemDefinition Claim ClaimResponse ClinicalImpression Communication CommunicationRequest ' +
    'CompartmentDefinition Composition ConceptMap Condition Consent Contract Coverage CoverageEligibilityRequest ' +
    'CoverageEligibilityResponse DetectedIssue Device DeviceDefinition DeviceMetric DeviceRequest ' +
    'DeviceUseStatement DiagnosticReport DicomInstance DicomSeries DicomStudy DocumentManifest DocumentReference ' +
    'EffectEvidenceSynthesis Encounter Endpoint EnrollmentRequest EnrollmentResponse EpisodeOfCare EventDefinition ' +
    'Evidence EvidenceVariable ExampleScenario ExplanationOfBenefit FamilyMemberHistory Flag Goal GraphDefinition ' +
    'Group GuidanceResponse HealthcareService ImagingStudy Immunization ImmunizationEvaluation ' +
    'ImmunizationRecommendation ImplementationGuide InsurancePlan Invoice Library Linkage List Location Measure ' +
    'MeasureReport Media Medication MedicationAdministration MedicationDispense MedicationKnowledge ' +
    'MedicationRequest MedicationStatement MedicinalProduct MedicinalProductAuthorization ' +
    'MedicinalProductContraindication MedicinalProductIndication MedicinalProductIngredient ' +
    'MedicinalProductInteraction MedicinalProductManufactured MedicinalProductPackaged ' +
    'MedicinalProductPharmaceutical MedicinalProductUndesirableEffect MessageDefinition MessageHeader ' +
    'MolecularSequence NamingSystem NutritionOrder Observation ObservationDefinition ' +
    'Organization OrganizationAffiliation Patient PaymentNotice PaymentReconciliation Person PlanDefinition ' +
    'Practitioner PractitionerRole Procedure Provenance Questionnaire QuestionnaireResponse RelatedPerson ' +
    'RequestGroup ResearchDefinition ResearchElementDefinition ResearchStudy ResearchSubject RiskAssessment ' +
    'RiskEvidenceSynthesis Schedule ServiceRequest Slot Specimen SpecimenDefinition StructureMap Substance ' +
    'SubstanceNucleicAcid SubstancePolymer SubstanceProtein SubstanceReferenceInformation SubstanceSourceMaterial ' +
    'SubstanceSpecification SupplyDelivery SupplyRequest Task TerminologyCapabilities TestReport TestScript ' +
    'VerificationResult VisionPrescription').split(' '),
];

/**
 * Builds the policy a project `$export` runs under.
 * @param projectId - The practice's Medplum project.
 * @returns The AccessPolicy.
 */
export function buildRecordExportPolicy(projectId: string): AccessPolicy {
  return {
    resourceType: 'AccessPolicy',
    meta: { project: projectId },
    name: RECORD_EXPORT_POLICY_NAME,
    resource: RECORD_EXPORT_TYPES.map((resourceType) => ({ resourceType, interaction: ['search', 'read'] })),
  };
}
