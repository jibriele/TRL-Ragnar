import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  BatchJobRunner,
  buildPreflightSummary,
  initializeJobsForGroups,
  isOfficialValidStatus,
  switchProviderConnection,
  validateAndImportLegacyCacheJson,
} from './automation/jobScheduler';
import {AuditDetailModal} from './components/AuditDetailModal';
import {CalculateStage} from './components/CalculateStage';
import {PortableImportModal} from './components/PortableImportModal';
import {ResultsStage} from './components/ResultsStage';
import {SettingsDrawer} from './components/SettingsDrawer';
import {TopBar, type WorkspaceStage} from './components/TopBar';
import {UploadStage} from './components/UploadStage';
import type {
  ApiSlotId,
  ApiSlotsSummaryResponse,
  ConflictResolutionChoice,
  LogicalColumnRole,
  NonSecretAppSettings,
  PersistedWorkspaceSnapshot,
  ProviderExportLicensePolicy,
} from './domain/types';
import {buildCarbonEmissionFinalWorkbook} from './exporters/carbonEmissionExporter';
import {
  buildMasterResultWorkbook,
  type MappedRespondentOutput,
} from './exporters/masterExporter';
import {buildSampleMasterExcelBuffer} from './fixtures/sampleMasterFixture';
import {
  normalizeSheetRows,
  parseMasterWorkbookBuffer,
} from './importers/masterImporter';
import {
  applyPortableCheckpointImport,
  computePortableStatusSummary,
  exportPortableCheckpointWorkbook,
  previewPortableCheckpointImport,
  type PortableImportPreview,
} from './portable/portableCheckpointService';
import {
  MockMapsGateway,
  ServerProxyMapsGateway,
  type ProviderHealthStatus,
} from './provider/googleMapsGateway';
import {buildRouteGroupsFromRows} from './routing/routeGrouping';
import {
  createEmptyWorkspaceSnapshot,
  defaultWorkspaceRepository,
} from './storage/indexedDbRepository';
import {
  SeedRouteCacheStore,
  fetchPublicSeedRouteCache,
} from './storage/seedCacheService';

export function App() {
  const [snapshot, setSnapshot] = useState<PersistedWorkspaceSnapshot>(() =>
    createEmptyWorkspaceSnapshot()
  );
  const [rawMatricesBySheet, setRawMatricesBySheet] = useState<Record<string, unknown[][]>>({});
  const [activeStage, setActiveStage] = useState<WorkspaceStage>('upload');
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [inspectedRow, setInspectedRow] = useState<MappedRespondentOutput | null>(null);

  const [isLoadingFile, setIsLoadingFile] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const [providerHealth, setProviderHealth] = useState<ProviderHealthStatus | null>(null);
  const [slotsSummary, setSlotsSummary] = useState<ApiSlotsSummaryResponse | null>(null);
  const [seedCache, setSeedCache] = useState<SeedRouteCacheStore | null>(null);
  const [isCheckingHealth, setIsCheckingHealth] = useState(false);
  const [testingSlotId, setTestingSlotId] = useState<ApiSlotId | null>(null);
  const [isBatchRunning, setIsBatchRunning] = useState(false);
  const [portableImportPreview, setPortableImportPreview] = useState<PortableImportPreview | null>(
    null
  );
  const [exportLicensePolicy, setExportLicensePolicy] =
    useState<ProviderExportLicensePolicy>('TEMPORARY_CHECKPOINT_30D');

  const runnerRef = useRef<BatchJobRunner | null>(null);
  const snapshotRef = useRef<PersistedWorkspaceSnapshot>(snapshot);
  snapshotRef.current = snapshot;

  const proxyGateway = useMemo(() => new ServerProxyMapsGateway(), []);

  const refreshServerState = useCallback(async () => {
    setIsCheckingHealth(true);
    try {
      const [health, slots] = await Promise.all([
        proxyGateway.healthCheck(),
        proxyGateway.getSlotsSummary().catch(() => null),
      ]);
      setProviderHealth(health);
      if (slots) {
        setSlotsSummary(slots);
      }
    } finally {
      setIsCheckingHealth(false);
    }
  }, [proxyGateway]);

  useEffect(() => {
    let active = true;
    defaultWorkspaceRepository.loadWorkspaceSnapshot().then((loaded) => {
      if (!active) return;
      setSnapshot(loaded);
      if (loaded.metadata && loaded.rows.length > 0) {
        const hasResults = Object.keys(loaded.results).length > 0;
        setActiveStage(hasResults ? 'results' : 'calculate');
      }
    });
    fetchPublicSeedRouteCache().then((store) => {
      if (!active) return;
      setSeedCache(store);
    });
    void refreshServerState();
    return () => {
      active = false;
    };
  }, [refreshServerState]);

  useEffect(() => {
    const flush = () => {
      void defaultWorkspaceRepository.saveWorkspaceSnapshot(snapshotRef.current);
    };
    window.addEventListener('pagehide', flush);
    return () => window.removeEventListener('pagehide', flush);
  }, []);

  const persistAndSet = useCallback(async (next: PersistedWorkspaceSnapshot) => {
    setSnapshot(next);
    const res = await defaultWorkspaceRepository.saveWorkspaceSnapshot(next);
    if (!res.ok && res.warning) {
      setStorageWarning(res.warning);
    } else if (res.ok) {
      setStorageWarning(null);
    }
  }, []);

  const applyParsedWorkbook = useCallback(
    async (buffer: ArrayBuffer | Uint8Array, fileName: string, fileSizeBytes: number) => {
      setImportError(null);
      setIsLoadingFile(true);
      try {
        const parsed = parseMasterWorkbookBuffer(buffer, {fileName, fileSizeBytes});
        setRawMatricesBySheet(parsed.rawMatricesBySheet);

        const prev = snapshotRef.current;
        const grouped = buildRouteGroupsFromRows({
          rows: parsed.rows,
          destination: prev.settings.destination,
          departureProfile: prev.settings.departureProfile,
          policy: prev.settings.policy,
        });

        const jobs = initializeJobsForGroups({
          datasetFingerprint: parsed.metadata.datasetFingerprint,
          routeGroups: grouped.routeGroups,
          existingJobs:
            prev.metadata?.datasetFingerprint === parsed.metadata.datasetFingerprint
              ? prev.jobs
              : {},
          results: prev.results,
          seedCache,
          destination: prev.settings.destination,
        });

        const next: PersistedWorkspaceSnapshot = {
          ...prev,
          metadata: parsed.metadata,
          rows: grouped.rows,
          routeGroups: grouped.routeGroups,
          jobs,
          checkpoint: null,
        };

        await persistAndSet(next);
        setActiveStage('upload');
        setStatusNotice(
          `File "${fileName}" berhasil dimuat (${grouped.rows.length} baris, ${grouped.routeGroups.length} grup rute unik, 0 API call).`
        );
      } catch (err) {
        setImportError(err instanceof Error ? err.message : 'Gagal memproses file master.');
      } finally {
        setIsLoadingFile(false);
      }
    },
    [persistAndSet, seedCache]
  );

  const handleFileSelected = useCallback(
    async (file: File) => {
      const buf = await file.arrayBuffer();
      await applyParsedWorkbook(buf, file.name, file.size);
    },
    [applyParsedWorkbook]
  );

  const handleLoadSampleData = useCallback(async () => {
    const buf = buildSampleMasterExcelBuffer();
    await applyParsedWorkbook(
      buf,
      'Contoh_Master_Survei_Trisakti_15_Responden.xlsx',
      buf.byteLength
    );
  }, [applyParsedWorkbook]);

  const handleLoadTrisaktiDataset = useCallback(async () => {
    setImportError(null);
    setIsLoadingFile(true);
    try {
      const resp = await fetch('/assets/aistudio/MAPPING_RESPONDEN_884f4f57.csv');
      if (!resp.ok) {
        throw new Error(`Dataset Survei Trisakti (793 responden) tidak tersedia (HTTP ${resp.status}).`);
      }
      const buf = await resp.arrayBuffer();
      await applyParsedWorkbook(buf, 'MAPPING_RESPONDEN_TRISAKTI_793.csv', buf.byteLength);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Gagal memuat dataset 793 responden.');
      setIsLoadingFile(false);
    }
  }, [applyParsedWorkbook]);

  const rebuildRowsFromCurrentSheet = useCallback(
    async (
      nextSheetName: string,
      columnOverride?: {role: LogicalColumnRole; columnName: string | null}
    ) => {
      const prev = snapshotRef.current;
      if (!prev.metadata) return;
      const matrix = rawMatricesBySheet[nextSheetName];
      const cand = prev.metadata.sheetCandidates.find((s) => s.sheetName === nextSheetName);
      if (!matrix || !cand) return;

      const nextMappings =
        nextSheetName === prev.metadata.selectedSheetName
          ? {...prev.metadata.columnMappings}
          : {...cand.columnMappings};

      if (columnOverride) {
        nextMappings[columnOverride.role] = {
          role: columnOverride.role,
          columnName: columnOverride.columnName,
          confidence: columnOverride.columnName ? 'HIGH' : 'NONE',
          reason: columnOverride.columnName
            ? 'Dipilih secara manual oleh peneliti.'
            : 'Dikosongkan oleh peneliti.',
        };
      }

      const normalized = normalizeSheetRows({
        matrix,
        headerRowIndex: cand.headerRowIndex,
        headers: cand.headers,
        columnMappings: nextMappings,
        additionalOutboundModeColumns: cand.additionalOutboundModeColumns,
      });

      const grouped = buildRouteGroupsFromRows({
        rows: normalized.rows,
        destination: prev.settings.destination,
        departureProfile: prev.settings.departureProfile,
        policy: prev.settings.policy,
      });

      const nextMeta = {
        ...prev.metadata,
        selectedSheetName: nextSheetName,
        headerRowIndex: cand.headerRowIndex,
        originalHeaders: cand.headers,
        columnMappings: nextMappings,
        additionalOutboundModeColumns: cand.additionalOutboundModeColumns,
        piiColumnsDetected: cand.piiColumnsDetected,
        dataQualitySummary: normalized.dataQualitySummary,
      };

      const nextJobs = initializeJobsForGroups({
        datasetFingerprint: nextMeta.datasetFingerprint,
        routeGroups: grouped.routeGroups,
        existingJobs: {},
        results: prev.results,
        seedCache,
        destination: prev.settings.destination,
      });

      await persistAndSet({
        ...prev,
        metadata: nextMeta,
        rows: grouped.rows,
        routeGroups: grouped.routeGroups,
        jobs: nextJobs,
        checkpoint: null,
      });
    },
    [rawMatricesBySheet, persistAndSet, seedCache]
  );

  const handleUpdateSettings = useCallback(
    async (updater: (prev: NonSecretAppSettings) => NonSecretAppSettings) => {
      const prev = snapshotRef.current;
      const nextSettings = updater(prev.settings);

      const destChanged =
        nextSettings.destination.placeId !== prev.settings.destination.placeId ||
        nextSettings.destination.formattedAddress !== prev.settings.destination.formattedAddress;
      const depChanged =
        nextSettings.departureProfile.mode !== prev.settings.departureProfile.mode ||
        nextSettings.departureProfile.representativeIsoTime !==
          prev.settings.departureProfile.representativeIsoTime;

      let nextRows = prev.rows;
      let nextGroups = prev.routeGroups;
      let nextJobs = prev.jobs;

      if (prev.metadata && (destChanged || depChanged)) {
        const regrouped = buildRouteGroupsFromRows({
          rows: prev.rows,
          destination: nextSettings.destination,
          departureProfile: nextSettings.departureProfile,
          policy: nextSettings.policy,
        });
        nextRows = regrouped.rows;
        nextGroups = regrouped.routeGroups;
        nextJobs = initializeJobsForGroups({
          datasetFingerprint: prev.metadata.datasetFingerprint,
          routeGroups: regrouped.routeGroups,
          existingJobs: prev.jobs,
          results: prev.results,
          seedCache,
          destination: nextSettings.destination,
        });
      }

      await persistAndSet({
        ...prev,
        rows: nextRows,
        routeGroups: nextGroups,
        jobs: nextJobs,
        settings: nextSettings,
      });
    },
    [persistAndSet, seedCache]
  );

  // 10-Slot Backend API Key Manager Actions
  const handleUpdateSlot = useCallback(
    async (slotId: ApiSlotId, data: {alias: string; projectLabel: string; priority: number}) => {
      const res = await proxyGateway.updateSlot(slotId, data);
      setSlotsSummary(res.summary);
      await refreshServerState();
    },
    [proxyGateway, refreshServerState]
  );

  const handleActivateSlot = useCallback(
    async (slotId: ApiSlotId) => {
      const current = snapshotRef.current;
      const completedCount = Object.values(current.jobs).filter(
        (j) => j.status === 'COMPLETED' || j.status === 'COMPLETED_FROM_CACHE'
      ).length;
      const retryableCount = Object.values(current.jobs).filter(
        (j) => j.status === 'FAILED_RETRYABLE' || j.status === 'PAUSED'
      ).length;

      const serverRes = await proxyGateway.activateSlot(slotId, {
        reason: 'Pemilihan manual slot aktif dari Pengaturan.',
        resumedJobCount: retryableCount,
        preservedCompletedCount: completedCount,
      });
      setSlotsSummary(serverRes.summary);

      // Update local checkpoint/settings WITHOUT clearing completed results or route fingerprints!
      const {snapshot: updated, reenabledJobCount, preservedCompletedCount} =
        switchProviderConnection(current, {
          slotId,
          slotAlias: serverRes.slot.alias,
          projectLabel: serverRes.slot.projectLabel,
          reason: 'Perpindahan manual slot API di Pengaturan.',
        });
      await persistAndSet(updated);
      setStatusNotice(
        `Slot aktif dipindahkan ke ${slotId} (${serverRes.slot.alias}). ${preservedCompletedCount} hasil selesai tetap aman; ${reenabledJobCount} job tertunda siap dilanjutkan.`
      );
      await refreshServerState();
    },
    [proxyGateway, persistAndSet, refreshServerState]
  );

  const handleSaveSlotKey = useCallback(
    async (
      slotId: ApiSlotId,
      data: {apiKey: string; alias?: string; projectLabel?: string; priority?: number}
    ) => {
      try {
        const res = await proxyGateway.saveSlotKey(slotId, data);
        setSlotsSummary(res.summary);
        setStatusNotice(res.message);
        await refreshServerState();
        return {ok: true as const, message: res.message};
      } catch (err) {
        const maybeSummary = (err as {summary?: ApiSlotsSummaryResponse})?.summary;
        if (maybeSummary) {
          setSlotsSummary(maybeSummary);
        }
        const msg =
          err instanceof Error
            ? err.message
            : `Gagal menyimpan API Key untuk ${slotId}.`;
        setStatusNotice(msg);
        throw err;
      }
    },
    [proxyGateway, refreshServerState]
  );

  const handleAddSlot = useCallback(async (): Promise<ApiSlotId> => {
    const res = await proxyGateway.addSlot();
    setSlotsSummary(res.summary);
    setStatusNotice(`Slot ${res.slotId} ditambahkan (maksimal 10 slot).`);
    return res.slotId;
  }, [proxyGateway]);

  const handleRefreshSecretManager = useCallback(async () => {
    setIsCheckingHealth(true);
    try {
      const res = await proxyGateway.refreshSecretManagerStatus();
      setSlotsSummary(res.summary);
      const health = await proxyGateway.healthCheck();
      setProviderHealth(health);
      setStatusNotice(res.secretManager.message);
    } catch (err) {
      setStatusNotice(
        err instanceof Error ? err.message : 'Gagal memeriksa status Google Secret Manager.'
      );
    } finally {
      setIsCheckingHealth(false);
    }
  }, [proxyGateway]);

  const handleToggleSafeFailover = useCallback(
    async (enabled: boolean) => {
      const res = await proxyGateway.updateFailoverPolicy(enabled);
      setSlotsSummary(res.summary);
      setStatusNotice(
        enabled
          ? 'Failover aman diaktifkan (hanya untuk error kunci/konfigurasi pada project berbeda; dilarang untuk kuota/billing).'
          : 'Failover aman dinonaktifkan (pergantian slot sepenuhnya manual).'
      );
    },
    [proxyGateway]
  );

  const handleTestSlot = useCallback(
    async (slotId: ApiSlotId) => {
      setTestingSlotId(slotId);
      try {
        const res = await proxyGateway.testSlot(slotId);
        setSlotsSummary(res.summary);
        setStatusNotice(
          res.ok
            ? `TEST KONEKSI ${slotId} (${res.slot.alias}): CONNECTED — Places API & Routes API siap digunakan.`
            : `TEST KONEKSI ${slotId} (${res.slot.alias}): ${res.slot.connectionStatus} (Places=${res.placesProbe.state}, Routes=${res.routesProbe.state}).`
        );
        await refreshServerState();
      } catch (err) {
        setStatusNotice(err instanceof Error ? err.message : `Gagal menguji ${slotId}.`);
      } finally {
        setTestingSlotId(null);
      }
    },
    [proxyGateway, refreshServerState]
  );

  const handleResetSlot = useCallback(
    async (slotId: ApiSlotId) => {
      const res = await proxyGateway.resetSlot(slotId);
      setSlotsSummary(res.summary);
      setStatusNotice(
        `API Key & metadata ${slotId} berhasil dihapus dari Google Secret Manager tanpa menghapus hasil perhitungan rute.`
      );
      await refreshServerState();
    },
    [proxyGateway, refreshServerState]
  );

  const handleImportLegacyCacheJson = useCallback(
    async (fileName: string, jsonText: string) => {
      const prev = snapshotRef.current;
      const validated = validateAndImportLegacyCacheJson({
        fileName,
        jsonText,
        currentSettings: prev.settings,
      });

      const mergedResults = {...prev.results, ...validated.eligibleResults};
      const mergedPlaces = {...prev.placeResolutions, ...validated.eligiblePlaces};
      const mergedHistorical = {
        ...prev.historicalReferences,
        ...validated.historicalReferences,
      };

      const nextJobs = prev.metadata
        ? initializeJobsForGroups({
            datasetFingerprint: prev.metadata.datasetFingerprint,
            routeGroups: prev.routeGroups,
            existingJobs: prev.jobs,
            results: mergedResults,
            seedCache,
            destination: prev.settings.destination,
          })
        : prev.jobs;

      await persistAndSet({
        ...prev,
        results: mergedResults,
        placeResolutions: mergedPlaces,
        historicalReferences: mergedHistorical,
        jobs: nextJobs,
        legacyImportReports: [...prev.legacyImportReports.slice(-9), validated.report],
      });

      setStatusNotice(validated.report.summaryNote);
    },
    [persistAndSet, seedCache]
  );

  const handleExportBackupJson = useCallback(() => {
    const current = snapshotRef.current;
    // Only export valid non-mock results & non-secret metadata
    const validResults: typeof current.results = {};
    for (const [k, v] of Object.entries(current.results)) {
      if (isOfficialValidStatus(v.status) && v.source !== 'DRY_RUN_MOCK') {
        validResults[k] = v;
      }
    }
    const validPlaces: typeof current.placeResolutions = {};
    for (const [k, p] of Object.entries(current.placeResolutions)) {
      if (p.source !== 'DRY_RUN_MOCK') {
        validPlaces[k] = p;
      }
    }
    const backupPayload = {
      schemaVersion: current.schemaVersion,
      exportedAt: new Date().toISOString(),
      note: 'Backup non-rahasia Trisakti Route Lab (tanpa API key, tanpa PII, tanpa hasil Dry-Run).',
      results: validResults,
      placeResolutions: validPlaces,
      checkpoint: current.checkpoint,
      slotSwitchLogs: current.slotSwitchLogs,
    };
    const blob = new Blob([JSON.stringify(backupPayload, null, 2)], {type: 'application/json'});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Trisakti_Route_Lab_Backup_${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    setStatusNotice(
      `Backup JSON non-rahasia berhasil diunduh (${Object.keys(validResults).length} hasil valid, ${Object.keys(validPlaces).length} lokasi valid).`
    );
  }, []);

  const handleStartBatch = useCallback(
    async (useDryRun: boolean) => {
      if (isBatchRunning) return;
      if (!useDryRun && !providerHealth?.proxyConfigured) {
        setStatusNotice(
          'Mode LIVE belum siap: atur secret Google Maps API di server dan uji koneksi di Pengaturan terlebih dahulu (tidak ada fallback diam-diam ke simulasi).'
        );
        return;
      }

      const current = structuredClone(snapshotRef.current);
      if (!current.metadata || current.routeGroups.length === 0) return;

      const gateway = useDryRun ? new MockMapsGateway({delayMs: 8}) : proxyGateway;
      const runner = new BatchJobRunner({
        resultSourceMode: useDryRun ? 'DRY_RUN_MOCK' : 'GOOGLE_MAPS_LIVE',
        baseBackoffMs: useDryRun ? 40 : 600,
      });
      runnerRef.current = runner;
      setIsBatchRunning(true);
      setStatusNotice(null);

      try {
        const finalSnap = await runner.run({
          snapshot: current,
          gateway,
          repository: defaultWorkspaceRepository,
          seedCache,
          callbacks: {
            onSnapshotUpdate: (updated) => {
              setSnapshot({
                ...updated,
                jobs: {...updated.jobs},
                results: {...updated.results},
                placeResolutions: {...updated.placeResolutions},
                checkpoint: updated.checkpoint ? {...updated.checkpoint} : null,
              });
            },
            onStorageWarning: (warn) => {
              setStorageWarning(warn);
            },
          },
        });
        setSnapshot({
          ...finalSnap,
          jobs: {...finalSnap.jobs},
          results: {...finalSnap.results},
          placeResolutions: {...finalSnap.placeResolutions},
          checkpoint: finalSnap.checkpoint ? {...finalSnap.checkpoint} : null,
        });
        if (finalSnap.checkpoint?.batchState === 'COMPLETED') {
          setStatusNotice(
            useDryRun
              ? `Simulasi Dry-Run selesai (0 permintaan ke Google Maps API). ${finalSnap.checkpoint.cacheHitJobs || 0} grup valid dari Cache (Layer 1/2); sisanya diberi label SIMULASI_BUKAN_HASIL_VALID.`
              : 'Perhitungan LIVE Google Maps selesai dan tersimpan di IndexedDB.'
          );
        }
        await refreshServerState();
      } finally {
        setIsBatchRunning(false);
        runnerRef.current = null;
      }
    },
    [isBatchRunning, providerHealth?.proxyConfigured, proxyGateway, seedCache, refreshServerState]
  );

  const handlePauseBatch = useCallback(() => {
    runnerRef.current?.requestPause(
      'Dijeda oleh pengguna. Hasil yang sudah selesai tetap tersimpan di IndexedDB.'
    );
  }, []);

  const handleCancelBatch = useCallback(() => {
    runnerRef.current?.requestCancel();
  }, []);

  const handleDownloadMasterExcel = useCallback(
    (anonymized: boolean) => {
      const current = snapshotRef.current;
      if (!current.metadata) return;
      const artifact = buildMasterResultWorkbook(current, {anonymized, seedCache});
      const blob = new Blob([artifact.buffer.slice().buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = artifact.fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setStatusNotice(
        `Workbook Audit 6-sheet "${artifact.fileName}" berhasil diunduh (MASTER_HASIL, RINGKASAN, DETAIL_RUTE, DETAIL_SEGMEN, AUDIT_REVIEW_86, LOG_API).`
      );
    },
    [seedCache]
  );

  const handleExportCarbonEmission = useCallback(() => {
    const current = snapshotRef.current;
    if (!current.metadata || current.rows.length === 0) return;
    try {
      const artifact = buildCarbonEmissionFinalWorkbook(current);
      const blob = new Blob([artifact.buffer.slice().buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = artifact.fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setStatusNotice(
        `Excel Final Hasil Emisi Karbon "${artifact.fileName}" berhasil diunduh (4 sheet bersih: RINGKASAN, HASIL_RESPONDEN, DETAIL_SEGMEN, FAKTOR_EMISI — ${artifact.summary.validRespondents}/${artifact.summary.totalRespondents} responden berjarak valid; status faktor: ${artifact.summary.emissionFactorStatus}).`
      );
    } catch (err) {
      setStatusNotice(
        err instanceof Error ? err.message : 'Gagal mengekspor Hasil Emisi Karbon.'
      );
    }
  }, []);

  const handleExportPortableCheckpoint = useCallback(async () => {
    // Section F: If running, pause safely first before snapshotting
    if (runnerRef.current?.isRunning()) {
      runnerRef.current.requestPause(
        'Dijeda aman untuk Export Paket Lanjutan. Hasil valid tetap tersimpan.'
      );
      await new Promise((r) => setTimeout(r, 250));
    }
    const current = snapshotRef.current;
    if (!current.metadata || current.rows.length === 0) {
      setStatusNotice('Belum ada dataset aktif untuk diekspor sebagai Paket Lanjutan.');
      return;
    }
    try {
      const artifact = exportPortableCheckpointWorkbook(current, {
        exportLicensePolicy,
      });
      const blob = new Blob([artifact.buffer.slice().buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = artifact.fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);

      // Update lastExportedAt metadata WITHOUT clearing or resetting database!
      const next: PersistedWorkspaceSnapshot = {
        ...current,
        portableState: {
          datasetId: artifact.datasetId,
          lastExportedAt: new Date().toISOString(),
          lastImportedAt: current.portableState?.lastImportedAt || null,
          lastImportedFileName: current.portableState?.lastImportedFileName || null,
          exportLicensePolicy,
          respondentMeta: current.portableState?.respondentMeta || {},
          preMergeBackupCount: current.portableState?.preMergeBackupCount || 0,
        },
      };
      await persistAndSet(next);
      setStatusNotice(
        `Paket Lanjutan "${artifact.fileName}" berhasil diekspor (${artifact.summary.completedValid} selesai valid, ${artifact.summary.autoQueueRespondents} siap dilanjutkan, ${artifact.summary.needsReview + artifact.summary.failedFinal} perlu review/final). Database lokal tidak dihapus; API key tidak ikut diekspor.`
      );
    } catch (err) {
      setStatusNotice(
        err instanceof Error ? err.message : 'Gagal mengekspor Paket Lanjutan.'
      );
    }
  }, [exportLicensePolicy, persistAndSet]);

  const handleSelectPortableImportFile = useCallback(async (file: File) => {
    setImportError(null);
    setStatusNotice(null);
    try {
      const buf = await file.arrayBuffer();
      const preview = previewPortableCheckpointImport({
        buffer: buf,
        fileName: file.name,
        activeSnapshot: snapshotRef.current,
      });
      setPortableImportPreview(preview);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'File Paket Lanjutan tidak valid atau rusak.';
      setImportError(msg);
      setStatusNotice(`Import Paket Lanjutan ditolak: ${msg}`);
    }
  }, []);

  const handleConfirmPortableImport = useCallback(
    async (conflictResolutions: Record<string, ConflictResolutionChoice>) => {
      if (!portableImportPreview) return;
      try {
        const applied = applyPortableCheckpointImport({
          preview: portableImportPreview,
          activeSnapshot: snapshotRef.current,
          options: {conflictResolutions},
        });
        await persistAndSet(applied.snapshot);
        setExportLicensePolicy(portableImportPreview.exportLicensePolicy);
        setPortableImportPreview(null);
        setActiveStage('calculate');
        setStatusNotice(
          `Paket Lanjutan "${portableImportPreview.fileName}" berhasil diimpor (${applied.mergedCount} responden): ${applied.skippedCompletedValid} hasil valid dilewati, ${applied.queuedForCalculation} masuk antrean lanjutan. Atur API key jika diperlukan lalu tekan HITUNG YANG BELUM SELESAI.`
        );
      } catch (err) {
        setStatusNotice(
          err instanceof Error ? err.message : 'Gagal menerapkan import Paket Lanjutan.'
        );
      }
    },
    [portableImportPreview, persistAndSet]
  );

  const handleResetWorkspace = useCallback(async () => {
    runnerRef.current?.requestCancel();
    await defaultWorkspaceRepository.clearWorkspace();
    const fresh = createEmptyWorkspaceSnapshot(snapshotRef.current.settings);
    setSnapshot(fresh);
    setRawMatricesBySheet({});
    setActiveStage('upload');
    setIsSettingsOpen(false);
    setStatusNotice('Workspace lokal telah dibersihkan.');
  }, []);

  const preflight = useMemo(
    () => buildPreflightSummary(snapshot, seedCache),
    [snapshot, seedCache]
  );
  const portableSummary = useMemo(
    () => computePortableStatusSummary(snapshot, exportLicensePolicy),
    [snapshot, exportLicensePolicy]
  );
  const hasDataset = Boolean(snapshot.metadata && snapshot.rows.length > 0);
  const hasAnyResult = Object.keys(snapshot.results).length > 0;

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-slate-900">
      <TopBar
        activeStage={activeStage}
        onSelectStage={setActiveStage}
        hasDataset={hasDataset}
        hasAnyResult={hasAnyResult}
        onOpenSettings={() => setIsSettingsOpen(true)}
      />

      <main className="px-4 py-8 sm:px-6">
        {statusNotice && (
          <div className="mx-auto mb-6 flex max-w-5xl items-center justify-between gap-4 rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-xs text-slate-700">
            <span>{statusNotice}</span>
            <button
              type="button"
              onClick={() => setStatusNotice(null)}
              className="shrink-0 font-medium text-slate-400 hover:text-slate-700"
            >
              Tutup
            </button>
          </div>
        )}

        {activeStage === 'upload' && (
          <UploadStage
            metadata={snapshot.metadata}
            rows={snapshot.rows}
            isLoadingFile={isLoadingFile}
            importError={importError}
            onFileSelected={handleFileSelected}
            onImportPortableFile={(file) => void handleSelectPortableImportFile(file)}
            onLoadSampleData={handleLoadSampleData}
            onLoadTrisaktiDataset={handleLoadTrisaktiDataset}
            onChangeSheet={(sheetName) => void rebuildRowsFromCurrentSheet(sheetName)}
            onUpdateColumnMapping={(role, colName) => {
              if (!snapshot.metadata) return;
              void rebuildRowsFromCurrentSheet(snapshot.metadata.selectedSheetName, {
                role,
                columnName: colName,
              });
            }}
            onProceedToCalculate={() => setActiveStage('calculate')}
          />
        )}

        {activeStage === 'calculate' && hasDataset && (
          <CalculateStage
            preflight={preflight}
            portableSummary={portableSummary}
            checkpoint={snapshot.checkpoint}
            settings={snapshot.settings}
            providerHealth={providerHealth}
            slotsSummary={slotsSummary}
            isRunning={isBatchRunning}
            storageWarning={storageWarning}
            exportLicensePolicy={exportLicensePolicy}
            onChangeExportLicensePolicy={setExportLicensePolicy}
            onStartBatch={handleStartBatch}
            onPauseBatch={handlePauseBatch}
            onCancelBatch={handleCancelBatch}
            onExportPortableCheckpoint={() => void handleExportPortableCheckpoint()}
            onImportPortableFile={(file) => void handleSelectPortableImportFile(file)}
            onExportCarbonEmission={handleExportCarbonEmission}
            onOpenSettings={() => setIsSettingsOpen(true)}
            onGoToResults={() => setActiveStage('results')}
          />
        )}

        {activeStage === 'results' && hasDataset && (
          <ResultsStage
            snapshot={snapshot}
            onDownloadMasterExcel={handleDownloadMasterExcel}
            onExportCarbonEmission={handleExportCarbonEmission}
            onExportPortableCheckpoint={() => void handleExportPortableCheckpoint()}
            onImportPortableFile={(file) => void handleSelectPortableImportFile(file)}
            onInspectRow={(item) => setInspectedRow(item)}
          />
        )}
      </main>

      <AuditDetailModal
        item={inspectedRow}
        approvedEmissionFactors={snapshot.approvedEmissionFactors}
        onClose={() => setInspectedRow(null)}
      />

      <PortableImportModal
        preview={portableImportPreview}
        onConfirm={(resolutions) => void handleConfirmPortableImport(resolutions)}
        onCancel={() => setPortableImportPreview(null)}
      />

      <SettingsDrawer
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        settings={snapshot.settings}
        providerHealth={providerHealth}
        slotsSummary={slotsSummary}
        isCheckingHealth={isCheckingHealth}
        testingSlotId={testingSlotId}
        legacyReports={snapshot.legacyImportReports}
        onTestConnection={() => void refreshServerState()}
        onRefreshSecretManager={handleRefreshSecretManager}
        onSaveSlotKey={handleSaveSlotKey}
        onAddSlot={handleAddSlot}
        onToggleSafeFailover={handleToggleSafeFailover}
        onUpdateSlot={handleUpdateSlot}
        onActivateSlot={handleActivateSlot}
        onTestSlot={handleTestSlot}
        onResetSlot={handleResetSlot}
        onUpdateSettings={(updater) => void handleUpdateSettings(updater)}
        onImportLegacyCacheJson={(name, text) => void handleImportLegacyCacheJson(name, text)}
        onExportBackupJson={handleExportBackupJson}
        onResetWorkspace={() => void handleResetWorkspace()}
      />
    </div>
  );
}

export default App;
