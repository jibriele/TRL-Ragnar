/**
 * Domain Model — Trisakti Route Lab: Master Distance Calculator
 * Single source of truth for workbook import, 10-slot backend API Key Manager,
 * 4-layer cache-first engine, mode/geographic intelligence, geodesic distance audit,
 * Respondent-First Distance-Second routing, IndexedDB persistence, and 6-sheet Excel export.
 */

export const APP_NAME = 'Trisakti Route Lab — Master Distance Calculator';
export const POLICY_VERSION = 'v3.1-respondent-first-distance-second';
export const ALGORITHM_VERSION = 'v3.2.0';
export const PROVIDER_SCHEMA_VERSION = 'gmp-routes-v2-places-v1';
export const CACHE_SCHEMA_VERSION = 'cache-v3.2';
export const TRANSIT_REGISTRY_VERSION = 'jabodetabek-transit-2026-12-02-ragnar';
export const DEFAULT_CACHE_TTL_DAYS = 30; // Google Maps Platform 30-day caching compliance limit

// ============================================================================
// 0. 10-SLOT BACKEND API KEY MANAGER & PHYSICAL LOG TYPES
// ============================================================================

export const API_SLOT_IDS = [
  'SLOT_01',
  'SLOT_02',
  'SLOT_03',
  'SLOT_04',
  'SLOT_05',
  'SLOT_06',
  'SLOT_07',
  'SLOT_08',
  'SLOT_09',
  'SLOT_10',
] as const;

export type ApiSlotId = (typeof API_SLOT_IDS)[number];

export type ApiSlotStatus =
  | 'BELUM_DIISI'
  | 'TERSIMPAN'
  | 'AKTIF'
  | 'CADANGAN'
  | 'KONEKSI_GAGAL'
  | 'KEY_TIDAK_VALID'
  | 'API_BELUM_AKTIF'
  | 'BILLING_BERMASALAH'
  | 'KUOTA_HABIS'
  | 'PERLU_PEMERIKSAAN';

export type ApiConnectionStatus =
  | 'CONNECTED'
  | 'INVALID KEY'
  | 'API NOT ENABLED'
  | 'BILLING ERROR'
  | 'QUOTA EXCEEDED'
  | 'CONNECTION ERROR'
  | 'SAVED'
  | 'EMPTY';

export type ApiSlotKeySource = 'SECRET_MANAGER' | 'ENV_VAR' | 'NONE';

export interface SecretManagerHealthView {
  configured: boolean;
  ready: boolean;
  providerName: string;
  projectId: string | null;
  secretPrefix: string;
  authMode: 'SERVICE_ACCOUNT_JSON' | 'ADC_METADATA' | 'UNCONFIGURED' | 'CUSTOM_TEST_STORE';
  message: string;
  setupSteps: string[];
  checkedAt: string;
}

export type ApiServiceProbeState = 'UNTESTED' | 'OK' | 'FAILED' | 'NOT_ENABLED' | 'BILLING_DISABLED' | 'QUOTA_EXCEEDED';

export interface ApiServiceProbeResult {
  service: 'PLACES_API_NEW' | 'ROUTES_API_V2';
  state: ApiServiceProbeState;
  errorCode: ProviderErrorCategory | null;
  message: string;
  latencyMs: number | null;
  testedAt: string | null;
}

export interface ApiSlotPublicView {
  slotId: ApiSlotId;
  slotNumber: number; // 1..10
  alias: string;
  projectLabel: string;
  envVarName: string;
  fallbackEnvVarName: string | null;
  secretNameHint: string; // Non-secret Secret Manager resource ID hint
  priority: number; // 1..10
  isConfigured: boolean;
  isActive: boolean;
  keySource: ApiSlotKeySource;
  maskedKeyHint: string | null; // Strictly `••••••••ABCD` — NEVER full key!
  status: ApiSlotStatus;
  connectionStatus: ApiConnectionStatus;
  updatedAt: string | null;
  lastTestedAt: string | null;
  placesProbe: ApiServiceProbeResult;
  routesProbe: ApiServiceProbeResult;
  lastErrorCategory: ProviderErrorCategory | null;
  lastErrorMessage: string | null;
  physicalPlacesRequests: number;
  physicalRoutesRequests: number;
  sameProjectGroupWarning: string | null;
}

export interface SlotSwitchAuditRecord {
  id: string;
  timestamp: string;
  fromSlotId: ApiSlotId | null;
  fromSlotAlias: string;
  toSlotId: ApiSlotId;
  toSlotAlias: string;
  toProjectLabel: string;
  reason: string;
  resumedJobCount: number;
  preservedCompletedCount: number;
}

export interface PhysicalApiLogRecord {
  id: string;
  correlationId: string;
  timestamp: string;
  routeGroupId: string | null;
  segmentId: string | null;
  slotId: ApiSlotId | null;
  slotAlias: string;
  projectLabel: string;
  service: 'PLACES_API_NEW' | 'ROUTES_API_V2' | 'ROUTE_MATRIX_V2' | 'HEALTH_TEST';
  operation: string;
  cacheOutcome: 'HIT_SEED' | 'HIT_IDB' | 'HIT_PLACE' | 'MISS' | 'TEST_PROBE' | 'DRY_RUN_INTERNAL';
  retryCount: number;
  durationMs: number;
  httpStatus: number | null;
  providerErrorCode: ProviderErrorCategory | null;
  actuallySentToGoogle: boolean;
  physicalRequestCount: number; // 1 if actually sent, 0 otherwise
  note: string; // Strictly scrubbed of secrets & PII
}

export interface ApiSlotsSummaryResponse {
  maxSlots: 10;
  activeSlotId: ApiSlotId;
  filledCount: number;
  activeReadyCount: number;
  standbyCount: number;
  visibleSlotIds: ApiSlotId[];
  secretManager: SecretManagerHealthView;
  failoverPolicy: {
    safeFailoverEnabled: boolean;
    forbidRotationForQuotaOrBilling: boolean;
    nextEligibleStandbySlotId: ApiSlotId | null;
    policyNote: string;
  };
  sameProjectConflictLabels: string[];
  slots: ApiSlotPublicView[];
  switchAuditLog: SlotSwitchAuditRecord[];
  totals: {
    physicalPlacesRequests: number;
    physicalRoutesRequests: number;
    physicalMatrixRequests: number;
    totalPhysicalRequests: number;
    failedPhysicalRequests: number;
    retriedPhysicalRequests: number;
  };
}

// ============================================================================
// 1. WORKBOOK IMPORT & COLUMN MAPPING
// ============================================================================

export type LogicalColumnRole =
  | 'respondentId'
  | 'originRaw'
  | 'subdistrict'
  | 'cityRegency'
  | 'modePrimary'
  | 'modeOutbound1'
  | 'modeOutboundTransit'
  | 'modeReturnIgnored'
  | 'energyCategory'
  | 'weeklyFrequency';

export interface ColumnMappingConfidence {
  role: LogicalColumnRole;
  columnName: string | null;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW' | 'NONE';
  reason: string;
  matchedAlias?: string;
}

export interface DetectedSheetCandidate {
  sheetName: string;
  headerRowIndex: number; // 0-based index in sheet matrix
  headers: string[];
  dataRowCount: number;
  score: number;
  columnMappings: Record<LogicalColumnRole, ColumnMappingConfidence>;
  additionalOutboundModeColumns: string[];
  piiColumnsDetected: string[];
  previewRows: Record<string, string>[];
}

export interface WorkbookImportMetadata {
  datasetFingerprint: string;
  fileName: string;
  fileSizeBytes: number;
  fileExtension: 'xlsx' | 'xls' | 'csv';
  importedAt: string;
  sheetNames: string[];
  selectedSheetName: string;
  headerRowIndex: number;
  originalHeaders: string[];
  hasAmbiguousSheetChoice: boolean;
  sheetCandidates: DetectedSheetCandidate[];
  hasMacrosOrComplexFeaturesWarning: string | null;
  columnMappings: Record<LogicalColumnRole, ColumnMappingConfidence>;
  additionalOutboundModeColumns: string[];
  piiColumnsDetected: string[];
  dataQualitySummary: DataQualitySummary;
}

export interface DataQualitySummary {
  totalDataRows: number;
  generatedIdCount: number;
  duplicateIdCount: number;
  emptyOriginCount: number;
  genericOriginCount: number;
  emptyModeCount: number;
  modeConflictCount: number;
  warnings: string[];
}

export interface NormalizedRespondentRow {
  rowIndex: number; // 0-based order in source sheet (immutable order preserved on export)
  sourceRowNumber: number; // 1-based Excel row number
  respondentId: string; // ID_Master or deterministic ROW-000001
  idWasGenerated: boolean;
  hasDuplicateId: boolean;
  /** Original raw cell map — NEVER mutated */
  rawCells: Record<string, string>;
  /** Internal normalized copies for routing (PII stripped) */
  originRaw: string;
  subdistrictRaw: string;
  cityRegencyRaw: string;
  modePrimaryRaw: string;
  modeOutbound1Raw: string;
  modeOutboundTransitRaw: string;
  modeOutboundExtraColumns: string[];
  /** Stored read-only for audit; NEVER used for outbound routing */
  modeReturnIgnoredRaw: string;
  energyCategoryRaw: string;
  weeklyFrequencyRaw: string;
  /** Derived intelligence */
  modePlan: RespondentModePlan;
  geoResolution: GeographicResolution;
  routeGroupId: string;
  routeFingerprint: string;
}

// ============================================================================
// 2. MODE & TRANSIT SERVICE INTELLIGENCE
// ============================================================================

export type CanonicalModeId =
  | 'KRL_COMMUTER'
  | 'MRT_JAKARTA'
  | 'LRT_JAKARTA'
  | 'LRT_JABODEBEK'
  | 'KA_ANTARKOTA'
  | 'RAIL_GENERIC'
  | 'TRANSJAKARTA'
  | 'MIKROTRANS'
  | 'JAKLINGKO'
  | 'ANGKOT'
  | 'BUS_UMUM'
  | 'BUS_ANTARKOTA'
  | 'TRANSIT_GENERIC'
  | 'MOBIL_PRIBADI'
  | 'SEPEDA_MOTOR'
  | 'OJOL_MOTOR'
  | 'TAKSI_ONLINE'
  | 'TAKSI_KONVENSIONAL'
  | 'BAJAJ'
  | 'KENDARAAN_PRIBADI_GENERIK'
  | 'RIDE_HAILING_GENERIK'
  | 'JALAN_KAKI'
  | 'SEPEDA'
  | 'UNKNOWN';

export type ProviderTravelMode = 'DRIVE' | 'TWO_WHEELER' | 'TRANSIT' | 'WALK' | 'BICYCLE';

export type ModeDecisionCategory = 'EXPLICIT' | 'INFERRED' | 'AMBIGUOUS' | 'UNRESOLVED';

export type ConfidenceLevel = 'HIGH' | 'MEDIUM' | 'LOW';

export type ModeSegmentRole =
  | 'ACCESS_FEEDER'
  | 'MAIN_MODE'
  | 'TRANSFER_MODE'
  | 'EGRESS_MODE'
  | 'UNVERIFIED_ROLE';

export type ModeGranularRole =
  | 'PRIVATE_FEEDER'
  | 'PUBLIC_TRANSPORT_FEEDER'
  | 'PUBLIC_TRANSPORT_TRUNK'
  | 'PUBLIC_TRANSPORT_TRANSFER'
  | 'PRIVATE_EGRESS'
  | 'SINGLE_MAIN_MODE'
  | 'UNVERIFIED_ROLE';

export type RespondentQueueStatus =
  | 'MODE_CLASSIFIED'
  | 'ROUTE_READY'
  | 'CLASSIFIED_READY'
  | 'QUEUED'
  | 'PROCESSING'
  | 'COMPLETED_VALID'
  | 'COMPLETED_PROXY_ESTIMATE'
  | 'PARTIAL_RESULT'
  | 'REVIEW_REQUIRED'
  | 'FAILED_RETRYABLE'
  | 'FAILED_FINAL'
  | 'SKIPPED_INVALID_ORIGIN';

export type MainModeCategory =
  | 'ANGKUTAN_UMUM_MASSAL'
  | 'ANGKUTAN_UMUM_LOKAL'
  | 'KENDARAAN_PRIBADI'
  | 'RIDE_HAILING_TAKSI'
  | 'NON_MOTORIS'
  | 'AMBIGU_PERLU_REVIEW'
  | 'TIDAK_DIKETAHUI';

export type TravelPattern = 'TUNGGAL' | 'MULTIMODA' | 'PERLU_REVIEW';

export interface TransitServiceDefinition {
  serviceId: string;
  canonicalModeId: CanonicalModeId;
  name: string;
  operator: string;
  aliases: string[];
  providerVehicleClasses: Array<
    'HEAVY_RAIL' | 'COMMUTER_TRAIN' | 'SUBWAY' | 'LIGHT_RAIL' | 'RAIL' | 'BUS' | 'SHARE_TAXI'
  >;
  corridorRegions: string[];
  requiredEvidenceTokens: string[];
  source: string;
  updatedAt: string;
  licenseNote: string;
  verificationGuidance: string;
}

export interface ModeSegmentPlan {
  segmentIndex: number; // 1-based
  rawSegmentText: string;
  canonicalModeId: CanonicalModeId;
  canonicalLabel: string;
  serviceCategory: string;
  segmentRole: ModeSegmentRole;
  granularRole?: ModeGranularRole;
  serviceId: string | null;
  providerTravelMode: ProviderTravelMode | null;
  isTransit: boolean;
  isTechnicalNetworkProxy: boolean;
  networkProxyNote: string | null;
  requiresServiceVerification: boolean;
  unselectedPipeAlternatives: string[];
}

export interface RespondentModePlan {
  modeRaw: string;
  modeSourceSummary: string;
  /** 10 explicit mode classification fields (Access/Main/Transfer/Egress separation) */
  raw_mode_response: string;
  normalized_mode_chain: string[];
  access_mode: string | null;
  main_mode: string | null;
  transfer_mode: string | null;
  egress_mode: string | null;
  main_mode_category: MainModeCategory;
  travel_pattern: TravelPattern;
  mode_classification_confidence: ConfidenceLevel;
  classification_reason: string;
  /** Granular 5-role separation & preserved public transport chain (Phase 2) */
  isMultimodalPublicTransport?: boolean;
  mainModeGroupLabel?: string | null;
  public_transport_chain?: string[];
  private_feeder_mode?: string | null;
  public_transport_feeder_mode?: string | null;
  public_transport_trunk_mode?: string | null;
  public_transport_transfer_mode?: string | null;
  private_egress_mode?: string | null;
  /** Canonical IDs derived from role classification (never assumes segments[0] is main mode) */
  primaryMainModeId: CanonicalModeId;
  mainModeIds: CanonicalModeId[];
  accessModeId: CanonicalModeId | null;
  transferModeIds: CanonicalModeId[];
  egressModeId: CanonicalModeId | null;
  decisionCategory: ModeDecisionCategory;
  confidence: ConfidenceLevel;
  reason: string;
  evidence: string[];
  segments: ModeSegmentPlan[];
  isMultimodal: boolean;
  unselectedPipeAlternatives: string[];
  pipePolicyNote: string | null;
  ambiguousDelimiters: string[];
  hasColumnConflict: boolean;
  conflictNote: string | null;
  returnColumnIgnored: boolean;
  reviewReason: string | null;
}

// ============================================================================
// 3. GEOGRAPHIC INTELLIGENCE & ORIGIN PRECISION
// ============================================================================

export type OriginPrecisionClass =
  | 'EXACT_ADDRESS'
  | 'PLACE_SPECIFIC'
  | 'SUBDISTRICT_PROXY'
  | 'CITY_PROXY'
  | 'UNRESOLVED';

export interface CanonicalPlace {
  placeId: string;
  displayName: string;
  formattedAddress: string;
  lat: number;
  lng: number;
  precision: OriginPrecisionClass;
  source:
    | 'GOOGLE_PLACES_API'
    | 'GOOGLE_GEOCODING_API'
    | 'SEED_CACHE_GOOGLE_PLACES'
    | 'ADMIN_REGISTRY_PENDING_API'
    | 'USER_SELECTED'
    | 'DRY_RUN_MOCK';
  retrievedAt: string;
  expiresAt: string; // 30-day compliance limit for provider geospatial fields
}

export interface GeographicResolution {
  originRawCombined: string;
  normalizedQuery: string;
  streetOrLandmark: string;
  kelurahan: string;
  kecamatan: string;
  kotaKabupaten: string;
  provinsi: string;
  precisionClass: OriginPrecisionClass;
  isProxy: boolean;
  proxyMethodNote: string | null;
  isHomonymAmbiguous: boolean;
  homonymWarning: string | null;
  isBlockedPlaceholder: boolean;
  blockReason: string | null;
  confidence: ConfidenceLevel;
  evidenceSource: string;
  requiresReview: boolean;
  reviewReason: string | null;
}

// ============================================================================
// 4. ROUTING POLICY, DISTANCE VALIDATION, CANDIDATES, SEGMENTS & RESULTS
// ============================================================================

export type DepartureTimeProfileMode =
  | 'UNSPECIFIED_PROVIDER_DEFAULT'
  | 'REPRESENTATIVE_RESEARCH_TIME'
  | 'ACTUAL_RESPONDENT_TIME';

export interface DepartureTimeProfile {
  mode: DepartureTimeProfileMode;
  label: string;
  timezone: string;
  representativeIsoTime: string | null;
  methodologyNote: string;
}

export interface RouteObjectivePolicy {
  policyVersion: string;
  primaryObjective: 'RESPONDENT_COMPLIANCE';
  secondaryObjective: 'MINIMUM_TOTAL_NETWORK_DISTANCE';
  distanceTieToleranceMeters: number;
  tieBreakerOrder: Array<'FEWER_TRANSFERS' | 'LESS_WALKING' | 'DURATION_INFO_ONLY' | 'DETERMINISTIC_ID'>;
  durationOptimization: false;
  modeSubstitution: false;
  explicitSequencePreservation: true;
  pipeSelectionRule: 'FIRST_OPTION';
  ambiguousSeparatorPolicy: 'REVIEW';
  genericPrivateVehiclePolicy: 'AMBIGUOUS_REVIEW';
  proxyLabelRequired: true;
  aiDisambiguationEnabled: boolean;
}

export type OutputCalculationStatus =
  | 'BERHASIL'
  | 'BERHASIL_GOOGLE_MAPS'
  | 'BERHASIL_DARI_CACHE'
  | 'BERHASIL_DENGAN_PROKSI'
  | 'PERLU_REVIEW'
  | 'DILEWATI'
  | 'MODE_TIDAK_TERSEDIA'
  | 'SERVICE_UNVERIFIED'
  | 'TRANSFER_BELUM_TERVERIFIKASI'
  | 'OUTLIER_JARAK'
  | 'SIMULASI_BUKAN_HASIL_VALID'
  | 'PARTIAL_RESULT'
  | 'INCOMPLETE'
  | 'GAGAL_API'
  | 'GAGAL'
  | 'BELUM_DIPROSES';

export type ResultSourceType =
  | 'GOOGLE_MAPS_LIVE'
  | 'CACHE_GOOGLE_MAPS'
  | 'API'
  | 'CACHE_VALID'
  | 'HISTORICAL_REFERENCE'
  | 'DRY_RUN_MOCK'
  | 'NONE';

export interface DistanceValidationAudit {
  straightLineMeters: number | null;
  networkDistanceMeters: number | null;
  detourRatio: number | null;
  isShorterThanGeodesic: boolean;
  isOutlier: boolean;
  outlierReason: string | null;
  hasAnomalyWarning?: boolean;
  anomalyWarningFlag?: 'WARNING_ANOMALY' | null;
  anomalyWarningReason?: string | null;
  chainValid: boolean;
  chainIssue: string | null;
}

export type ServiceVerificationTier =
  | 'VERIFIED_OPERATOR'
  | 'VERIFIED_LINE'
  | 'NETWORK_TOPOLOGY_VERIFIED'
  | 'VERIFIED_STATION_CORRIDOR'
  | 'INFERRED_SERVICE'
  | 'SERVICE_UNVERIFIED'
  | 'NOT_APPLICABLE';

export type VerificationMethod =
  | 'PROVIDER_OPERATOR'
  | 'PROVIDER_LINE'
  | 'NETWORK_TOPOLOGY_EVIDENCE'
  | 'STATION_CORRIDOR'
  | 'INFERRED_LAST_MILE'
  | 'SERVICE_UNVERIFIED'
  | 'NOT_APPLICABLE';

export type ModeEvidenceType =
  | 'REPORTED'
  | 'INFERRED_TRANSFER'
  | 'INFERRED_LAST_MILE';

export interface LastMileCandidateOption {
  modeId: CanonicalModeId;
  modeLabel: string;
  providerTravelMode: ProviderTravelMode;
  distanceMeters: number | null;
  distanceKm: number | null;
  durationSeconds?: number | null;
  durationMinutes: number | null;
  evidenceSource: string;
  feasible?: boolean;
  verified: boolean;
  selected: boolean;
  verificationStatus?: string;
  rejectionReason: string | null;
}

export interface LastMileReconstructionDetails {
  candidateLastMileModes: LastMileCandidateOption[];
  selectedLastMileMode: string;
  selectedModeId?: CanonicalModeId;
  distanceKm: number | null;
  durationMinutes: number | null;
  evidenceSource: string;
  inferenceReason: string;
  verificationStatus: 'INFERRED_LAST_MILE' | 'VERIFIED' | 'SERVICE_UNVERIFIED' | 'NOT_APPLICABLE';
  alternatives: LastMileCandidateOption[];
}

export type HubVerificationTier =
  | 'REGISTRY_CANDIDATE'
  | 'VERIFIED_REGISTRY_HUB'
  | 'VERIFIED_PROVIDER_ROUTE'
  | 'TRANSFER_UNVERIFIED'
  | 'NOT_APPLICABLE';

export interface EvaluatedHubCandidateRecord {
  hubId: string;
  hubName: string;
  lat: number;
  lng: number;
  coordinateSource: string;
  hubVerificationTier: HubVerificationTier;
  geodesicFromOriginMeters: number;
  feederDistanceMeters: number | null;
  trunkDistanceMeters: number | null;
  totalNetworkDistanceMeters: number | null;
  serviceVerified: boolean;
  serviceVerificationTier: ServiceVerificationTier;
  transferVerified: boolean;
  selected: boolean;
  rejectionReason: string | null;
  destinationStationId?: string | null;
  destinationStationName?: string | null;
  lastMileDistanceMeters?: number | null;
  krlLineChain?: string[];
}

export interface RouteSegmentResult {
  segmentIndex: number;
  rawModeText: string;
  canonicalModeId: CanonicalModeId;
  segmentRole?: ModeSegmentRole;
  granularRole?: ModeGranularRole;
  serviceCategory?: string | null;
  serviceId: string | null;
  serviceNameObserved: string | null;
  agencyNameObserved: string | null;
  lineNameObserved: string | null;
  vehicleTypeObserved?: string | null;
  departureStopObserved?: string | null;
  arrivalStopObserved?: string | null;
  originLabel: string;
  originPlaceId?: string | null;
  originLat?: number | null;
  originLng?: number | null;
  destinationLabel: string;
  destinationPlaceId?: string | null;
  destinationLat?: number | null;
  destinationLng?: number | null;
  distanceMeters: number | null;
  walkingAccessMeters: number | null;
  transitDistanceMeters: number | null;
  durationSeconds: number | null;
  source: ResultSourceType;
  serviceVerificationStatus: 'VERIFIED' | 'SERVICE_UNVERIFIED' | 'NOT_APPLICABLE';
  serviceVerificationTier?: ServiceVerificationTier;
  serviceVerificationReason?: string | null;
  serviceVerificationEvidence?: string[];
  serviceMissingEvidence?: string[];
  verificationMethod?: VerificationMethod | null;
  evidenceSource?: string | null;
  lineId?: string | null;
  stationIds?: string[];
  providerEvidence?: {
    agencyName?: string | null;
    lineName?: string | null;
    vehicleTypes?: string[];
    stops?: string[];
  } | null;
  registryEvidence?: {
    registryVersion?: string | null;
    graphVersion?: string | null;
    matchedLineIds?: string[];
    matchedStationIds?: string[];
    transferValid?: boolean;
  } | null;
  verificationTimestamp?: string | null;
  modeEvidence?: ModeEvidenceType;
  isInferredAccess?: boolean;
  lastMileDetails?: LastMileReconstructionDetails | null;
  transferVerificationStatus: 'VERIFIED_TRANSFER' | 'TRANSFER_BELUM_TERVERIFIKASI' | 'NOT_APPLICABLE';
  hubVerificationTier?: HubVerificationTier;
  hubCoordinateSource?: string | null;
  transferHubName: string | null;
  transferNote: string | null;
  cacheHitSource?: 'SEGMENT_CACHE' | 'SEED_CACHE' | 'INDEXEDDB_RESULT' | 'GOOGLE_MAPS_LIVE' | 'DRY_RUN_MOCK' | null;
  unverifiedCandidateEvidence?: Array<{
    vehicleType?: string | null;
    agencyName?: string | null;
    lineName?: string | null;
    departureStop?: string | null;
    arrivalStop?: string | null;
    distanceMeters?: number | null;
    missingEvidence?: string[];
  }>;
  emissionFactorKgCo2ePerPkm?: number | null;
  emissionKgCo2e?: number | null;
  status: 'COMPLETED' | 'INCOMPLETE' | 'FAILED';
  errorMessage: string | null;
}

export interface SegmentCacheEntry {
  segmentFingerprint: string;
  originKey: string;
  destinationKey: string;
  canonicalModeId: CanonicalModeId;
  serviceId: string | null;
  departureProfileKey: string;
  algorithmVersion: string;
  transitRegistryVersion: string;
  source: 'GOOGLE_MAPS_LIVE' | 'CACHE_GOOGLE_MAPS';
  calculatedAt: string;
  expiresAt: string;
  segment: RouteSegmentResult;
  candidateObservedSteps?: RouteCandidateInput['observedSteps'];
}

export interface RouteCandidateInput {
  candidateId: string;
  providerTravelMode: ProviderTravelMode;
  totalDistanceMeters: number | null;
  transitDistanceMeters: number | null;
  walkingDistanceMeters: number | null;
  durationSeconds: number | null;
  transferCount: number;
  observedSteps: Array<{
    travelMode: ProviderTravelMode;
    vehicleType?: string;
    agencyName?: string;
    lineName?: string;
    lineShortName?: string;
    departureStop?: string;
    arrivalStop?: string;
    distanceMeters: number | null;
  }>;
  segments?: RouteSegmentResult[];
  evaluatedHubCandidates?: EvaluatedHubCandidateRecord[];
}

export interface EvaluatedCandidateRecord {
  candidateId: string;
  compliant: boolean;
  serviceVerified: boolean;
  serviceVerificationTier?: ServiceVerificationTier;
  transfersVerified: boolean;
  hubVerificationTier?: HubVerificationTier;
  totalDistanceMeters: number | null;
  walkingDistanceMeters: number | null;
  transferCount: number;
  durationSeconds: number | null;
  eliminationReason: string | null;
}

export interface CandidateSelectionAudit {
  candidatesInspectedCount: number;
  selectedCandidateId: string | null;
  singleCandidateOnly: boolean;
  selectionNarrative: string;
  proxyNarrative: string | null;
  singleCandidateDisclaimer: string | null;
  evaluatedCandidates: EvaluatedCandidateRecord[];
  evaluatedHubCandidates?: EvaluatedHubCandidateRecord[];
}

export interface RouteGroupResult {
  routeGroupId: string;
  routeFingerprint: string;
  status: OutputCalculationStatus;
  source: ResultSourceType;
  cacheLayerHit?: 'LAYER_1_SEED_JSON' | 'LAYER_2_INDEXEDDB' | 'LAYER_3_PLACE_CACHE' | 'LAYER_4_GOOGLE_MAPS_LIVE' | 'SEGMENT_CACHE' | 'DRY_RUN_SIMULATION';
  resolvedOrigin: CanonicalPlace | null;
  destination: CanonicalPlace;
  totalDistanceMeters: number | null;
  totalDistanceKm: number | null;
  /** Strictly separated observed (reported-mode) vs inferred access distances */
  observedModeDistanceMeters?: number | null;
  inferredAccessDistanceMeters?: number | null;
  estimatedFullRouteDistanceMeters?: number | null;
  transferCount?: number;
  destinationStationSelectionReason?: string | null;
  isProxyEstimate?: boolean;
  hasInferredLastMile?: boolean;
  routeEstimationLabels?: Array<'PROXY_ESTIMATE' | 'INFERRED_LAST_MILE' | 'DIRECT_NETWORK'>;
  /** Strictly for Dry-Run preview watermark — NEVER exported into official distance columns */
  simulatedPreviewMeters?: number | null;
  transitDistanceMeters: number | null;
  walkingDistanceMeters: number | null;
  durationSecondsInfoOnly: number | null;
  distanceValidation?: DistanceValidationAudit | null;
  segments: RouteSegmentResult[];
  selectionAudit: CandidateSelectionAudit | null;
  calculatedAt: string;
  expiresAt: string | null;
  policyVersion: string;
  algorithmVersion: string;
  providerSchemaVersion: string;
  cacheSchemaVersion?: string;
  transitRegistryVersion: string;
  departureProfileKey: string;
  humanReason: string;
  notes: string[];
  reprocessHistory?: Array<{
    reprocessedAt: string;
    previousStatus: OutputCalculationStatus;
    previousReason: string;
    action: string;
  }>;
}

// ============================================================================
// 5. ROUTE GROUPS, JOBS, CHECKPOINT STAGES, SCHEDULER & PERSISTENCE
// ============================================================================

export type RouteJobStatus =
  | 'PENDING'
  | 'READY'
  | 'QUEUED'
  | 'PLACE_RESOLVED'
  | 'ROUTE_REQUESTED'
  | 'SEGMENT_COMPLETED'
  | 'ROUTE_VALIDATED'
  | 'RUNNING'
  | 'COMPLETED'
  | 'COMPLETED_FROM_CACHE'
  | 'NEEDS_REVIEW'
  | 'SKIPPED'
  | 'FAILED_RETRYABLE'
  | 'FAILED_FINAL'
  | 'PAUSED';

export type ProviderErrorCategory =
  | 'KEY_INVALID'
  | 'AUTHENTICATION'
  | 'API_NOT_ENABLED'
  | 'PERMISSION'
  | 'BILLING_DISABLED'
  | 'BILLING'
  | 'PROJECT_CONFIGURATION_ERROR'
  | 'QUOTA_EXCEEDED'
  | 'QUOTA'
  | 'RATE_LIMITED'
  | 'RATE_LIMIT'
  | 'NETWORK_TEMPORARY_ERROR'
  | 'NETWORK_TIMEOUT'
  | 'INVALID_REQUEST'
  | 'ROUTE_NOT_FOUND'
  | 'NO_ROUTE'
  | 'MODE_UNSUPPORTED'
  | 'SERVICE_UNVERIFIED'
  | 'UNKNOWN_PROVIDER_ERROR'
  | 'INTERNAL_PROVIDER_ERROR';

export interface RouteGroup {
  routeGroupId: string; // e.g., RG-0001
  routeFingerprint: string; // deterministic hash without API key or PII
  respondentIds: string[];
  respondentRowIndices: number[];
  respondentCount: number;
  originRawSample: string;
  geoResolution: GeographicResolution;
  modePlan: RespondentModePlan;
  destinationPlaceId: string;
  departureProfileKey: string;
  isEligibleForApi: boolean;
  ineligibleReason: string | null;
  matrixEligible: boolean;
  matrixDisqualificationReason: string | null;
}

export interface RouteJobRecord {
  jobId: string;
  idempotencyKey?: string;
  datasetFingerprint: string;
  routeGroupId: string;
  routeFingerprint: string;
  status: RouteJobStatus;
  checkpointStage?:
    | 'PENDING'
    | 'PLACE_RESOLVED'
    | 'ROUTE_REQUESTED'
    | 'SEGMENT_COMPLETED'
    | 'ROUTE_VALIDATED'
    | 'COMPLETED'
    | 'NEEDS_REVIEW'
    | 'FAILED_RETRYABLE'
    | 'FAILED_FINAL';
  priorityTier: 1 | 2 | 3 | 4;
  attemptCount: number;
  lastErrorCategory: ProviderErrorCategory | null;
  lastErrorMessage: string | null;
  completedSegmentIndices: number[];
  updatedAt: string;
}

export interface PreflightSummary {
  datasetFingerprint: string;
  generatedAt: string;
  totalRows: number;
  processableRows: number;
  uniqueRouteGroups: number;
  duplicateRowsSaved: number;
  explicitModeGroups: number;
  inferredModeGroups: number;
  ambiguousModeGroups: number;
  exactOrSpecificOriginGroups: number;
  proxyOriginGroups: number;
  unresolvedOriginGroups: number;
  reviewOrSkippedGroups: number;
  cacheEligibleGroups: number;
  seedCacheEligibleGroups: number;
  indexedDbCacheEligibleGroups: number;
  historicalReferenceOnlyGroups: number;
  apiJobsNeeded: number;
  originLookupsNeeded: number;
  estimatedPhysicalRequests: number;
  estimatedBillableElements: number;
  matrixCompatibleGroups: number;
  matrixDisqualifiedGroups: number;
  externalRequestsSent: 0;
  estimationDisclaimer: string;
}

export interface ReviewAuditRecord {
  routeGroupId: string;
  respondentIds: string;
  sourceRows: string;
  respondentCount: number;
  originRaw: string;
  originResolved: string;
  precisionTier: OriginPrecisionClass;
  modeRaw: string;
  modeNormalized: string;
  decisionType: ModeDecisionCategory;
  previousStatusReason: string;
  cacheCheckResult: string;
  needsPlacesApi: boolean;
  needsRoutesApi: boolean;
  finalDisposition: OutputCalculationStatus;
  decisionCategoryCode: 'A_LIVE_OR_CACHE' | 'B_PROXY' | 'C_GENERIC_SKIP_REVIEW' | 'D_INFERRED_MODE' | 'E_UNVERIFIED_SERVICE_OR_TRANSFER';
  decisionReason: string;
  followUpAction: string;
}

export interface LegacyCacheEntryValidation {
  legacyKey: string;
  entryType: 'PLACE' | 'ROUTE';
  disposition: 'ELIGIBLE_REUSE' | 'HISTORICAL_ONLY' | 'EXPIRED' | 'MISMATCHED' | 'REJECTED';
  reason: string;
}

export interface LegacyCacheImportReport {
  importId: string;
  fileName: string;
  importedAt: string;
  detectedSchemaVersion: string;
  totalEntries: number;
  eligibleReuseCount: number;
  historicalOnlyCount: number;
  expiredCount: number;
  mismatchedCount: number;
  rejectedCount: number;
  piiStrippedCount: number;
  sampleValidations: LegacyCacheEntryValidation[];
  summaryNote: string;
}

export interface AuditEventRecord {
  id: string;
  timestamp: string;
  datasetFingerprint: string;
  jobId: string | null;
  routeGroupId: string | null;
  action: string;
  result: string;
  errorCategory: ProviderErrorCategory | null;
  retryCount: number;
  source: ResultSourceType | 'SYSTEM';
  message: string; // Strictly scrubbed of API keys & PII
}

export type CheckpointStopReasonCode =
  | ProviderErrorCategory
  | 'USER_PAUSED'
  | 'USER_CANCELLED'
  | 'INTERRUPTED_REFRESH'
  | 'STORAGE_ERROR'
  | 'NONE';

export interface WorkspaceCheckpoint {
  datasetFingerprint: string;
  updatedAt: string;
  batchState: 'IDLE' | 'RUNNING' | 'PAUSED' | 'CANCELLED' | 'COMPLETED';
  pauseReason: string | null;
  completedJobs: number;
  cacheHitJobs: number;
  seedCacheHitJobs?: number;
  dryRunSimulatedJobs?: number;
  reviewJobs: number;
  skippedJobs: number;
  failedJobs: number;
  pendingJobs: number;
  /** Strictly physical requests actually sent to Google Maps API (NEVER counts dry-run or cache hits!) */
  physicalRequestsUsedInScope: number;
  physicalPlacesRequestsUsed?: number;
  physicalRoutesRequestsUsed?: number;
  billableElementsUsedInScope: number;
  providerProjectScopeId: string;
  activeSlotId?: ApiSlotId;
  activeSlotAlias?: string;
  /** Respondent-level checkpoint & stop-reason diagnostics */
  lastCompletedRespondentId?: string | null;
  lastCompletedRouteGroupId?: string | null;
  nextPendingRespondentId?: string | null;
  nextPendingRouteGroupId?: string | null;
  currentBatchIndex?: number;
  totalBatches?: number;
  stopReasonCode?: CheckpointStopReasonCode | null;
  stopReasonMessage?: string | null;
  canAutoContinue?: boolean;
  requiredAction?: string | null;
  queueCounts?: Record<RespondentQueueStatus, number>;
}

export interface NonSecretAppSettings {
  destination: CanonicalPlace;
  departureProfile: DepartureTimeProfile;
  maxConcurrency: number;
  exportAnonymizedCopy: boolean;
  /** Optional explicit user toggle to auto-start batch execution after import (defaults to false; zero silent API calls on load) */
  autoRunAfterImport?: boolean;
  activeSlotId: ApiSlotId;
  providerProjectScopeLabel: string;
  providerConnectionVersion: number;
  policy: RouteObjectivePolicy;
}

export interface PersistedWorkspaceSnapshot {
  schemaVersion: number;
  metadata: WorkbookImportMetadata | null;
  rows: NormalizedRespondentRow[];
  routeGroups: RouteGroup[];
  jobs: Record<string, RouteJobRecord>;
  results: Record<string, RouteGroupResult>;
  placeResolutions: Record<string, CanonicalPlace>;
  /** Persistent Segment-Level Cache keyed by deterministic buildSegmentFingerprint (never holds DRY_RUN_MOCK) */
  segmentCache?: Record<string, SegmentCacheEntry>;
  historicalReferences: Record<
    string,
    {rawKey: string; distanceMeters: number | null; sourceFile: string; note: string}
  >;
  checkpoint: WorkspaceCheckpoint | null;
  auditEvents: AuditEventRecord[];
  physicalApiLogs: PhysicalApiLogRecord[];
  slotSwitchLogs: SlotSwitchAuditRecord[];
  legacyImportReports: LegacyCacheImportReport[];
  settings: NonSecretAppSettings;
  /** Optional portable checkpoint continuity metadata (respondent-level overrides, hashes, pre-merge backups) */
  portableState?: PortableWorkspaceMeta;
  /** Optional researcher-approved emission factors with verified source citations (default empty = FAKTOR_BELUM_DITETAPKAN) */
  approvedEmissionFactors?: Record<string, ApprovedEmissionFactor>;
}

// ============================================================================
// 6. PORTABLE EXCEL CHECKPOINT & CARBON EMISSION FINAL EXPORT TYPES
// ============================================================================

export const PORTABLE_CHECKPOINT_FORMAT_VERSION = 'trisakti-portable-checkpoint-v1';
export const PORTABLE_CHECKPOINT_FILE_TYPE = 'PORTABLE_CHECKPOINT';

export type PortableCalculationStatus =
  | 'COMPLETED_VALID'
  | 'NOT_CALCULATED'
  | 'FAILED_RETRYABLE'
  | 'INTERRUPTED_RESUMABLE'
  | 'NEEDS_REVIEW'
  | 'FAILED_FINAL'
  | 'SIMULATION_ONLY'
  | 'SOURCE_DATA_CHANGED'
  | 'NEEDS_RECALCULATION'
  | 'SERVICE_UNVERIFIED'
  | 'TRANSFER_UNVERIFIED'
  | 'PROVIDER_RESULT_NOT_EXPORTABLE';

export type ProviderExportLicensePolicy =
  | 'TEMPORARY_CHECKPOINT_30D'
  | 'OPEN_LICENSE_EXPORTABLE'
  | 'STRICT_NO_PROVIDER_DISTANCE_EXPORT';

export interface PortableRespondentOverride {
  respondentId: string;
  forcedStatus?: PortableCalculationStatus;
  reviewReason?: string | null;
  sourceRowHash: string;
  routingInputHash: string;
  masterRecordVersion: number;
  resultVersion: number;
  updatedAt: string;
}

export interface PortableWorkspaceMeta {
  datasetId: string;
  lastExportedAt: string | null;
  lastImportedAt: string | null;
  lastImportedFileName: string | null;
  exportLicensePolicy: ProviderExportLicensePolicy;
  respondentMeta: Record<string, PortableRespondentOverride>;
  preMergeBackupCount: number;
}

export interface ApprovedEmissionFactor {
  canonicalModeId: CanonicalModeId;
  modeName: string;
  factorKgCo2ePerPkm: number;
  unit: string;
  sourceCitation: string;
  publicationYear: string;
  approvedBy: string;
  notes?: string;
}

export interface PortableImportConflict {
  respondentId: string;
  datasetId: string;
  existingDistanceKm: number;
  existingCompletedAt: string;
  existingResultVersion: number;
  existingProvider: string;
  importedDistanceKm: number;
  importedCompletedAt: string;
  importedResultVersion: number;
  importedProvider: string;
  recommendedResolution: 'KEEP_EXISTING' | 'USE_IMPORTED';
  reason: string;
}

export type ConflictResolutionChoice = 'KEEP_EXISTING' | 'USE_IMPORTED' | 'USE_NEWER_TIMESTAMP';

