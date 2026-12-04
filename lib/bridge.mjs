import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { Journal } from './journal.mjs';
import { assertPrivateDirectory } from './private-files.mjs';
import { createFlyRunner, unusedLoopbackPort } from './process.mjs';
import { captureSnapshot, controlToken, loopbackOrigin, boundedBody } from './snapshot.mjs';
import { createMachine, listOrgApps } from './machines.mjs';
import { resolveWorkerImage } from './images.mjs';
import { projectWorkerInventory } from './inspection.mjs';
import { snapshotTransferContract, assertRecipientImage, bindTransferObservation, retainRecipientKey,
  assertRecipientMachine, assertRecipientSecretNames } from './transfer.mjs';
import { PRIVATE_WORKSPACE_PROFILE, validateProfileOptions, withRecoveryIdentity,
  profileFields, assertProfileRecord, assertSnapshotSourceCapability, snapshotSourceBinding, bindSourceObservation } from './profiles.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const OWNER_KEY = 'flujo_cloud_owner';
const WORKER_COMMAND = ['node', '/app/scripts/launch-next.mjs', 'start', '-p', '4200', '-H', '::'];
const noOverrides = value => value == null || (Array.isArray(value) && value.length === 0);
// Fly sizes memory per CPU: a shared CPU takes 256 to 2048 MB in steps of 256, a performance
// CPU 2048 to 8192 MB in steps of 2048. A worker has two CPUs and needs at least 1024 MB.
const WORKER_CPUS = 2;
const WORKER_MEMORY = {
  shared: { initial: 2048, min: 1024, max: 2048 * WORKER_CPUS, step: 256 },
  performance: { initial: 2048 * WORKER_CPUS, min: 2048 * WORKER_CPUS, max: 8192 * WORKER_CPUS, step: 2048 },
};
const CPU_KINDS = Object.keys(WORKER_MEMORY);

const INSPECTION_PATHS = new Set(['/api/worker/status', '/api/flow', '/api/model', '/api/mcp/servers']);

// Bound the fetch and the streamed body with the same deadline. Remote error
// bodies and transport causes can contain configuration, so neither escapes.
async function inspectionJson(fetchImpl, proxy, record, token, pathname, deadline, maxBytes) {
  if (!INSPECTION_PATHS.has(pathname)) throw new Error('Unsupported worker inspection endpoint.');
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw Object.assign(new Error('Worker inspection timed out.'), { code: 'INSPECTION_TIMEOUT' });
  const controller = new AbortController();
  const timeout = Object.assign(new Error('Worker inspection timed out.'), { code: 'INSPECTION_TIMEOUT' });
  let response;
  let rejectAborted;
  const aborted = new Promise((_, reject) => { rejectAborted = reject; });
  const abort = () => rejectAborted(timeout);
  controller.signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(), Math.min(10_000, remaining));
  const bounded = task => Promise.race([task, aborted]);
  try {
    proxy.check();
    const url = new URL(pathname, loopbackOrigin(proxy.origin));
    url.searchParams.set('workspace', record.workspace);
    try {
      response = await bounded(Promise.resolve().then(() => fetchImpl(url, {
        method: 'GET', headers: { Authorization: `Bearer ${token}`, 'x-flujo-workspace': record.workspace },
        redirect: 'error', signal: controller.signal,
      })).then(result => {
        if (controller.signal.aborted) {
          void result.body?.cancel().catch(() => undefined);
          throw timeout;
        }
        return result;
      }));
    } catch (error) {
      if (controller.signal.aborted) throw timeout;
      throw Object.assign(new Error('Worker inspection transport is unavailable.'), { code: 'INSPECTION_UNREACHABLE' });
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw Object.assign(new Error(`Worker inspection request was refused (HTTP ${response.status}).`),
        { code: [401, 403].includes(response.status) ? 'INSPECTION_AUTH_REFUSED' : 'INSPECTION_UNAVAILABLE' });
    }
    try {
      const bytes = await bounded(boundedBody(response, maxBytes));
      proxy.check();
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      if (controller.signal.aborted) throw timeout;
      throw Object.assign(new Error('Worker inspection response is invalid or oversized.'), { code: 'INSPECTION_UNAVAILABLE' });
    }
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener('abort', abort);
    controller.abort();
    // Abort also releases an in-progress reader. Do not await an untrusted
    // cancellation promise; exact proxy child closure is checked separately.
    void response?.body?.cancel().catch(() => undefined);
  }
}

export function validateOptions(input) {
  const cpuKind = input.cpuKind ?? 'shared';
  const result = {
    ...input,
    source: loopbackOrigin(input.source || 'http://127.0.0.1:4200'),
    authState: input.authState || 'copied-workspace',
    cpuKind,
    memoryMb: Number(input.memoryMb ?? (CPU_KINDS.includes(cpuKind) ? WORKER_MEMORY[cpuKind].initial : 2048)),
    volumeGb: Number(input.volumeGb ?? 2),
    timeoutMs: Number(input.timeoutMs ?? 600_000),
    maxSnapshotBytes: Number(input.maxSnapshotBytes ?? 256 * 1024 * 1024),
  };
  if (!/^[a-z][a-z0-9-]{2,62}$/.test(result.app ?? '')) throw new Error('Choose an explicit Fly app name with --app.');
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(result.org ?? '')) throw new Error('Choose an explicit Fly organization slug with --org.');
  if (result.network !== undefined && (typeof result.network !== 'string'
    || !/^[a-z][a-z0-9-]{0,62}$/.test(result.network) || result.network === 'default')) {
    throw new Error('Network must be a valid nondefault Fly private network name.');
  }
  if (!/^[a-z]{3}$/.test(result.region ?? '')) throw new Error('Choose an explicit three-letter Fly region with --region.');
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(result.workspace ?? '')
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(result.workspace)) throw new Error('Choose a valid explicit FLUJO workspace with --workspace.');
  if (!/^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/.test(result.image ?? '')) throw new Error('--image must be an immutable registry image reference ending in @sha256:<64 hex characters>.');
  if (!CPU_KINDS.includes(result.cpuKind)) throw new Error('--cpu-kind must be shared or performance.');
  if (result.authState !== 'copied-workspace') throw new Error('Only --auth-state=copied-workspace is supported.');
  if (result.flowIds !== undefined) {
    if (!Array.isArray(result.flowIds) || result.flowIds.length > 100
      || result.flowIds.some((id) => typeof id !== 'string' || !ID_PATTERN.test(id))) {
      throw new Error('Flow scope must contain valid flow IDs (at most 100).');
    }
    result.flowIds = [...new Set(result.flowIds)];
  }
  for (const [name, min, max] of [['memoryMb', 1024, 32768], ['volumeGb', 1, 100], ['timeoutMs', 1000, 3_600_000], ['maxSnapshotBytes', 1024, 1024 * 1024 * 1024]]) {
    if (!Number.isSafeInteger(result[name]) || result[name] < min || result[name] > max) throw new Error(`Invalid ${name}.`);
  }
  const memory = WORKER_MEMORY[result.cpuKind];
  if (result.memoryMb < memory.min || result.memoryMb > memory.max || result.memoryMb % memory.step) {
    const other = result.cpuKind === 'shared' ? 'performance' : 'shared';
    throw new Error(`--memory-mb must be ${memory.min} to ${memory.max} in steps of ${memory.step} with ${result.cpuKind} CPUs; `
      + `${other} CPUs (--cpu-kind) take ${WORKER_MEMORY[other].min} to ${WORKER_MEMORY[other].max}.`);
  }
  if (!result.journal) throw new Error('Choose a local journal path with --journal.');
  return validateProfileOptions(result);
}

function parseJson(text, label) {
  try { return JSON.parse(text); } catch { throw new Error(`Fly ${label} did not return valid JSON.`); }
}
function arrayJson(text, label) {
  const value = parseJson(text, label);
  if (!Array.isArray(value)) throw new Error(`Fly ${label} did not return a JSON array.`);
  return value;
}
function pick(object, name) { return object?.[name] ?? object?.[name.toLowerCase()]; }
function machineConfig(machine) { return machine.config ?? machine.Config ?? {}; }
function machineId(machine) { return pick(machine, 'ID'); }
function appOwnershipMarker(record) { return `FLUJO_CLOUD_OWNER_${record.owner.replaceAll('-', '').toUpperCase()}`; }

function assertPinnedImage(machine, record) {
  const digest = machine.image_ref?.digest ?? machine.ImageRef?.Digest;
  if (digest !== record.image.slice(record.image.lastIndexOf('@') + 1)) {
    throw new Error('Worker image digest does not match the immutable image in the journal.');
  }
}

function assertOwnedMachine(machine, record) {
  assertProfileRecord(record);
  const config = machineConfig(machine);
  if (!ID_PATTERN.test(machineId(machine) ?? '') || pick(machine, 'Name') !== record.machineName
    || config.metadata?.[OWNER_KEY] !== record.owner) throw new Error('Machine ownership does not match the journal.');
  if ((config.services ?? []).length !== 0 || (config.containers ?? []).some((container) => (container.services ?? []).length !== 0)) {
    throw new Error('Worker has a public Fly service configuration; refusing to use it.');
  }
  if (record.machineId && machineId(machine) !== record.machineId) throw new Error('Machine ID no longer matches the journal.');
  if (record.snapshotTransfer) assertRecipientMachine(config, WORKER_COMMAND,
    { idleAllowed: ['create-machine', 'upload'].includes(record.stage) });
  if (record.profile === PRIVATE_WORKSPACE_PROFILE) {
    const expected = buildMachineConfig(record, { idle: false });
    if (Object.entries(expected.env).some(([key, value]) => config.env?.[key] !== value)
      || Object.keys(config.env ?? {}).some(key => !Object.hasOwn(expected.env, key))
      || !noOverrides(config.containers) || !noOverrides(config.files) || !noOverrides(config.processes)
      || !noOverrides(config.guest?.kernel_args)
      || (config.auto_destroy != null && config.auto_destroy !== false)
      || (config.schedule != null && config.schedule !== '')
      || config.metadata?.flujo_cloud_profile !== record.profile
      || config.image !== record.image || config.restart?.policy !== 'always'
      || (config.restart.max_retries !== undefined && config.restart.max_retries !== 0)
      || !Array.isArray(config.mounts) || config.mounts.length !== 1
      || config.mounts[0].volume !== record.volumeId || config.mounts[0].path !== '/data') {
      throw new Error('Current Machine configuration does not match the private-workspace profile in the journal.');
    }
    const command = JSON.stringify(config.init?.cmd);
    const idleAllowed = ['create-machine', 'upload'].includes(record.stage);
    const knownCommand = command === JSON.stringify(WORKER_COMMAND)
      || (idleAllowed && command === JSON.stringify(['sleep', 'infinity']));
    if (Object.keys(config.init ?? {}).some(key => key !== 'cmd'
      && !(['entrypoint', 'exec', 'kernel_args'].includes(key) && noOverrides(config.init[key])))
      || !knownCommand) {
      throw new Error('Current Machine command does not match the private-workspace profile in the journal.');
    }
  } else if (config.metadata?.flujo_cloud_profile !== undefined
    || ['FLUJO_WORKER_SNAPSHOT_SOURCE', 'FLUJO_WORKER_RECOVERY_ID', 'FLUJO_WORKER_RECOVERY_EPOCH'].some(key => config.env?.[key] !== undefined)) {
    throw new Error('Legacy Machine contains a deployment profile migration; refusing to use it.');
  }
}

export function buildMachineConfig(record, { idle, cpuKind = record.cpuKind ?? 'shared', memoryMb }) {
  assertProfileRecord(record);
  if (!CPU_KINDS.includes(cpuKind)) throw new Error('--cpu-kind must be shared or performance.');
  const privateWorkspace = record.profile === PRIVATE_WORKSPACE_PROFILE;
  if (privateWorkspace && (typeof record.archiveSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.archiveSha256)
    || typeof record.volumeId !== 'string' || !ID_PATTERN.test(record.volumeId))) {
    throw new Error('Private-workspace configuration requires the captured archive digest and assigned persistent volume.');
  }
  const config = {
    image: record.image,
    init: { cmd: idle ? ['sleep', 'infinity'] : WORKER_COMMAND },
    env: {
      NODE_ENV: 'production',
      FLUJO_WORKER_MODE: '1',
      FLUJO_EXPOSURE_MODE: privateWorkspace ? 'network' : 'localhost',
      FLUJO_DATA_DIR: '/data/flujo',
      FLUJO_WORKER_SNAPSHOT: '/data/worker.snapshot',
      FLUJO_WORKER_SNAPSHOT_SHA256: record.archiveSha256,
      ...(privateWorkspace ? {
        FLUJO_WORKER_SNAPSHOT_SOURCE: '1',
        FLUJO_WORKER_RECOVERY_ID: record.recoveryId,
        FLUJO_WORKER_RECOVERY_EPOCH: String(record.recoveryEpoch),
      } : {}),
    },
    metadata: { [OWNER_KEY]: record.owner, ...(privateWorkspace ? { flujo_cloud_profile: record.profile } : {}) },
    mounts: [{ volume: record.volumeId, path: '/data' }],
    services: [],
    checks: {},
    guest: { cpu_kind: cpuKind, cpus: WORKER_CPUS, memory_mb: memoryMb ?? WORKER_MEMORY[cpuKind].initial },
    restart: privateWorkspace ? { policy: 'always' } : { policy: 'on-failure', max_retries: 3 },
  };
  if (record.snapshotTransfer) assertRecipientMachine(config, WORKER_COMMAND, { idleAllowed: idle });
  return config;
}

export class CloudBridge {
  constructor({ fly = createFlyRunner(), fetchImpl = fetch, env = process.env, sleepImpl = sleep,
    port = unusedLoopbackPort, progress = () => undefined, resolveImage = resolveWorkerImage } = {}) {
    this.fly = fly;
    this.fetch = fetchImpl;
    this.env = env;
    this.sleep = sleepImpl;
    this.port = port;
    this.progress = progress;
    this.resolveImage = resolveImage;
    this.captureQueues = new Map();
  }

  async captureSource(key, capture) {
    const previous = this.captureQueues.get(key) ?? Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    this.captureQueues.set(key, current);
    await previous;
    try { return await capture(); }
    finally {
      release();
      if (this.captureQueues.get(key) === current) this.captureQueues.delete(key);
    }
  }

  async apps(org) { return arrayJson(await this.fly.run(['apps', 'list', '--org', org, '--json']), 'apps list'); }
  async orgAppInventory(org, env = this.env) {
    return listOrgApps({ org, run: this.fly.run.bind(this.fly), env, fetchImpl: this.fetch });
  }

  async captureNetworkApp(record, env = this.env) {
    if (record.network === undefined) return;
    const inventory = await this.orgAppInventory(record.org, env);
    const matching = inventory.apps.filter(app => app.name === record.app);
    if (matching.length !== 1 || matching[0].network !== record.network
      || typeof matching[0].id !== 'string' || !matching[0].id) {
      throw new Error('Worker app name or private network does not match the journal.');
    }
    record.networkAppId = matching[0].id;
  }

  async assertNetworkApp(record, env = this.env) {
    if (record.network === undefined) return;
    if (typeof record.network !== 'string' || !/^[a-z][a-z0-9-]{0,62}$/.test(record.network)
      || record.network === 'default') throw new Error('Journal has an invalid private network identity.');
    if (typeof record.networkAppId !== 'string' || !record.networkAppId) {
      throw new Error('Journal has no confirmed Machines API app ID for network readback.');
    }
    const inventory = await this.orgAppInventory(record.org, env);
    const matching = inventory.apps.filter(app => app.id === record.networkAppId || app.name === record.app);
    if (matching.length !== 1 || matching[0].id !== record.networkAppId || matching[0].name !== record.app
      || matching[0].network !== record.network) {
      throw new Error('Worker app ID, name, or private network does not match the journal.');
    }
  }
  async machines(app) { return arrayJson(await this.fly.run(['machine', 'list', '--app', app, '--json']), 'machine list'); }

  async machineCommand(record, command, expectedSha256) {
    const result = parseJson(await this.fly.run(['machine', 'exec', record.machineId, command,
      '--app', record.app, '--json']), 'machine exec');
    if (result?.exit_code !== undefined && result.exit_code !== 0) {
      throw new Error('Worker permission setup command failed. Command output is withheld to protect credentials.');
    }
    if (expectedSha256 !== undefined && ((result?.exit_code ?? 0) !== 0 || typeof result?.stdout !== 'string'
      || result.stdout.trim() !== expectedSha256 + '  /data/worker.snapshot')) {
      throw new Error('Uploaded snapshot failed wire SHA-256 verification.');
    }
  }

  async ownedApp(record, env = this.env) {
    if (!record.appCreated || typeof record.appId !== 'string' || !record.appId) throw new Error('Journal has no confirmed app ownership. Inspect the incomplete creation manually.');
    await this.assertNetworkApp(record, env);
    const app = (await this.apps(record.org)).find((candidate) => pick(candidate, 'Name') === record.app);
    if (!app) return null;
    if (String(pick(app, 'ID')) !== record.appId) throw new Error('App identity changed; refusing to modify or delete it.');
    const organization = pick(app, 'Organization');
    if (pick(organization, 'Slug') !== record.org) throw new Error('App organization does not match the journal.');
    // Fly currently uses the app name as App.ID. A random marker survives
    // Machine replacement but disappears when a same-name app is recreated.
    if (!record.ownershipConfirmed) throw new Error('App ownership marker was not confirmed. Inspect the partial creation manually.');
    const secrets = arrayJson(await this.fly.run(['secrets', 'list', '--app', record.app, '--json']), 'secrets list');
    if (record.snapshotTransfer) assertRecipientSecretNames(secrets.map(secret => pick(secret, 'Name')));
    if (!secrets.some((secret) => pick(secret, 'Name') === appOwnershipMarker(record))) {
      throw new Error('App ownership marker is missing; refusing to use or delete a recreated app.');
    }
    return app;
  }

  async waitForMachine(record, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const machines = await this.machines(record.app);
      const owned = machines.filter((machine) => machineConfig(machine).metadata?.[OWNER_KEY] === record.owner);
      if (owned.length > 1) throw new Error('More than one worker Machine claims this journal.');
      if (owned.length === 1) {
        assertOwnedMachine(owned[0], record);
        if (pick(owned[0], 'State') === 'started') {
          assertPinnedImage(owned[0], record);
          return owned[0];
        }
      }
      await this.sleep(500);
    }
    throw new Error('Worker Machine did not start before the timeout.');
  }

  async withProxy(record, task, { requireClosed = false, onCleanupUncertain, env = this.env } = {}) {
    if (record.network) {
      await this.ownedApp(record, env);
      const machine = (await this.machines(record.app)).find(item => machineId(item) === record.machineId);
      if (!machine) throw new Error('Journaled worker Machine no longer exists.');
      assertOwnedMachine(machine, record);
      assertPinnedImage(machine, record);
    }
    let proxy;
    try { proxy = await this.fly.proxy({ app: record.app, org: record.org, machineId: record.machineId, localPort: await this.port() }); }
    catch (error) { if (requireClosed) onCleanupUncertain?.(error); throw error; }
    let result;
    let taskError;
    try { result = await task(proxy); } catch (error) { taskError = error; }
    try {
      const stopped = await proxy.stop();
      if (requireClosed && stopped?.childClosed !== true) {
        throw new Error('The private proxy supplied no observed child-close result.');
      }
    } catch (cleanupError) {
      onCleanupUncertain?.(cleanupError);
      const targetResult = result ?? taskError?.targetResult ?? taskError?.taskResult;
      throw Object.assign(new Error('Private proxy cleanup is unconfirmed; preserve operation records and reconcile before another operation.',
        { cause: taskError ?? cleanupError }), { code: 'PROXY_CLEANUP_UNKNOWN', cleanupCause: cleanupError,
        ...(targetResult === undefined ? {} : { taskResult: targetResult }) });
    }
    if (taskError) throw taskError;
    return result;
  }

  /** Fresh ownership proof followed by a caller-persisted intent before spawning a long-lived proxy. */
  async openOwnedProxy(record, beforeOpen, env = this.env) {
    if (record.profile !== PRIVATE_WORKSPACE_PROFILE || !record.network
      || record.state !== 'ready' || record.stage !== 'ready') {
      throw new Error('An owned proxy requires a ready private-network worker.');
    }
    const localPort = await this.port();
    if (!await this.ownedApp(record, env)) throw new Error('Journaled worker app no longer exists.');
    const machines = await this.machines(record.app);
    if (machines.length !== 1 || machineId(machines[0]) !== record.machineId) {
      throw new Error('Current worker Machine inventory does not exactly match the journal.');
    }
    assertOwnedMachine(machines[0], record);
    assertPinnedImage(machines[0], record);
    if (pick(machines[0], 'State') !== 'started') throw new Error('Journaled worker Machine is not started.');
    await beforeOpen();
    return this.fly.proxy({ app: record.app, org: record.org, machineId: record.machineId, localPort });
  }

  /** A trusted host callback, not a discoverable or browser-selected source. */
  async withSnapshotSource({ journal: filename, expectedRecord, timeoutMs = 600_000 }, env, task,
    { onCleanupUncertain } = {}) {
    if (typeof task !== 'function' || (onCleanupUncertain !== undefined && typeof onCleanupUncertain !== 'function')) {
      throw new Error('Managed snapshot source requires internal callbacks.');
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3_600_000) throw new Error('Invalid snapshot source timeout.');
    const token = controlToken(env.FLUJO_CLOUD_CONTROL_TOKEN, 'Saved source worker credential');
    let retainSourceLock = false;
    const cleanupErrors = [];
    const uncertain = error => {
      retainSourceLock = true;
      cleanupErrors.push(error);
      onCleanupUncertain?.(error);
    };
    const journal = new Journal(filename);
    try {
      return await journal.locked(async () => {
        const record = await journal.read();
        if (record.profile !== PRIVATE_WORKSPACE_PROFILE || record.state !== 'ready' || record.stage !== 'ready') {
          throw new Error('Only a ready private-workspace source may be cloned; reconcile OFF, unknown or incomplete state first.');
        }
        if (!expectedRecord || JSON.stringify(record) !== JSON.stringify(expectedRecord)) {
          throw new Error('Managed source journal changed before its operator lock was acquired.');
        }
        if (!await this.ownedApp(record)) throw new Error('The owned source app no longer exists.');
        const machine = (await this.machines(record.app)).find(item => machineId(item) === record.machineId);
        if (!machine) throw new Error('The owned source Machine no longer exists.');
        assertOwnedMachine(machine, record);
        assertPinnedImage(machine, record);
        if (pick(machine, 'State') !== 'started') throw new Error('Source Machine is not started; reconcile it before capture.');
        return this.withProxy(record, async proxy => {
          await this.ready(proxy, record, token, timeoutMs);
          const source = { source: proxy.origin, dataRoot: machineConfig(machine).env.FLUJO_DATA_DIR };
          Object.defineProperty(source, 'token', { value: token, enumerable: false });
          return task(Object.freeze(source), { onCleanupUncertain: uncertain });
        }, { requireClosed: true, onCleanupUncertain: uncertain });
      }, { retainLock: () => retainSourceLock, onCleanupUncertain: uncertain });
    } catch (cause) {
      if (!retainSourceLock) throw cause;
      const targetResult = cause.targetResult ?? cause.taskResult;
      throw Object.assign(new Error('Clone source cleanup is unconfirmed; retain the source managed fence and preserve existing journal locks. Reconcile the saved source and target outcomes before another operation.',
        { cause }), { code: 'CLONE_SOURCE_CLEANUP_UNKNOWN', cleanupErrors,
        ...(targetResult === undefined ? {} : { targetResult }) });
    }
  }

  /** Observe an already-ready owned worker; never provision, start or execute it. */
  async inspect({ journal: filename, expectedRecord, timeoutMs = 30_000 }, env = process.env,
    { onCleanupUncertain } = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120_000) throw new Error('Invalid inspection timeout.');
    if (onCleanupUncertain !== undefined && typeof onCleanupUncertain !== 'function') throw new Error('Inspection cleanup requires an internal callback.');
    const token = controlToken(env.FLUJO_CLOUD_CONTROL_TOKEN, 'Saved worker credential');
    const journal = new Journal(filename);
    let retainLock = false;
    const uncertain = error => { retainLock = true; onCleanupUncertain?.(error); };
    try { return await journal.locked(async () => {
      const record = await journal.read();
      if (!expectedRecord || JSON.stringify(record) !== JSON.stringify(expectedRecord)) throw new Error('Managed worker journal changed before its operator lock was acquired.');
      if (record.state !== 'ready' || record.stage !== 'ready') throw new Error('Only a ready worker may be inspected; reconcile OFF, unknown or incomplete state first.');
      if (typeof record.workspace !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(record.workspace)
        || typeof record.archiveSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.archiveSha256)) throw new Error('Worker inspection requires a valid saved workspace and snapshot identity.');
      if (!await this.ownedApp(record)) throw new Error('The owned worker app no longer exists.');
      const machine = (await this.machines(record.app)).find(item => machineId(item) === record.machineId);
      if (!machine) throw new Error('The owned worker Machine no longer exists.');
      assertOwnedMachine(machine, record);
      assertPinnedImage(machine, record);
      if (pick(machine, 'State') !== 'started') throw new Error('Worker Machine is not started; inspection will not start it.');
      return this.withProxy(record, async proxy => {
        const deadline = Date.now() + timeoutMs;
        let status;
        // The proxy starts asynchronously. Only its pure bootstrap-status GET
        // may retry an initial connection failure, at most three attempts.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try { status = await inspectionJson(this.fetch, proxy, record, token, '/api/worker/status', deadline, 64 * 1024); break; }
          catch (error) {
            if (error.code !== 'INSPECTION_UNREACHABLE' || attempt === 2) throw error;
            await this.sleep(Math.min(200, Math.max(0, deadline - Date.now())));
          }
        }
        if (status?.mode !== 'worker' || status.state !== 'ready' || status.workspace !== record.workspace
          || status.archiveSha256 !== record.archiveSha256) throw new Error('Authenticated worker status does not match the ready saved workspace and snapshot.');
        const inventory = {};
        for (const [name, endpoint, maxBytes] of [['flows', '/api/flow', 8 * 1024 * 1024],
          ['models', '/api/model', 2 * 1024 * 1024], ['servers', '/api/mcp/servers', 2 * 1024 * 1024]]) {
          try { inventory[name] = await inspectionJson(this.fetch, proxy, record, token, endpoint, deadline, maxBytes); }
          catch (error) {
            if (error.code !== 'INSPECTION_UNAVAILABLE' && error.code !== 'INSPECTION_UNREACHABLE') throw error;
            // Refusal/absence is unavailable, never a successful zero inventory.
          }
        }
        proxy.check();
        const report = projectWorkerInventory({ ...inventory, status, record, observedAt: new Date().toISOString() });
        const serialized = JSON.stringify(report);
        if ([token, env.FLUJO_SNAPSHOT_CONTROL_TOKEN, env.FLY_API_TOKEN].filter(value => typeof value === 'string' && value.length >= 8)
          .some(value => serialized.includes(value) || serialized.includes(JSON.stringify(value).slice(1, -1)))) {
          throw new Error('The worker observation contained a controller credential and was withheld.');
        }
        return report;
      }, { requireClosed: true, onCleanupUncertain: uncertain });
    }, { retainLock: () => retainLock, onCleanupUncertain: uncertain }); }
    catch (cause) {
      if (!retainLock || ['PROXY_CLEANUP_UNKNOWN', 'JOURNAL_LOCK_CLEANUP_UNKNOWN'].includes(cause.code)) throw cause;
      throw Object.assign(new Error('Worker inspection cleanup is unconfirmed; preserve its existing locks and reconcile before another operation.',
        { cause }), { code: 'INSPECTION_CLEANUP_UNKNOWN', ...(cause.taskResult === undefined ? {} : { taskResult: cause.taskResult }) });
    }
  }

  async ready(proxy, record, token, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      proxy.check();
      let response;
      try {
        response = await this.fetch(new URL('/api/worker/status', proxy.origin), {
          headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(5000),
        });
      } catch { await this.sleep(500); continue; }
      if ([401, 403, 404].includes(response.status)) throw new Error(`Worker status rejected the request (HTTP ${response.status}). Check the image and control token.`);
      let status;
      try { status = await response.json(); } catch { await this.sleep(500); continue; }
      if (status.mode !== 'worker') throw new Error('Remote server is not running FLUJO worker mode.');
      if (['error', 'locked'].includes(status.state)) throw new Error(`Worker bootstrap is ${status.state}. Inspect its authenticated status for details.`);
      if (status.state === 'ready') {
        if (!response.ok || status.workspace !== record.workspace || status.archiveSha256 !== record.archiveSha256) {
          throw new Error('Ready worker does not match the requested workspace and snapshot.');
        }
        return status;
      }
      await this.sleep(500);
    }
    throw new Error('Worker did not become ready before the timeout.');
  }

  async up(input, env = this.env, { onSourceCleanupUncertain, targetAttemptId } = {}) {
    let options = withRecoveryIdentity(validateOptions(input));
    const sourceToken = controlToken(env.FLUJO_SNAPSHOT_CONTROL_TOKEN, 'FLUJO_SNAPSHOT_CONTROL_TOKEN');
    const workerToken = controlToken(env.FLUJO_CLOUD_CONTROL_TOKEN, 'FLUJO_CLOUD_CONTROL_TOKEN');
    {
      if (options.profile === PRIVATE_WORKSPACE_PROFILE && sourceToken === workerToken) throw new Error('Private-workspace requires a dedicated target credential distinct from its source.');
      const infoUrl = new URL('/api/snapshot/info', options.source);
      infoUrl.searchParams.set('workspace', options.workspace);
      const response = await this.fetch(infoUrl, { headers: { Authorization: `Bearer ${sourceToken}`,
        'x-flujo-workspace': options.workspace }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`Snapshot source preflight failed (HTTP ${response.status}).`);
      let info;
      try { info = JSON.parse((await boundedBody(response, 64 * 1024)).toString('utf8')); }
      catch { throw new Error('Snapshot source preflight returned an invalid response.'); }
      if (info.workspace !== options.workspace || info.capability !== 'available') {
        throw new Error('Snapshot source is unavailable or belongs to a different workspace.');
      }
      const observedTransfer = snapshotTransferContract(info.workerCompatibility);
      options = bindTransferObservation(options, observedTransfer);
      if (options.profile === PRIVATE_WORKSPACE_PROFILE) assertSnapshotSourceCapability(info.workerCompatibility);
      // An operator's immutable digest is not capability evidence. Re-resolve the
      // actual official OCI config/source revision before any capture/provisioning.
      if (options.profile === PRIVATE_WORKSPACE_PROFILE || observedTransfer) {
        const resolved = await this.resolveImage({ source: info.workerCompatibility,
          profile: options.profile, channel: options.channel, fetchImpl: this.fetch });
        assertRecipientImage(observedTransfer, resolved);
        if (resolved.image !== options.image) throw new Error('Snapshot target digest changed; use the officially verified capability image.');
        if (options.profile === PRIVATE_WORKSPACE_PROFILE) {
          options = bindSourceObservation(options, snapshotSourceBinding(info.workerCompatibility, resolved));
        }
      }
    }
    // Recipient recovery cannot validate a path only after journal/lock writes.
    // Existing operator parents must already be private, plain directories.
    if (options.snapshotTransfer) await assertPrivateDirectory(path.dirname(path.resolve(options.journal)));
    const journal = new Journal(options.journal);
    return journal.locked(async () => {
      const owner = randomUUID();
      const shortOwner = owner.replaceAll('-', '').slice(0, 12);
      const record = {
        format: 'flujo-cloud-journal', version: 1, owner, createdAt: new Date().toISOString(),
        state: 'starting', stage: 'snapshot', app: options.app, org: options.org, region: options.region,
        ...(options.network ? { network: options.network } : {}),
        workspace: options.workspace, image: options.image, cpuKind: options.cpuKind, authState: options.authState, appCreated: false,
        ...(options.flowIds?.length ? { flowIds: options.flowIds } : {}),
        ...profileFields(options),
        volumeName: `worker_${shortOwner}`, machineName: `worker-${shortOwner}`,
      };
      await journal.create(record);
      const temporary = await fs.mkdtemp(path.join(tmpdir(), 'flujo-cloud-'));
      await fs.chmod(temporary, 0o700).catch(() => undefined);
      const snapshotPath = path.join(temporary, 'worker.snapshot');
      const capturePath = path.join(temporary, 'captured.snapshot');
      const configPath = path.join(temporary, 'machine.json');
      const recipientKey = randomBytes(32);
      try {
        this.progress('Capturing the selected local workspace.');
        const snapshot = await this.captureSource(`${options.source}\n${options.workspace}`, () => captureSnapshot({
          origin: options.source, workspace: options.workspace, token: sourceToken, fetchImpl: this.fetch,
          flowIds: options.flowIds,
          recipientKey, outputPath: capturePath,
          scope: options.profile === PRIVATE_WORKSPACE_PROFILE ? 'workspace' : 'selected-flows',
          sleep: this.sleep, timeoutMs: options.timeoutMs, maxBytes: options.maxSnapshotBytes,
          onCleanupUncertain: onSourceCleanupUncertain,
          transfer: options.snapshotTransfer,
          onRecipientKey: key => retainRecipientKey(journal.filename, record, key, targetAttemptId),
        }));
        record.archiveSha256 = snapshot.encryptionVersion === 2 ? snapshot.wireSha256 : snapshot.plaintextSha256;
        await fs.rename(capturePath, snapshotPath);
        record.stage = 'create-app';
        await journal.save(record);
        if ((await this.apps(options.org)).some((app) => pick(app, 'Name') === options.app)) {
          throw new Error('The requested Fly app already exists. Choose a new dedicated app name.');
        }
        this.progress('Creating the dedicated private Fly worker.');
        const app = parseJson(await this.fly.run(['apps', 'create', options.app, '--org', options.org,
          ...(options.network ? ['--network', options.network] : []), '--json', '--yes']), 'apps create');
        const appId = pick(app, 'ID');
        if (pick(app, 'Name') !== options.app || !appId || pick(pick(app, 'Organization'), 'Slug') !== options.org) {
          throw new Error('Created app identity could not be confirmed. Inspect it manually before cleanup.');
        }
        record.appId = String(appId);
        record.appCreated = true;
        record.stage = 'secrets';
        await journal.save(record);
        // GraphQL creation JSON has no authoritative network field. Read back
        // the exact app through the complete Machines API org inventory first.
        await this.captureNetworkApp(record, env);
        await journal.save(record);
        // Values are passed only over stdin and kept out of config, args, and journal.
        await this.fly.run(['secrets', 'import', '--app', options.app, '--stage'], {
          input: `${appOwnershipMarker(record)}="1"\nFLUJO_SNAPSHOT_CONTROL_TOKEN=${JSON.stringify(workerToken)}\nFLUJO_WORKER_SNAPSHOT_KEY=${JSON.stringify(recipientKey.toString('base64'))}\n`,
        });
        const appSecrets = arrayJson(await this.fly.run(['secrets', 'list', '--app', options.app, '--json']), 'secrets list');
        if (record.snapshotTransfer) assertRecipientSecretNames(appSecrets.map(secret => pick(secret, 'Name')));
        if (!appSecrets.some((secret) => pick(secret, 'Name') === appOwnershipMarker(record))) {
          throw new Error('App ownership marker could not be confirmed.');
        }
        record.ownershipConfirmed = true;
        recipientKey.fill(0);
        record.stage = 'create-volume';
        await journal.save(record);
        await this.assertNetworkApp(record, env);
        const rawVolume = parseJson(await this.fly.run([
          'volumes', 'create', record.volumeName, '--app', options.app, '--region', options.region,
          '--size', String(options.volumeGb), '--scheduled-snapshots=false', '--json', '--yes',
        ]), 'volumes create');
        const volume = Array.isArray(rawVolume) ? rawVolume[0] : rawVolume;
        if (pick(volume, 'Name') !== record.volumeName || !ID_PATTERN.test(pick(volume, 'ID') ?? '')) throw new Error('Created volume identity could not be confirmed.');
        record.volumeId = pick(volume, 'ID');
        record.stage = 'create-machine';
        await journal.save(record);
        await this.assertNetworkApp(record, env);
        const createdMachine = await createMachine({
          app: options.app, name: record.machineName, region: options.region,
          config: buildMachineConfig(record, { idle: true, cpuKind: options.cpuKind, memoryMb: options.memoryMb }),
          run: this.fly.run.bind(this.fly), env, fetchImpl: this.fetch,
        });
        assertOwnedMachine(createdMachine, record);
        record.machineId = machineId(createdMachine);
        await journal.save(record);
        const machine = await this.waitForMachine(record, options.timeoutMs);
        record.machineId = machineId(machine);
        record.stage = 'upload';
        await journal.save(record);
        await this.machineCommand(record, 'sh -c "mkdir -p /data/flujo && chown node:node /data /data/flujo"');
        await this.fly.run(['ssh', 'sftp', 'put', snapshotPath, '/data/worker.snapshot', '--app', options.app,
          '--machine', record.machineId, '--user', 'root', '--mode', '0600']);
        await this.machineCommand(record, 'sha256sum /data/worker.snapshot', snapshot.wireSha256);
        await this.machineCommand(record, 'chown node:node /data/worker.snapshot');
        record.stage = 'bootstrap';
        await journal.save(record);
        this.progress('Restoring FLUJO and checking worker readiness.');
        await fs.writeFile(configPath, JSON.stringify(buildMachineConfig(record, { idle: false, cpuKind: options.cpuKind, memoryMb: options.memoryMb })), { mode: 0o600 });
        await this.fly.run(['machine', 'update', record.machineId, '--app', options.app,
          '--machine-config', configPath, '--yes', '--detach']);
        await this.waitForMachine(record, options.timeoutMs);
        await this.withProxy(record, (proxy) => this.ready(proxy, record, workerToken, options.timeoutMs), { env });
        record.state = 'ready';
        record.stage = 'ready';
        await journal.save(record);
        return { app: record.app, workspace: record.workspace, machineId: record.machineId, state: 'ready', journal: journal.filename };
      } catch (error) {
        record.state = 'failed';
        await journal.save(record).catch(() => undefined);
        throw error;
      } finally {
        recipientKey.fill(0);
        for (const filename of [snapshotPath, capturePath, configPath]) await fs.unlink(filename).catch(() => undefined);
        await fs.rmdir(temporary).catch(() => undefined);
      }
    });
  }

  async call({ journal: filename, request, conversationId, timeoutMs = 600_000 }, env = this.env) {
    const token = controlToken(env.FLUJO_CLOUD_CONTROL_TOKEN, 'FLUJO_CLOUD_CONTROL_TOKEN');
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('Request must be a JSON object.');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3_600_000) throw new Error('Invalid request timeout.');
    const journal = new Journal(filename);
    return journal.locked(async () => {
      const record = await journal.read();
      if (record.profile === PRIVATE_WORKSPACE_PROFILE && (record.state !== 'ready' || record.stage !== 'ready')) {
        throw new Error('Private-workspace provisioning is incomplete or unknown; reconcile before dispatch.');
      }
      if (record.profile === PRIVATE_WORKSPACE_PROFILE) {
        const model = request.model === undefined && record.defaultFlowIds.length === 1 ? record.defaultFlowIds[0] : request.model;
        if (typeof model !== 'string' || !ID_PATTERN.test(model)) {
          throw new Error('Choose an exact restored flow ID, or one recorded default flow, before calling this private workspace.');
        }
        request = { ...request, model };
      }
      if (record.flowIds?.length && !record.flowIds.includes(request.model)) {
        throw new Error('This worker is scoped to selected flows. Set request.model to one of the exact flow IDs recorded in its journal.');
      }
      if (!await this.ownedApp(record, env)) throw new Error('Journaled worker app no longer exists.');
      const machine = (await this.machines(record.app)).find((item) => machineId(item) === record.machineId);
      if (!machine) throw new Error('Journaled worker Machine no longer exists.');
      assertOwnedMachine(machine, record);
      assertPinnedImage(machine, record);
      return this.withProxy(record, async (proxy) => {
        await this.ready(proxy, record, token, timeoutMs);
        if (typeof request.model !== 'string' || !ID_PATTERN.test(request.model)) {
          throw new Error('Set request.model to a valid FLUJO flow ID. The bridge resolves its name for the completion API.');
        }
        const flowUrl = new URL(`/api/flow/${encodeURIComponent(request.model)}`, proxy.origin);
        flowUrl.searchParams.set('workspace', record.workspace);
        const flowResponse = await this.fetch(flowUrl, {
          headers: { Authorization: `Bearer ${token}`, 'x-flujo-workspace': record.workspace },
          redirect: 'error', signal: AbortSignal.timeout(30_000),
        });
        if (!flowResponse.ok) throw new Error(`Flow lookup failed (HTTP ${flowResponse.status}). Use an exact flow ID from the restored workspace.`);
        const flow = await flowResponse.json();
        if (flow.id !== request.model || typeof flow.name !== 'string' || !flow.name) throw new Error('Flow lookup returned a mismatched identity.');
        const flowsUrl = new URL('/api/flow', proxy.origin);
        flowsUrl.searchParams.set('workspace', record.workspace);
        const flowsResponse = await this.fetch(flowsUrl, {
          headers: { Authorization: `Bearer ${token}`, 'x-flujo-workspace': record.workspace },
          redirect: 'error', signal: AbortSignal.timeout(30_000),
        });
        if (!flowsResponse.ok) throw new Error('Could not verify unique flow-name routing.');
        const flows = await flowsResponse.json();
        const matches = Array.isArray(flows) ? flows.filter((candidate) => candidate?.name === flow.name) : [];
        if (matches.length !== 1 || matches[0].id !== flow.id) {
          throw new Error('Flow name is ambiguous or changed. Give this flow a unique name before using name-based completion routing.');
        }
        // FLUJO's current completion endpoint resolves flow-<name>, not IDs.
        const body = { ...request, model: `flow-${flow.name}`,
          metadata: { ...request.metadata, flujo: 'true', ...(conversationId ? { conversationId } : {}) } };
        const response = await this.fetch(new URL('/v1/chat/completions', proxy.origin), {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'x-flujo-workspace': record.workspace },
          body: JSON.stringify(body),
        });
        if (!response.ok) throw new Error(`Worker flow request failed (HTTP ${response.status}).`);
        // The CLI writes this model result only to stdout; it is never journaled.
        return { contentType: response.headers.get('content-type'), body: await response.text() };
      }, { env });
    });
  }

  async down({ journal: filename }) {
    const journal = new Journal(filename);
    return journal.locked(async () => {
      const record = await journal.read();
      if (record.state === 'destroyed') return { app: record.app, state: 'destroyed' };
      if (!await this.ownedApp(record)) {
        record.state = 'destroyed';
        await journal.save(record);
        return { app: record.app, state: 'destroyed' };
      }
      const machines = await this.machines(record.app);
      for (const machine of machines) assertOwnedMachine(machine, record);
      if (machines.length > 1) throw new Error('Extra Machines exist in the worker app; refusing app deletion.');
      const volumes = arrayJson(await this.fly.run(['volumes', 'list', '--app', record.app, '--json']), 'volumes list');
      for (const volume of volumes) {
        if (pick(volume, 'Name') !== record.volumeName || (record.volumeId && pick(volume, 'ID') !== record.volumeId)) {
          throw new Error('An unowned volume exists in the app; refusing app deletion.');
        }
      }
      if (volumes.length > 1) throw new Error('Extra volumes exist in the worker app; refusing app deletion.');
      record.stage = 'destroy-app';
      await journal.save(record);
      await this.assertNetworkApp(record);
      await this.fly.run(['apps', 'destroy', record.app, '--yes']);
      record.state = 'destroyed';
      record.stage = 'destroyed';
      await journal.save(record);
      return { app: record.app, state: 'destroyed' };
    });
  }
}
