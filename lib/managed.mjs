import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { CloudBridge, validateOptions } from './bridge.mjs';
import { Journal } from './journal.mjs';
import { createFlyRunner } from './process.mjs';
import { controlToken, loopbackOrigin, boundedBody } from './snapshot.mjs';
import { discoverSources } from './discovery.mjs';
import { resolveWorkerImage } from './images.mjs';
import { snapshotTransferContract, assertRecipientImage } from './transfer.mjs';
import { assertPrivateDirectory, ensurePrivateDirectory, readPrivateJson, writePrivateJson } from './private-files.mjs';
import { PRIVATE_WORKSPACE_PROFILE, deploymentProfile, withRecoveryIdentity, profileFields,
  assertProfileRecord, assertSameProfile, assertSnapshotSourceCapability, snapshotSourceBinding } from './profiles.mjs';

const APP = /^[a-z][a-z0-9-]{2,62}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ORG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REGION = /^[a-z]{3}$/;
const NETWORK = /^[a-z][a-z0-9-]{0,62}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PROXY_GENERATION = randomUUID();
const ACTIVE_PROXIES = new Map();
const MAX_OWNED_PROXIES = 16;
const PROXY_TRANSITIONS = new Map();
const PHASES = new Set(['preparing', 'provisioning', 'ready', 'destroyed']);
const RETIREMENTS = new Set(['local-preparation', 'local-capture', 'cloud-confirmed']);
const CLONE_TARGET_OPTIONS = new Set(['app', 'org', 'region', 'workspace', 'image', 'profile', 'channel', 'network',
  'cpuKind', 'memoryMb', 'volumeGb', 'timeoutMs', 'maxSnapshotBytes', 'flowIds', 'authState']);
const pick = (value, key) => value?.[key] ?? value?.[key.toLowerCase()];

async function optional(task) {
  try { return await task(); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

/** Serialize only local proxy transitions. A foreign/stale managed lock still fails closed. */
async function withProxyTransition(key, kind, task) {
  let state = PROXY_TRANSITIONS.get(key);
  if (!state) {
    state = { tail: Promise.resolve(), opens: 0, stops: 0 };
    PROXY_TRANSITIONS.set(key, state);
  }
  const field = kind === 'open' ? 'opens' : 'stops';
  if (state[field] >= MAX_OWNED_PROXIES) {
    throw new Error('Too many local owned proxy transitions are pending.');
  }
  state[field] += 1;
  const preceding = state.tail;
  let release;
  state.tail = new Promise(resolve => { release = resolve; });
  await preceding;
  try { return await task(); }
  finally {
    state[field] -= 1;
    release();
    if (!state.opens && !state.stops && PROXY_TRANSITIONS.get(key) === state) PROXY_TRANSITIONS.delete(key);
  }
}

function metadataValid(metadata, id) {
  try { assertProfileRecord(metadata); } catch { return false; }
  if (metadata.cloneSource !== undefined) {
    const source = metadata.cloneSource;
    if (metadata.profile !== PRIVATE_WORKSPACE_PROFILE || !source || typeof source !== 'object' || Array.isArray(source)
      || Object.keys(source).sort().join(',') !== 'attemptId,journalOwner,recoveryEpoch,recoveryId,workerId'
      || typeof source.workerId !== 'string' || !APP.test(source.workerId) || source.workerId === id
      || ['attemptId', 'journalOwner', 'recoveryId'].some(key => typeof source[key] !== 'string' || !UUID.test(source[key]))
      || source.attemptId === metadata.attemptId || source.recoveryId === metadata.recoveryId
      || !Number.isSafeInteger(source.recoveryEpoch) || source.recoveryEpoch <= 0) return false;
  }
  return metadata?.format === 'flujo-managed-deployment' && metadata.version === 1 && metadata.id === id
    && UUID.test(metadata.attemptId ?? '') && PHASES.has(metadata.phase)
    && (metadata.journalOwner === undefined || UUID.test(metadata.journalOwner))
    && metadata.image !== undefined && WORKSPACE.test(metadata.workspace ?? '') && ORG.test(metadata.org ?? '')
    && (metadata.network === undefined || (typeof metadata.network === 'string'
      && NETWORK.test(metadata.network) && metadata.network !== 'default'))
    && (metadata.phase !== 'destroyed' || RETIREMENTS.has(metadata.retirement));
}

function matchingJournal(journal, metadata, { requireOwner = true } = {}) {
  assertSameProfile(journal, metadata);
  if (journal.app !== metadata.id || journal.image !== metadata.image || journal.workspace !== metadata.workspace
    || journal.org !== metadata.org || journal.network !== metadata.network || !UUID.test(journal.owner ?? '')
    || (requireOwner && metadata.journalOwner !== journal.owner)
    || (metadata.journalOwner && metadata.journalOwner !== journal.owner)) {
    throw new Error('Managed deployment and journal identities do not match. Keep all files and reconcile the attempt.');
  }
}

function captureNeverCreatedApp(journal) {
  return journal.state === 'failed' && journal.stage === 'snapshot' && journal.appCreated === false
    && !journal.appId && !journal.machineId && !journal.volumeId && !journal.ownershipConfirmed;
}

/** The same application service is usable by the CLI and a future MCP adapter. */
export class ManagedCloud {
  /** Source contract marker for explicit product network propagation and readback. */
  static get privateNetworkContractVersion() { return 1; }

  constructor({ env = process.env, directory, fetchImpl = fetch, discover = discoverSources,
    resolveImage = resolveWorkerImage, fly, bridge, progress = () => undefined, writeJson = writePrivateJson } = {}) {
    this.env = { ...env };
    this.directory = path.resolve(directory || env.FLUJO_CLOUD_HOME || path.join(os.homedir(), '.flujo-cloud'));
    this.fetch = fetchImpl;
    this.discover = discover;
    this.resolveImage = resolveImage;
    this.fly = fly;
    this.bridge = bridge;
    this.progress = progress;
    this.writeJson = writeJson;
  }

  async runtime() {
    if (!this.fly) {
      if (!this.env.FLYCTL_PATH) {
        const conventional = path.join(os.homedir(), '.fly', 'bin', process.platform === 'win32' ? 'flyctl.exe' : 'flyctl');
        try { if ((await fs.stat(conventional)).isFile()) this.env.FLYCTL_PATH = conventional; }
        catch (error) { if (error.code !== 'ENOENT') throw new Error('Could not inspect the local Fly CLI installation.'); }
      }
      this.fly = createFlyRunner({ env: this.env, binary: this.env.FLYCTL_PATH || 'flyctl' });
    }
    this.bridge ??= new CloudBridge({ fly: this.fly, fetchImpl: this.fetch, env: this.env, progress: this.progress });
    return this.bridge;
  }

  async json(url, { token, workspace, label = 'FLUJO', maxBytes = 8 * 1024 * 1024 } = {}) {
    let response;
    try {
      response = await this.fetch(url, { headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(workspace ? { 'x-flujo-workspace': workspace } : {}),
      }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
    } catch { throw new Error(`${label} could not be reached.`); }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 423) throw new Error('Unlock the selected workspace in local FLUJO, then try again.');
      throw new Error(`${label} rejected the request (HTTP ${response.status}).`);
    }
    try { return JSON.parse((await boundedBody(response, maxBytes)).toString('utf8')); }
    catch { throw new Error(`${label} returned an invalid or oversized response.`); }
  }

  async source(input = {}) {
    const origin = input.source ? loopbackOrigin(input.source) : undefined;
    const sources = await this.discover({ source: origin, env: this.env, fetchImpl: this.fetch });
    if (sources.length > 1) throw new Error('Multiple local FLUJO instances are running. Use sources, then select one with --source URL.');
    if (sources.length === 1) {
      if (!path.isAbsolute(sources[0].dataRoot ?? '')) throw new Error('Local FLUJO discovery lacks a valid data-root identity.');
      return sources[0];
    }
    // Legacy/operator deployments remain in CloudBridge with explicit --journal.
    // Managed deployments need the verified data root to keep newly generated
    // worker credentials outside every workspace that can enter the snapshot.
    throw new Error('No registered local FLUJO instance is available. Start an updated native FLUJO installation, then run sources. Older/container installations can use operator mode with --journal.');
  }

  async sources() {
    const sources = await this.discover({ env: this.env, fetchImpl: this.fetch });
    return sources.map(({ source, instanceId, appRoot, dataRoot }) => ({ source, instanceId, appRoot, dataRoot }));
  }

  async workspaces(input = {}) {
    const source = await this.source(input);
    const result = await this.json(new URL('/api/workspaces', source.source), { token: source.token, label: 'Local workspace discovery' });
    if (!Array.isArray(result.workspaces) || result.workspaces.some(workspace => !WORKSPACE.test(workspace?.name ?? ''))) {
      throw new Error('Local FLUJO returned an invalid workspace inventory.');
    }
    return { source: source.source, workspaces: result.workspaces.map(workspace => ({ name: workspace.name })), defaultWorkspace: result.defaultWorkspace };
  }

  async organization(input) {
    await this.runtime();
    let organizations;
    try { organizations = JSON.parse(await this.fly.run(['orgs', 'list', '--json'])); }
    catch { throw new Error('Fly account discovery failed. Install/sign in with the Fly CLI, then try again.'); }
    const slugs = Array.isArray(organizations) ? organizations.map(org => pick(org, 'Slug'))
      : organizations && typeof organizations === 'object' ? Object.keys(organizations) : [];
    if (!slugs.length || slugs.some(slug => !ORG.test(slug))) throw new Error('Fly returned no usable organizations. Sign in with the Fly CLI.');
    if (input) {
      if (!ORG.test(input) || !slugs.includes(input)) throw new Error('The selected Fly organization is not available to the signed-in account.');
      return input;
    }
    if (slugs.length !== 1) throw new Error(`Choose the billing organization with --org: ${slugs.join(', ')}.`);
    return slugs[0];
  }

  preparationProfile(input) {
    const profile = deploymentProfile(input.profile);
    if (profile === PRIVATE_WORKSPACE_PROFILE && (typeof input.workspace !== 'string'
      || (input.app !== undefined && typeof input.app !== 'string')
      || (input.org !== undefined && typeof input.org !== 'string')
      || (input.region !== undefined && typeof input.region !== 'string')
      || (input.defaultFlowIds !== undefined))) {
      throw new Error('Private-workspace requires primitive deployment identities; select call defaults with flowIds.');
    }
    if (!WORKSPACE.test(input.workspace ?? '')) throw new Error('Choose a workspace with --workspace NAME. Use workspaces to list local choices.');
    if (input.region && !REGION.test(input.region)) throw new Error('Choose a valid three-letter Fly region.');
    if (input.app && !APP.test(input.app)) throw new Error('Choose a valid new Fly app name.');
    if (input.network !== undefined && (typeof input.network !== 'string'
      || !NETWORK.test(input.network) || input.network === 'default')) {
      throw new Error('Choose a valid nondefault Fly private network name.');
    }
    return profile;
  }

  async prepare(input = {}) {
    this.preparationProfile(input);
    return this.#prepareSource(input, await this.source(input));
  }

  async #prepareSource(input, source, { inheritedDefaults } = {}) {
    const profile = this.preparationProfile(input);
    if (source.dataRoot) {
      const relative = path.relative(path.resolve(source.dataRoot, 'workspaces'), this.directory);
      if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
        throw new Error('Private cloud-controller state must be stored outside the source workspace namespace.');
      }
    }
    const infoUrl = new URL('/api/snapshot/info', source.source);
    infoUrl.searchParams.set('workspace', input.workspace);
    const info = await this.json(infoUrl, { token: source.token, workspace: input.workspace, label: 'Local snapshot preflight', maxBytes: 64 * 1024 });
    if (info.workspace !== input.workspace || info.capability !== 'available') throw new Error('The selected workspace is unavailable or busy. Finish its active snapshot/mutation and try again.');
    if (profile === PRIVATE_WORKSPACE_PROFILE) assertSnapshotSourceCapability(info.workerCompatibility);
    const snapshotTransfer = snapshotTransferContract(info.workerCompatibility);
    const flowUrl = new URL('/api/flow', source.source);
    flowUrl.searchParams.set('workspace', input.workspace);
    const flows = await this.json(flowUrl, { token: source.token, workspace: input.workspace, label: 'Local flow discovery' });
    if (!Array.isArray(flows) || flows.some(flow => !ID.test(flow?.id ?? '') || typeof flow.name !== 'string')) throw new Error('Local FLUJO returned invalid flow identities.');
    if (input.flowIds !== undefined && (!Array.isArray(input.flowIds) || input.flowIds.length > 100)) {
      throw new Error('Choose at most 100 default flow IDs or names.');
    }
    const defaultFlow = flows.find(flow => flow.id === 'default-agent-flujo')?.id || (flows.length === 1 ? flows[0].id : undefined);
    const requested = input.flowIds?.length ? input.flowIds : inheritedDefaults !== undefined ? inheritedDefaults : defaultFlow ? [defaultFlow]
      : profile === PRIVATE_WORKSPACE_PROFILE ? [] : [''];
    const selected = requested.map(identifier => {
      if (typeof identifier !== 'string' || !identifier) throw new Error('Select a flow with --flow ID_OR_NAME.');
      const exact = flows.filter(flow => flow.id === identifier);
      const matches = exact.length ? exact : flows.filter(flow => flow.name === identifier);
      if (matches.length !== 1) throw new Error('A selected flow is missing or ambiguous. Use its exact flow ID.');
      if (flows.filter(flow => flow.name === matches[0].name).length !== 1) throw new Error('The selected flow name is ambiguous. Give it a unique name in FLUJO.');
      return { id: matches[0].id, name: matches[0].name };
    }).filter((flow, index, all) => all.findIndex(other => other.id === flow.id) === index);
    const resolved = await this.resolveImage({ source: info.workerCompatibility, image: input.image, channel: input.channel,
      profile, fetchImpl: this.fetch });
    assertRecipientImage(snapshotTransfer, resolved);
    const sourceBinding = profile === PRIVATE_WORKSPACE_PROFILE ? snapshotSourceBinding(info.workerCompatibility, resolved) : {};
    const org = await this.organization(input.org);
    const app = input.app || `flujo-${input.workspace.toLowerCase().replaceAll('_', '-').slice(0, 28)}-${randomUUID().slice(0, 8)}`;
    const journal = this.paths(app).journal;
    const options = validateOptions({ ...input, source: source.source, workspace: input.workspace,
      image: resolved.image, org, region: input.region || 'iad', app, journal, profile,
      flowIds: selected.map(flow => flow.id), ...sourceBinding,
      ...(snapshotTransfer === undefined ? {} : { snapshotTransfer }) });
    return { options, source, resolved, selected };
  }

  async preflight(input) {
    const { options, source, resolved, selected } = await this.prepare(input);
    return { source: source.source, workspace: options.workspace, flows: selected, org: options.org,
      region: options.region, cpuKind: options.cpuKind, image: resolved, readyToDeploy: true,
      ...(options.profile === PRIVATE_WORKSPACE_PROFILE ? { profile: options.profile, captureScope: 'workspace',
        portability: 'checked-during-full-capture-before-provisioning' } : {}) };
  }

  paths(id) {
    if (!APP.test(id ?? '')) throw new Error('Use a worker ID returned by up or list.');
    const root = path.join(this.directory, 'workers');
    return { root, journal: path.join(root, `${id}.journal.json`), credentials: path.join(root, `${id}.credentials.json`),
      metadata: path.join(root, `${id}.deployment.json`), operationLock: path.join(root, `${id}.managed.lock`),
      proxyDirectory: path.join(root, 'proxies', id) };
  }

  async proxyRecords(files) {
    let names;
    try { await assertPrivateDirectory(files.proxyDirectory); names = await fs.readdir(files.proxyDirectory); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    if (names.length > MAX_OWNED_PROXIES || names.some(name => !UUID.test(name.slice(0, -5)) || !name.endsWith('.json'))) {
      throw new Error('Owned proxy records are incomplete or exceed the supported limit; preserve them for reconciliation.');
    }
    const records = [];
    for (const name of names) {
      const filename = path.join(files.proxyDirectory, name);
      const record = await readPrivateJson(filename, { maxBytes: 4096 });
      if (record?.format !== 'flujo-owned-proxy' || record.version !== 1 || record.app !== path.basename(files.proxyDirectory)
        || record.proxyId !== name.slice(0, -5) || !UUID.test(record.generation ?? '')
        || !UUID.test(record.attemptId ?? '') || !UUID.test(record.owner ?? '')
        || !['opening', 'open', 'close-unknown'].includes(record.state)) {
        throw new Error('Owned proxy record identity is invalid; preserve it for reconciliation.');
      }
      records.push({ filename, record });
    }
    return records;
  }

  async assertProxyFence(files, action) {
    if (action === 'proxy-stop') return;
    const records = await this.proxyRecords(files);
    if (action !== 'proxy-open' && records.length) {
      throw new Error('An owned proxy has an active or uncertain original cleanup hold. Close or reconcile it first.');
    }
    if (action === 'proxy-open' && (records.length >= MAX_OWNED_PROXIES || records.some(({ filename, record }) => {
      const active = ACTIVE_PROXIES.get(filename);
      return record.state !== 'open' || record.generation !== PROXY_GENERATION
        || active?.state !== 'open' || JSON.stringify(active.record) !== JSON.stringify(record);
    }))) {
      throw new Error('An owned proxy has an active or uncertain original cleanup hold. Close or reconcile it first.');
    }
  }

  async operation(id, action, task, { create = false, retainLock = () => false } = {}) {
    if (typeof retainLock !== 'function') throw new Error('Managed lock retention must be an internal synchronous callback.');
    const files = this.paths(id);
    if (create) {
      await ensurePrivateDirectory(this.directory);
      await ensurePrivateDirectory(files.root);
    } else await assertPrivateDirectory(files.root);
    const operationId = randomUUID();
    try {
      await writePrivateJson(files.operationLock, { format: 'flujo-managed-operation', version: 1,
        id, operationId, action, pid: process.pid }, { exclusive: true });
    } catch (error) {
      if (error.code === 'EEXIST') throw Object.assign(new Error('This worker has an active or interrupted managed operation. Reconcile it before removing its managed lock.'), { code: 'MANAGED_BUSY' });
      throw error;
    }
    let result;
    let taskError;
    try { await this.assertProxyFence(files, action); result = await task(files); } catch (error) { taskError = error; }
    try {
      const lock = await readPrivateJson(files.operationLock);
      if (lock.format !== 'flujo-managed-operation' || lock.id !== id || lock.operationId !== operationId) {
        throw new Error('Managed operation lock identity changed; refusing to remove it.');
      }
      if (!retainLock()) await fs.unlink(files.operationLock);
    } catch (cleanupError) {
      throw Object.assign(new Error('Managed operation lock cleanup is unconfirmed; keep its records and reconcile the original outcome.',
        { cause: taskError ?? cleanupError }), { code: 'MANAGED_LOCK_CLEANUP_UNKNOWN', cleanupCause: cleanupError,
        ...(result === undefined ? {} : { taskResult: result, ...(['clone', 'up'].includes(action) ? { targetResult: result } : {}) }),
        ...(action === 'inspect' && result === undefined && taskError?.taskResult !== undefined ? { taskResult: taskError.taskResult } : {}),
        ...(result !== undefined || taskError?.targetResult === undefined ? {} : { targetResult: taskError.targetResult }) });
    }
    if (taskError) throw taskError;
    return result;
  }

  async saveMetadata(files, metadata) {
    const current = await readPrivateJson(files.metadata);
    if (!metadataValid(current, metadata.id) || current.attemptId !== metadata.attemptId) {
      throw new Error('Managed attempt identity changed; refusing to replace its metadata.');
    }
    assertSameProfile(current, metadata);
    if (JSON.stringify(current.cloneSource) !== JSON.stringify(metadata.cloneSource)) {
      throw new Error('Managed clone lineage changed; refusing to replace its metadata.');
    }
    await this.writeJson(files.metadata, metadata);
  }

  async bindJournal(files, metadata, phase = metadata.phase, { expectedJournal } = {}) {
    const journal = await optional(() => new Journal(files.journal).read());
    if (!journal) return null;
    if (expectedJournal !== undefined && JSON.stringify(journal) !== JSON.stringify(expectedJournal)) {
      throw new Error('Target journal changed during outcome reconciliation; preserve the original attempt.');
    }
    matchingJournal(journal, metadata, { requireOwner: false });
    if (journal.state !== (phase === 'ready' ? 'ready' : 'failed')) {
      throw new Error('Worker provisioning outcome does not match its journal. Keep the attempt files and reconcile them.');
    }
    const next = { ...metadata, journalOwner: journal.owner, phase };
    await this.saveMetadata(files, next);
    return next;
  }

  async credential(files, metadata, { required = false } = {}) {
    const credentials = await optional(() => readPrivateJson(files.credentials));
    if (!credentials && !required) return null;
    if (credentials?.format !== 'flujo-worker-credential' || credentials.version !== 1
      || credentials.id !== metadata.id || credentials.attemptId !== metadata.attemptId) {
      throw new Error('Worker credential does not match this managed attempt; refusing to use or remove it.');
    }
    return credentials;
  }

  async retire(files, metadata, retirement) {
    // Record the confirmed outcome before deleting the matching credential. A
    // crash between these writes can safely finish on the next down command.
    await this.credential(files, metadata);
    await this.saveMetadata(files, { ...metadata, phase: 'destroyed', retirement });
    if (await this.credential(files, metadata)) await fs.unlink(files.credentials);
    return { app: metadata.id, worker: metadata.id, state: 'destroyed', localOnly: retirement !== 'cloud-confirmed' };
  }

  async up(input) {
    return this.#upPrepared(await this.prepare(input));
  }

  async #upPrepared(prepared, { onSourceCleanupUncertain, sourceIdentity } = {}) {
    const { source, resolved, selected } = prepared;
    const options = withRecoveryIdentity(prepared.options);
    if (sourceIdentity && (options.app === sourceIdentity.workerId || options.recoveryId === sourceIdentity.recoveryId)) {
      throw new Error('Clone target requires a fresh app and recovery identity distinct from its source.');
    }
    let retainTargetLock = false;
    const publicResult = result => ({ ...result, worker: options.app, flows: selected, region: options.region, org: options.org,
      cpuKind: options.cpuKind,
      image: resolved.mode === 'official' ? { version: resolved.applicationVersion, revision: resolved.revision } : { mode: 'explicit' } });
    return this.operation(options.app, 'up', async files => {
      for (const filename of [files.metadata, files.credentials, files.journal, `${files.journal}.lock`, `${files.journal}.next`]) {
        if (await optional(() => fs.lstat(filename))) throw new Error('A managed attempt or recovery artifact already exists for this worker. Reconcile it or choose a new app name.');
      }
      const attemptId = randomUUID();
      if (sourceIdentity?.attemptId === attemptId) throw new Error('Clone target attempt identity must differ from its source.');
      const token = randomBytes(32).toString('base64url');
      let metadata = { format: 'flujo-managed-deployment', version: 1, id: options.app, attemptId, phase: 'preparing',
        source: source.source, workspace: options.workspace, org: options.org, region: options.region,
        ...(options.network ? { network: options.network } : {}),
        cpuKind: options.cpuKind, image: resolved.image, createdAt: new Date().toISOString() };
      metadata = { ...metadata, ...profileFields(options) };
      if (sourceIdentity) metadata.cloneSource = { ...sourceIdentity };
      await this.writeJson(files.metadata, metadata, { exclusive: true });
      await this.writeJson(files.credentials, { format: 'flujo-worker-credential', version: 1, id: options.app, attemptId, token }, { exclusive: true });
      const bridge = await this.runtime();
      this.progress(`Deploying ${options.workspace} with ${resolved.mode === 'official' ? `official FLUJO ${resolved.applicationVersion}` : 'the selected custom image'}.`);
      metadata = { ...metadata, phase: 'provisioning' };
      // This durable fence precedes calling the bridge. A missing journal after
      // this point is uncertain and must never trigger automatic local cleanup.
      await this.saveMetadata(files, metadata);
      let result;
      try {
        result = await bridge.up(options, { ...this.env, FLUJO_SNAPSHOT_CONTROL_TOKEN: source.token, FLUJO_CLOUD_CONTROL_TOKEN: token },
          { onSourceCleanupUncertain, targetAttemptId: attemptId });
      } catch (error) {
        const journalCleanupUnknown = error.code === 'JOURNAL_LOCK_CLEANUP_UNKNOWN';
        const snapshotCleanupUnknown = error.code === 'SNAPSHOT_CLEANUP_UNKNOWN';
        if (journalCleanupUnknown || snapshotCleanupUnknown) retainTargetLock = true;
        let targetResult;
        let reconciliationCause;
        // The operator interface has a separate journal lock. A journal created
        // concurrently by that interface is not ours to adopt after contention.
        if (error.code !== 'EEXIST' && !error.message?.startsWith('This worker journal is locked by another command.')) {
          try {
            if (journalCleanupUnknown && error.taskResult?.state === 'ready') {
              const observed = error.taskResult;
              const current = await new Journal(files.journal).read();
              matchingJournal(current, metadata, { requireOwner: false });
              if (current.state !== 'ready' || current.stage !== 'ready' || observed.app !== options.app
                || observed.workspace !== options.workspace || observed.machineId !== current.machineId
                || typeof observed.journal !== 'string' || path.resolve(observed.journal) !== files.journal) {
                throw new Error('Ready target result does not match the saved target journal; keep the original attempt.');
              }
              targetResult = publicResult(observed);
              if (!await this.bindJournal(files, metadata, 'ready', { expectedJournal: current })) {
                throw new Error('Ready target journal disappeared during reconciliation.');
              }
            } else await this.bindJournal(files, metadata);
          } catch (cause) {
            reconciliationCause = cause;
            retainTargetLock = true;
          }
        }
        if (journalCleanupUnknown || snapshotCleanupUnknown || reconciliationCause) {
          throw Object.assign(new Error('Target outcome or journal cleanup is unconfirmed; its managed fence is retained. Reconcile the original target before another operation.',
            { cause: error }), { code: 'MANAGED_TARGET_RECONCILIATION_UNKNOWN', targetWorker: options.app,
            ...(targetResult === undefined ? {} : { targetResult }),
            ...(reconciliationCause === undefined ? {} : { reconciliationCause }) });
        }
        throw error;
      }
      let targetResult;
      try {
        if (result.state !== 'ready') {
          throw new Error('Worker provisioning outcome is incomplete. Keep the attempt files and reconcile its journal.');
        }
        // A completed bridge outcome must survive a later local binding failure.
        // Keeping it does not turn an unconfirmed metadata write into success.
        targetResult = publicResult(result);
        if (!await this.bindJournal(files, metadata, 'ready')) {
          throw new Error('Worker provisioning outcome is incomplete. Keep the attempt files and reconcile its journal.');
        }
      } catch (cause) {
        retainTargetLock = true;
        throw Object.assign(new Error('Target outcome binding is unconfirmed; its managed fence is retained. Reconcile the original target before another operation.',
          { cause }), { code: 'MANAGED_TARGET_RECONCILIATION_UNKNOWN', targetWorker: options.app,
          ...(targetResult === undefined ? {} : { targetResult }), reconciliationCause: cause });
      }
      return targetResult;
    }, { create: true, retainLock: () => retainTargetLock });
  }

  async clone(sourceWorkerId, targetOptions = {}) {
    if (typeof sourceWorkerId !== 'string') throw new Error('Clone source must be a saved worker ID string.');
    this.paths(sourceWorkerId);
    if (!targetOptions || typeof targetOptions !== 'object' || Array.isArray(targetOptions)
      || Object.keys(targetOptions).some(key => !CLONE_TARGET_OPTIONS.has(key) && targetOptions[key] !== undefined)) {
      throw new Error('Clone targets cannot override source, token, data root, journal or recovery identities.');
    }
    if (targetOptions.profile !== undefined && targetOptions.profile !== PRIVATE_WORKSPACE_PROFILE) {
      throw new Error('Clone always creates a new private-workspace target.');
    }
    if (targetOptions.app === sourceWorkerId) throw new Error('Clone target app must differ from its source.');
    const options = Object.fromEntries(Object.entries(targetOptions).filter(([key, value]) => CLONE_TARGET_OPTIONS.has(key) && value !== undefined));
    let retainSourceLock = false;
    return this.operation(sourceWorkerId, 'clone', async () => {
      const { files, metadata, journal } = await this.deployment(sourceWorkerId);
      if (metadata.profile !== PRIVATE_WORKSPACE_PROFILE || metadata.phase !== 'ready'
        || journal.state !== 'ready' || journal.stage !== 'ready') {
        throw new Error('Only an owned ready private-workspace source may be cloned; reconcile OFF, unknown or incomplete state first.');
      }
      if (options.workspace !== undefined && options.workspace !== metadata.workspace) {
        throw new Error('Clone must capture the source worker assigned workspace.');
      }
      // Keep a private-network source private unless the caller explicitly selects
      // another target network. Never silently create its clone on the default one.
      options.network ??= metadata.network;
      // A clone runs on the same kind of CPU as its source unless the caller chooses another.
      options.cpuKind ??= journal.cpuKind;
      const credential = await this.credential(files, metadata, { required: true });
      const token = controlToken(credential.token, 'Saved source worker credential');
      const bridge = await this.runtime();
      return bridge.withSnapshotSource({ journal: files.journal, expectedRecord: journal,
        timeoutMs: options.timeoutMs ?? 600_000 }, { ...this.env, FLUJO_CLOUD_CONTROL_TOKEN: token },
      async (source, hooks) => {
        const prepared = await this.#prepareSource({ ...options, workspace: metadata.workspace,
          profile: PRIVATE_WORKSPACE_PROFILE }, source, { inheritedDefaults: journal.defaultFlowIds });
        return this.#upPrepared(prepared, { onSourceCleanupUncertain: hooks.onCleanupUncertain,
          sourceIdentity: { workerId: metadata.id, attemptId: metadata.attemptId, journalOwner: journal.owner,
            recoveryId: metadata.recoveryId, recoveryEpoch: metadata.recoveryEpoch } });
      }, { onCleanupUncertain: () => { retainSourceLock = true; } });
    }, { retainLock: () => retainSourceLock });
  }

  async deployment(id, { optionalJournal = false, allowUnboundJournal = false } = {}) {
    const files = this.paths(id);
    const metadata = await readPrivateJson(files.metadata);
    if (!metadataValid(metadata, id)) throw new Error('Managed deployment identity is invalid.');
    const journal = optionalJournal ? await optional(() => new Journal(files.journal).read()) : await new Journal(files.journal).read();
    if (journal) matchingJournal(journal, metadata, { requireOwner: !allowUnboundJournal || Boolean(metadata.journalOwner) });
    return { files, metadata, journal };
  }

  async openOwnedProxy(input) {
    const identity = input && typeof input === 'object' && !Array.isArray(input) ? Object.freeze({ ...input }) : input;
    if (!identity || typeof identity !== 'object' || Array.isArray(identity)
      || Object.keys(identity).sort().join(',') !== 'app,appId,machineId,network,org,workspace'
      || typeof identity.app !== 'string' || !APP.test(identity.app)
      || typeof identity.appId !== 'string' || !ID.test(identity.appId)
      || typeof identity.org !== 'string' || !ORG.test(identity.org)
      || typeof identity.network !== 'string' || !NETWORK.test(identity.network) || identity.network === 'default'
      || typeof identity.machineId !== 'string' || !ID.test(identity.machineId)
      || typeof identity.workspace !== 'string' || !WORKSPACE.test(identity.workspace)) {
      throw new Error('Owned proxy requires exact primitive private-worker identities.');
    }
    let openedHandle;
    const transitionKey = this.paths(identity.app).operationLock;
    try { return await withProxyTransition(transitionKey, 'open', () => this.operation(identity.app, 'proxy-open',
      files => new Journal(files.journal).locked(async () => {
      const { metadata, journal } = await this.deployment(identity.app);
      if (metadata.phase !== 'ready' || journal.state !== 'ready' || journal.stage !== 'ready'
        || metadata.profile !== PRIVATE_WORKSPACE_PROFILE || journal.profile !== PRIVATE_WORKSPACE_PROFILE
        || !metadata.network || !journal.appCreated || !journal.ownershipConfirmed
        || journal.appId !== identity.appId || journal.machineId !== identity.machineId
        || metadata.id !== identity.app || journal.app !== identity.app
        || metadata.org !== identity.org || metadata.network !== identity.network
        || metadata.workspace !== identity.workspace) {
        throw new Error('Owned proxy identities do not match a ready private managed deployment.');
      }
      const bridge = await this.runtime();
      if (typeof bridge.openOwnedProxy !== 'function') throw new Error('The selected SDK bridge lacks owned proxy support.');
      const proxyId = randomUUID();
      const filename = path.join(files.proxyDirectory, `${proxyId}.json`);
      const intent = { format: 'flujo-owned-proxy', version: 1, proxyId, generation: PROXY_GENERATION,
        app: identity.app, appId: identity.appId, org: identity.org, network: identity.network,
        machineId: identity.machineId, workspace: identity.workspace,
        attemptId: metadata.attemptId, owner: journal.owner, state: 'opening' };
      const proxy = await bridge.openOwnedProxy(journal, async () => {
        await ensurePrivateDirectory(files.proxyDirectory);
        await writePrivateJson(filename, intent, { exclusive: true });
      }, this.env);
      let origin;
      try {
        origin = loopbackOrigin(proxy.origin);
        if (typeof proxy.check !== 'function' || typeof proxy.stop !== 'function') {
          throw new Error('Owned proxy helper returned an incomplete handle.');
        }
        const open = { ...intent, state: 'open' };
        await writePrivateJson(filename, open);
        const active = { state: 'open', record: open, proxy };
        ACTIVE_PROXIES.set(filename, active);
        let stopPromise;
        openedHandle = Object.freeze({ origin,
          check: () => {
            if (active.state !== 'open') throw new Error('Owned proxy is closing or has an uncertain cleanup outcome.');
            return proxy.check();
          },
          stop: () => {
            stopPromise ??= (async () => {
              active.state = 'stopping';
              let observed = false;
              try {
                const result = await proxy.stop();
                observed = result?.childClosed === true;
                if (!observed) throw new Error('Owned proxy child close was not observed.');
                await withProxyTransition(transitionKey, 'stop', () => this.operation(identity.app, 'proxy-stop', async () => {
                  const current = await readPrivateJson(filename, { maxBytes: 4096 });
                  if (JSON.stringify(current) !== JSON.stringify(active.record)) {
                    throw new Error('Owned proxy record changed before cleanup.');
                  }
                  await fs.unlink(filename);
                }));
                active.state = 'closed';
                ACTIVE_PROXIES.delete(filename);
                return { childClosed: true };
              } catch (cause) {
                active.state = 'unknown';
                if (!observed) {
                  try {
                    await withProxyTransition(transitionKey, 'stop', () => this.operation(identity.app, 'proxy-stop', async () => {
                      const current = await readPrivateJson(filename, { maxBytes: 4096 });
                      if (JSON.stringify(current) !== JSON.stringify(active.record)) {
                        throw new Error('Owned proxy record changed before uncertain-close hold.');
                      }
                      await writePrivateJson(filename, { ...active.record, state: 'close-unknown' });
                    }));
                  } catch { /* The existing durable record still blocks later opens and mutations. */ }
                }
                throw Object.assign(new Error('Owned proxy cleanup is unconfirmed; preserve the original record and reconcile the child.',
                  { cause }), { code: 'PROXY_CLEANUP_UNKNOWN' });
              }
            })();
            return stopPromise;
          } });
        return openedHandle;
      } catch (error) {
        // A handle exists but cannot be safely returned. Keep the opening intent even
        // if a best-effort close succeeds; its original outcome needs reconciliation.
        try { await proxy?.stop?.(); } catch { /* Original opening intent remains the cleanup hold. */ }
        throw error;
      }
    }))); }
    catch (error) {
      // If a journal/managed lock fails after opening, the caller never receives
      // the handle. Attempt its original close once; uncertain cleanup stays held.
      if (openedHandle) await openedHandle.stop().catch(() => undefined);
      throw error;
    }
  }

  async call(id, { request, conversationId, timeoutMs } = {}) {
    return this.operation(id, 'call', async () => {
      const { files, metadata, journal } = await this.deployment(id);
      if (metadata.phase === 'destroyed') throw new Error('This managed deployment has been retired.');
      const credentials = await this.credential(files, metadata, { required: true });
      const token = controlToken(credentials.token, 'Saved worker credential');
      if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('Provide a JSON flow request.');
      const defaultModel = journal.profile === PRIVATE_WORKSPACE_PROFILE
        ? request.model === undefined && journal.defaultFlowIds.length === 1 ? journal.defaultFlowIds[0] : request.model
        : request.model || (journal.flowIds?.length === 1 ? journal.flowIds[0] : undefined);
      if (journal.profile === PRIVATE_WORKSPACE_PROFILE && (metadata.phase !== 'ready'
        || journal.state !== 'ready' || journal.stage !== 'ready')) {
        throw new Error('Private-workspace provisioning is incomplete or unknown; reconcile before dispatch.');
      }
      if (journal.profile === PRIVATE_WORKSPACE_PROFILE && (typeof defaultModel !== 'string' || !ID.test(defaultModel))) {
        throw new Error('Choose an exact restored flow ID, or one recorded default flow, before calling this private workspace.');
      }
      const bridge = await this.runtime();
      const response = await bridge.call({ journal: files.journal, request: { ...request, model: defaultModel }, conversationId, timeoutMs }, {
        ...this.env, FLUJO_CLOUD_CONTROL_TOKEN: token,
      });
      if ([token, this.env.FLUJO_SNAPSHOT_CONTROL_TOKEN, this.env.FLY_API_TOKEN].filter(value => typeof value === 'string' && value.length >= 8)
        .some(value => response.body.includes(value) || response.body.includes(JSON.stringify(value).slice(1, -1)))) {
        throw new Error('The worker response contained a controller credential and was withheld.');
      }
      return response;
    });
  }

  async inspect(id, { timeoutMs = 30_000 } = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120_000) throw new Error('Invalid inspection timeout.');
    let retainLock = false;
    return this.operation(id, 'inspect', async () => {
      const { files, metadata, journal } = await this.deployment(id);
      if (metadata.phase !== 'ready' || journal.state !== 'ready' || journal.stage !== 'ready') {
        throw new Error('Only a ready managed worker may be inspected; reconcile OFF, unknown or incomplete state first.');
      }
      const credential = await this.credential(files, metadata, { required: true });
      const token = controlToken(credential.token, 'Saved worker credential');
      const bridge = await this.runtime();
      return bridge.inspect({ journal: files.journal, expectedRecord: journal, timeoutMs }, {
        ...this.env, FLUJO_CLOUD_CONTROL_TOKEN: token,
      }, { onCleanupUncertain: () => { retainLock = true; } });
    }, { retainLock: () => retainLock });
  }

  async list() {
    const directory = path.join(this.directory, 'workers');
    let files;
    try { files = await fs.readdir(directory); }
    catch (error) { if (error.code === 'ENOENT') return []; throw new Error('Could not read managed worker inventory.'); }
    if (files.length > 10_000) throw new Error('Managed worker inventory exceeds the supported limit.');
    const results = [];
    for (const file of files.filter(file => file.endsWith('.deployment.json')).sort()) {
      const id = file.slice(0, -'.deployment.json'.length);
      const paths = this.paths(id);
      const metadata = await readPrivateJson(paths.metadata);
      if (!metadataValid(metadata, id)) throw new Error('Managed deployment identity is invalid.');
      let journal;
      try { journal = (await this.deployment(id, { allowUnboundJournal: true })).journal; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      results.push({ worker: id, workspace: metadata.workspace, org: metadata.org, region: metadata.region,
        ...(metadata.cpuKind === undefined ? {} : { cpuKind: metadata.cpuKind }),
        state: metadata.phase === 'destroyed' ? 'destroyed' : journal?.state || metadata.phase,
        phase: metadata.phase, machineId: journal?.machineId || null, stateSource: journal ? 'local-journal' : 'local-attempt' });
    }
    return results;
  }

  async down(id) {
    return this.operation(id, 'down', async () => {
      const { files, metadata, journal } = await this.deployment(id, { optionalJournal: true });
      await this.credential(files, metadata);
      if (metadata.phase === 'destroyed') {
        if (journal && journal.state !== 'destroyed') throw new Error('Managed retirement and journal state disagree; reconcile before cleanup.');
        return this.retire(files, metadata, metadata.retirement);
      }
      if (!journal) {
        if (metadata.phase !== 'preparing') throw new Error('The provisioning journal is missing and cloud creation may have begun. Keep credentials and reconcile the remote state.');
        return this.retire(files, metadata, 'local-preparation');
      }
      if (metadata.phase === 'provisioning' && captureNeverCreatedApp(journal)) {
        // Use the bridge journal lock too: an operator command must not race the
        // final capture-only check. Preserve the journal as the audit record.
        await new Journal(files.journal).locked(async () => {
          const current = await new Journal(files.journal).read();
          matchingJournal(current, metadata);
          if (!captureNeverCreatedApp(current)) throw new Error('The capture-only recovery state changed; refusing local cleanup.');
          await new Journal(files.journal).save({ ...current, state: 'destroyed', stage: 'destroyed' });
        });
        return this.retire(files, metadata, 'local-capture');
      }
      if (metadata.phase === 'provisioning' && journal.state === 'destroyed' && journal.stage === 'destroyed'
        && journal.appCreated === false && !journal.appId && !journal.machineId && !journal.volumeId && !journal.ownershipConfirmed) {
        // Finish a capture-only retirement interrupted after saving the journal.
        return this.retire(files, metadata, 'local-capture');
      }
      const bridge = await this.runtime();
      const result = await bridge.down({ journal: files.journal });
      if (result.state === 'destroyed') return this.retire(files, metadata, 'cloud-confirmed');
      return { ...result, worker: id };
    });
  }
}
