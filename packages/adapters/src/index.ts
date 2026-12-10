export {
  BACKUP_DEFAULTS,
  BACKUP_EXCLUDED,
  type BackupEntry,
  BackupLockedError,
  type BundleRestorer,
  backupIdFor,
  backupSize,
  type CreateBackupInput,
  createBackup,
  hashFile,
  isInside,
  listBackups,
  lockBackups,
  type MirrorResult,
  mirrorBackup,
  newestComplete,
  PARTIAL_MAX_AGE_MS,
  pruneBackups,
  RestoreRefusedError,
  type RestoreResult,
  readManifest,
  restoreBackup,
  verifyBackup,
} from "./backup/fs-backup.js";
export {
  AGENT_ENV_ALLOWLIST,
  APPTORIA_CLIENT_VERSION,
  buildAgentEnv,
  buildMcpServers,
  buildQueryOptions,
  ClaudeAgentRunner,
  type ClaudeAgentRunnerOptions,
  engineSchema,
  type McpFactories,
  MISSING_API_KEY_MESSAGE,
  toolServerNames,
} from "./claude/claude-agent-runner.js";
export { CLAUDE_ENGINE } from "./claude/descriptor.js";
export {
  ClaudeResultMapper,
  type DeniedToolCall,
  type MapperInput,
  makePreToolUseHook,
  mapSdkMessages,
  tokensFromModelUsage,
} from "./claude/map-result.js";
export { EngineRegistry, type EngineRegistryOptions } from "./engines/registry.js";
export {
  FAKE_ENGINE,
  FakeAgentRunner,
  type FakeAgentRunnerOptions,
  type FakeHandler,
  type FakeHandlers,
  type FakeResult,
  type FakeToolCall,
  FULL_REPLAN,
  fakeMcpCall,
  fakeToolCalls,
} from "./fake/fake-agent-runner.js";
export { FallthroughRunner, type ScriptedSteps } from "./fake/fallthrough-runner.js";
export { CORE_BRAIN_FILES, FileBrainReader, parseDecision } from "./fs/file-brain-reader.js";
export { CompositeNotifier, FileNotifier } from "./fs/file-notifier.js";
export { FsLearnedBrain } from "./fs/fs-learned-brain.js";
export { FsRunLog, type FsRunLogOptions } from "./fs/fs-run-log.js";
export {
  follow,
  LOG_KEEP,
  LOG_ROTATE_BYTES,
  lastLine,
  pruneTaskLogs,
  rotateIfLarge,
  rotateInPlace,
  TASK_LOG_MAX_AGE_MS,
  tailLines,
} from "./fs/log-files.js";
export {
  acquirePidLock,
  type LockHolder,
  lockIsHeld,
  type PidLock,
  parseLockHolder,
} from "./fs/pid-lock.js";
export { FsProjectLocks, type FsProjectLocksOptions } from "./fs/project-locks.js";
export {
  GATE_HOOK_NAMES,
  GATE_HOOK_VERSION,
  type GateHookName,
  type GateHookOptions,
  type GateHookPlan,
  type GateHookState,
  gateHookCommandLine,
  hookPath,
  installGateHooks,
  MIN_GIT_FOR_HOOKS,
  parseGitVersion,
  planGateHooks,
  removeGateHooks,
  renderGateHook,
} from "./git/gate-hook.js";
export {
  ensureNoHooksDir,
  FACTORY_GIT_IDENTITY,
  GIT_LOCK_RETRY_DELAYS_MS,
  GitError,
  type GitOptions,
  type GitResult,
  git,
  gitOut,
  isGitLockError,
} from "./git/git.js";
export {
  checkUrl,
  deliveryRef,
  forbiddenPaths,
  GitRemotePublisher,
  type GitRemotePublisherOptions,
  type GitRunner,
  hasUrlCredentials,
  isFactoryIdentity,
  maskUrl,
  tokenGitEnv,
} from "./git/git-remote-publisher.js";
export {
  defaultBranchOf,
  LocalGitProjectHost,
  type LocalGitProjectHostOptions,
} from "./git/local-git-project-host.js";
export { makeScrubber, scrub, secretNeedles } from "./git/scrub.js";
export {
  accepts,
  answersOnOtherAddress,
  externalIpv4,
  isPortFree,
} from "./preview/free-port.js";
export {
  LocalPreviewHost,
  type LocalPreviewHostOptions,
} from "./preview/local-preview-host.js";
export {
  ChildProcessTaskRunner,
  type ChildProcessTaskRunnerOptions,
} from "./process/child-task-runner.js";
export { openLogFd, spawnDetached } from "./process/detached.js";
export {
  InProcessTaskRunner,
  type InProcessTaskRunnerOptions,
} from "./process/in-process-task-runner.js";
export { LeaseKeeper, type LeaseKeeperOptions, type LeaseQueue } from "./process/lease-keeper.js";
export {
  COMMAND_ENV_ALLOWLIST,
  killTree,
  LocalCommandRunner,
  MAX_OUTPUT_BYTES,
  scrubbedEnv,
} from "./process/local-command-runner.js";
export { beforeBoot, bootTime, isAlive, localLiveness } from "./process/pid.js";
export {
  type AgentSpawnOptions,
  descendantsOf,
  parsePsTable,
  spawnAgentProcess,
  stopProcessTree,
} from "./process/stop-tree.js";
export {
  appendCapped,
  type DevServer,
  type DevServerStart,
  startDevServer,
} from "./screenshots/dev-server.js";
export { NoScreenshotCapturer } from "./screenshots/none.js";
export {
  type BrowserCandidate,
  type BrowserLookup,
  browserInstallHint,
  type DriverBrowser,
  type DriverContext,
  type DriverPage,
  type DriverRoute,
  findBrowsers,
  isLoopbackUrl,
  loadPlaywrightCore,
  MAX_SHOT_HEIGHT,
  noBrowserReason,
  PlaywrightScreenshotCapturer,
  type PlaywrightScreenshotCapturerOptions,
  type ScreenshotDriver,
  VIEWPORTS,
} from "./screenshots/playwright-capturer.js";
export { integrityCheck, NewerSchemaError, snapshotTo } from "./sqlite/open.js";
export { SqliteBrainEntryIndex } from "./sqlite/sqlite-brain-entry-index.js";
export { type SpendRow, SqliteCostLedger } from "./sqlite/sqlite-cost-ledger.js";
export { SqliteFailureStore } from "./sqlite/sqlite-failure-store.js";
export { SqliteFileClaimStore } from "./sqlite/sqlite-file-claim-store.js";
export { SqliteIntakeLedger } from "./sqlite/sqlite-intake-ledger.js";
export { SqlitePreviewStore } from "./sqlite/sqlite-preview-store.js";
export { SqliteProjectRegistry } from "./sqlite/sqlite-project-registry.js";
export { SqliteRunnerRegistry } from "./sqlite/sqlite-runner-registry.js";
export {
  PruneRefusedError,
  type PruneResult,
  pruneTaskRows,
  TASK_TABLES,
} from "./sqlite/sqlite-task-prune.js";
export { type SqliteOptions, SqliteTaskStore } from "./sqlite/sqlite-task-store.js";
export {
  TOAST_SCRIPT,
  TOAST_TIMEOUT_MS,
  type ToastCommand,
  type ToastSpawn,
  toastCommand,
  WindowsToastNotifier,
} from "./system/desktop-notifier.js";
export {
  type BrowserCommand,
  browserCommand,
  LocalUrlOpener,
  type SpawnDetached,
} from "./system/open-url.js";
export { SystemClock } from "./system/system-clock.js";
export { TerminalNotifier } from "./terminal/terminal-notifier.js";
export {
  TerminalRequesterChannel,
  type TerminalRequesterChannelOptions,
} from "./terminal/terminal-requester-channel.js";
