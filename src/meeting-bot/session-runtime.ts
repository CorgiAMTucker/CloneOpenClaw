import type {
  TranscriptStartRequest,
  TranscriptsStartResult,
  TranscriptStopRequest,
  TranscriptsStopResult,
} from "../transcripts/provider-types.js";
import {
  remainingMeetingBrowserDeadlineMs,
  waitForMeetingBrowserDeadline as waitForDeadline,
} from "./browser-deadline.js";
import {
  inheritMeetingBrowserTabOwnership,
  settleRetainedMeetingBrowserTabs,
  settleRetainedMeetingBrowserTabsAfterFailure,
  type MeetingRetainedBrowserTab,
} from "./session-browser-tab-reassignment.js";
import { MeetingSessionCleanupTracker } from "./session-cleanup-tracker.js";
import { MeetingSessionDurableTranscripts } from "./session-durable-transcripts.js";
import { MeetingSessionJoinLock } from "./session-join-lock.js";
import { withProbeDeadline } from "./session-runtime-probe-deadline.js";
import {
  getMeetingSessionRuntimeHealthRefresh,
  normalizeMeetingBrowserHealthRefreshOutcome,
  registerMeetingSessionRuntimeProbeAccess,
  type MeetingBrowserHealthRefreshOutcome,
  type MeetingSessionProbeJoinResult,
  type MeetingSessionRuntimeHealthRefreshOptions,
} from "./session-runtime-probes.js";
import type {
  MeetingSessionLeaveResult,
  MeetingSessionRuntimeHandles,
  MeetingSessionRuntimeOptions,
} from "./session-runtime-types.js";
import { evaluateMeetingSpeechReadiness } from "./session-speech-readiness.js";
import { MeetingSessionTranscriptStore } from "./session-transcript-store.js";
import type {
  MeetingBrowserHealth,
  MeetingBrowserTab,
  MeetingResolvedJoin,
  MeetingSessionRecord,
} from "./session-types.js";
export type {
  MeetingBrowserSessionView,
  MeetingSessionLeaveResult,
  MeetingSessionRuntimeHandles,
  MeetingSessionRuntimeJoinContext,
  MeetingSessionRuntimeMessages,
  MeetingSessionRuntimeOptions,
} from "./session-runtime-types.js";

const nowIso = () => new Date().toISOString();

/** Shared lifecycle owner; platform strategies perform transport-specific I/O only. */
export class MeetingSessionRuntime<
  TSession extends MeetingSessionRecord<TTransport, TMode>,
  TRequest,
  TTransport extends string,
  TMode extends string,
  THealth extends MeetingBrowserHealth<TManualReason, TSpeechBlockedReason>,
  TTab extends MeetingBrowserTab,
  TManualReason extends string,
  TSpeechBlockedReason extends string,
> {
  readonly #sessions = new Map<string, TSession>();
  readonly #sessionLeaves = new Map<string, Promise<MeetingSessionLeaveResult<TSession>>>();
  readonly #sessionCleanup = new MeetingSessionCleanupTracker();
  readonly #browserHealthRefreshLock = new MeetingSessionJoinLock();
  readonly #meetingLock = new MeetingSessionJoinLock();
  readonly #sessionStops = new Map<string, () => Promise<void>>();
  readonly #sessionSpeakers = new Map<string, (instructions?: string) => void>();
  readonly #sessionHealth = new Map<string, () => Partial<THealth>>();
  readonly #durableTranscripts: MeetingSessionDurableTranscripts<TSession>;
  readonly #transcriptStore: MeetingSessionTranscriptStore<TSession>;

  constructor(
    private readonly options: MeetingSessionRuntimeOptions<
      TSession,
      TRequest,
      TTransport,
      TMode,
      THealth,
      TTab,
      TManualReason,
      TSpeechBlockedReason
    >,
  ) {
    this.#transcriptStore = new MeetingSessionTranscriptStore({
      getSession: (sessionId) => this.#sessions.get(sessionId),
      isBrowserSession: (session) => this.options.isBrowserTransport(session.transport),
      isTranscribeSession: (session) => this.options.isTranscribeMode(session.mode),
      hasBrowserTab: (session) => Boolean(this.options.getBrowser(session)?.tab),
      capture: async (session, captureOptions) =>
        await this.options.captureTranscript(session, captureOptions),
      onLines: async (session, lines) => await this.#durableTranscripts.ingest(session, lines),
    });
    this.#durableTranscripts = new MeetingSessionDurableTranscripts({
      config: options.durableTranscripts,
      formatError: (error) => options.formatError(error),
      isBrowserSession: (session) => options.isBrowserTransport(session.transport),
      isTranscribeSession: (session) => options.isTranscribeMode(session.mode),
      listSessions: () => [...this.#sessions.values()],
      logger: options.logger,
      logScope: options.logScope,
      sameMeetingUrl: (left, right) => options.sameMeetingUrl(left, right),
      transcriptStore: this.#transcriptStore,
    });
    registerMeetingSessionRuntimeProbeAccess<TSession, TRequest>(this, {
      joinForProbe: async (request, deadline) => await this.#joinForProbe(request, deadline),
      refreshCaptionHealthForProbe: async (session, deadline) =>
        await this.#refreshCaptionHealthForProbe(session, deadline),
    });
  }

  list(): TSession[] {
    this.refreshHealth();
    return [...this.#sessions.values()].toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  getSession(sessionId: string): TSession | undefined {
    return this.#sessions.get(sessionId);
  }

  async status(sessionId?: string): Promise<{
    found: boolean;
    session?: TSession;
    sessions?: TSession[];
  }> {
    this.refreshHealth(sessionId);
    if (!sessionId) {
      const sessions = [...this.#sessions.values()].toSorted((a, b) =>
        a.createdAt.localeCompare(b.createdAt),
      );
      await Promise.all(
        sessions
          .filter((session) => session.state === "active")
          .map((session) => this.options.refreshStatus(session)),
      );
      return { found: true, sessions };
    }
    const session = this.#sessions.get(sessionId);
    if (session?.state === "active") {
      await this.options.refreshStatus(session);
    }
    return session ? { found: true, session } : { found: false };
  }

  async transcript(sessionId: string, options: { sinceIndex?: number } = {}) {
    return await this.#transcriptStore.read(sessionId, options);
  }

  async startTranscriptSource(request: TranscriptStartRequest): Promise<TranscriptsStartResult> {
    return await this.#durableTranscripts.startSource(request);
  }

  async stopTranscriptSource(request: TranscriptStopRequest): Promise<TranscriptsStopResult> {
    return await this.#durableTranscripts.stopSource(request);
  }

  isReusableSession(session: TSession, resolved: MeetingResolvedJoin<TTransport, TMode>): boolean {
    const browserTransport = this.options.isBrowserTransport(session.transport);
    const browser = browserTransport ? this.options.getBrowser(session) : undefined;
    const hasTargetlessManualBrowserReuseCapability =
      this.options.allowsAudioBridgeWithoutBrowserTargetForReuse === true &&
      (browser?.hasTargetlessReuseAudioBridge ?? browser?.hasAudioBridge) === true;
    const missingRequiredManualBrowserTarget =
      this.options.requiresManualBrowserTargetForReuse === true &&
      browser?.launched === false &&
      browser.tab === undefined &&
      !hasTargetlessManualBrowserReuseCapability;
    return (
      session.state === "active" &&
      !missingRequiredManualBrowserTarget &&
      this.options.sameMeetingUrl(session.url, resolved.url) &&
      session.transport === resolved.transport &&
      session.mode === resolved.mode &&
      session.agentId === resolved.agentId
    );
  }

  async join(request: TRequest): Promise<{ session: TSession; spoken?: boolean }> {
    const {
      browserHealthChecked: _browserHealthChecked,
      manualActionIsAuthoritative: _manualActionIsAuthoritative,
      ...result
    } = await this.#joinForProbe(request);
    return result;
  }

  async #joinForProbe(
    request: TRequest,
    deadline?: number,
  ): Promise<MeetingSessionProbeJoinResult<TSession>> {
    const resolved = this.options.resolveJoin(request);
    // Session publication follows async transport setup. Serialize every transport so
    // concurrent identical joins cannot both create an external participant.
    return await this.#meetingLock.run(
      this.#meetingKey(resolved.transport, resolved.url),
      async () => await this.#joinUnlocked(request, resolved, deadline),
      deadline,
    );
  }

  async leave(
    sessionId: string,
    options?: { keepBrowserTab?: boolean },
  ): Promise<MeetingSessionLeaveResult<TSession>> {
    const session = this.#sessions.get(sessionId);
    if (!session) {
      return { found: false };
    }
    // The meeting lock fences joins and leaves before terminal transcript work;
    // #sessionLeaves then coalesces retries owned by the same session.
    return await this.#meetingLock.run(
      this.#meetingKey(session.transport, session.url),
      async () => await this.#leaveUnlocked(sessionId, options),
    );
  }

  async speak(
    sessionId: string,
    instructions?: string,
  ): Promise<{ found: boolean; spoken: boolean; session?: TSession }> {
    const session = this.#sessions.get(sessionId);
    if (!session) {
      return { found: false, spoken: false };
    }
    if (session.state !== "active") {
      return { found: true, spoken: false, session };
    }
    const delegated = await this.options.speakViaTransport(session, instructions);
    if (session.state !== "active") {
      return { found: true, spoken: false, session };
    }
    if (delegated?.handled) {
      return { found: true, spoken: delegated.spoken, session };
    }
    await this.refreshBrowserHealth(session);
    if (session.state !== "active") {
      return { found: true, spoken: false, session };
    }
    const handles = await this.options.ensureRealtimeBridge(session);
    if (session.state !== "active") {
      // A concurrent leave can finish while bridge startup awaits. Stop the late bridge
      // instead of attaching it to an ended session with no remaining cleanup owner.
      await handles?.stop?.();
      return { found: true, spoken: false, session };
    }
    if (handles) {
      this.#attachRuntimeHandles(session, handles);
    }
    const speak = this.#sessionSpeakers.get(sessionId);
    if (!speak || session.state !== "active") {
      return { found: true, spoken: false, session };
    }
    const readiness = this.refreshSpeechReadiness(session);
    if (!readiness.ready) {
      const note = readiness.message
        ? `Realtime speech blocked: ${readiness.message}`
        : this.options.messages.speechBlockedFallback;
      this.#noteSession(session, note);
      session.updatedAt = nowIso();
      return { found: true, spoken: false, session };
    }
    speak(instructions || this.options.defaultSpeechInstructions);
    session.updatedAt = nowIso();
    this.refreshHealth(sessionId);
    return { found: true, spoken: true, session };
  }

  async speakWhenReady(session: TSession, instructions: string): Promise<boolean> {
    let result = await this.speak(session.id, instructions);
    if (result.spoken || !this.options.isBrowserTransport(session.transport)) {
      return result.spoken;
    }
    const waitMs = Math.min(
      Math.max(0, this.options.waitForInCallMs),
      Math.max(0, this.options.joinTimeoutMs),
    );
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, Math.min(250, Math.max(0, deadline - Date.now())));
      });
      result = await this.speak(session.id, instructions);
      if (result.spoken) {
        return true;
      }
      const health = this.options.getBrowser(result.session as TSession)?.health;
      if (health?.manualAction || result.session?.state !== "active") {
        return false;
      }
      const blocked = health?.speechBlockedReason;
      if (blocked && !this.options.transientSpeechBlockedReasons.has(blocked)) {
        return false;
      }
    }
    return false;
  }

  hasHealthHandle(sessionId: string): boolean {
    return this.#sessionHealth.has(sessionId);
  }

  refreshHealth(sessionId?: string): void {
    const ids = sessionId ? [sessionId] : [...this.#sessionHealth.keys()];
    for (const id of ids) {
      const session = this.#sessions.get(id);
      const getHealth = this.#sessionHealth.get(id);
      const browser = session ? this.options.getBrowser(session) : undefined;
      if (!session || !browser || !getHealth) {
        continue;
      }
      this.options.setBrowserHealth(session, { ...browser.health, ...getHealth() } as THealth);
      this.refreshSpeechReadiness(session);
    }
  }

  async refreshBrowserHealth(
    session: TSession,
    options: { force?: boolean; readOnly?: boolean } = {},
  ): Promise<void> {
    await this.#refreshBrowserHealth(session, options);
  }

  async #refreshBrowserHealth(
    session: TSession,
    options: MeetingSessionRuntimeHealthRefreshOptions = {},
  ): Promise<MeetingBrowserHealthRefreshOutcome> {
    return await this.#browserHealthRefreshLock.run(
      session.id,
      async () => await this.#refreshBrowserHealthUnlocked(session, options),
      options.deadline,
    );
  }

  async #refreshBrowserHealthUnlocked(
    session: TSession,
    options: MeetingSessionRuntimeHealthRefreshOptions,
  ): Promise<MeetingBrowserHealthRefreshOutcome> {
    if (
      this.#sessions.get(session.id) !== session ||
      session.state !== "active" ||
      (options.deadline !== undefined && Date.now() >= options.deadline)
    ) {
      return { browserHealthChecked: false, manualActionIsAuthoritative: false };
    }
    const browser = this.options.isBrowserTransport(session.transport)
      ? this.options.getBrowser(session)
      : undefined;
    if (!browser?.launched && !(options.force && browser?.tab?.targetId)) {
      this.refreshSpeechReadiness(session);
      return { browserHealthChecked: false, manualActionIsAuthoritative: false };
    }
    if (
      !options.force &&
      this.options.isTalkBackMode(session.mode) &&
      this.#evaluateSpeechReadiness(session).ready
    ) {
      this.refreshSpeechReadiness(session);
      return { browserHealthChecked: false, manualActionIsAuthoritative: false };
    }
    const refreshOutcome = await waitForDeadline(
      () =>
        getMeetingSessionRuntimeHealthRefresh<TSession>(this)?.(session, options) ??
        (async () =>
          normalizeMeetingBrowserHealthRefreshOutcome(
            await this.options.refreshBrowserHealth(session, {
              ...(options.force === undefined ? {} : { force: options.force }),
              ...(options.readOnly === undefined ? {} : { readOnly: options.readOnly }),
            }),
          ))(),
      options.deadline,
    );
    if (
      this.#sessions.get(session.id) !== session ||
      session.state !== "active" ||
      (options.deadline !== undefined && Date.now() > options.deadline)
    ) {
      return { browserHealthChecked: false, manualActionIsAuthoritative: false };
    }
    if (session.browserLeft === true && this.options.getBrowser(session)?.tab) {
      session.browserLeft = undefined;
    }
    this.refreshSpeechReadiness(session);
    return refreshOutcome;
  }

  async refreshCaptionHealth(session: TSession): Promise<void> {
    if (!this.options.isTranscribeMode(session.mode)) {
      this.refreshSpeechReadiness(session);
      return;
    }
    await this.#refreshBrowserHealth(session);
  }

  async #refreshCaptionHealthForProbe(
    session: TSession,
    deadline?: number,
  ): Promise<MeetingBrowserHealthRefreshOutcome> {
    if (!this.options.isTranscribeMode(session.mode)) {
      this.refreshSpeechReadiness(session);
      return { browserHealthChecked: false, manualActionIsAuthoritative: false };
    }
    return await this.#refreshBrowserHealth(session, { force: true, deadline });
  }

  refreshSpeechReadiness(session: TSession): {
    ready: boolean;
    reason?: TSpeechBlockedReason;
    message?: string;
  } {
    const readiness = this.#evaluateSpeechReadiness(session);
    if (readiness.ready) {
      session.notes = session.notes.filter((note) => !note.startsWith("Realtime speech blocked:"));
    }
    const browser = this.options.getBrowser(session);
    if (browser) {
      this.options.setBrowserHealth(session, {
        ...browser.health,
        speechReady: readiness.ready,
        speechBlockedReason: readiness.reason,
        speechBlockedMessage: readiness.message,
      } as THealth);
    }
    return readiness;
  }

  markSessionEnded(session: TSession, reason: string): void {
    session.state = "ended";
    session.updatedAt = nowIso();
    this.#dropRuntimeHandles(session.id);
    this.#noteSession(session, reason);
  }

  async #joinUnlocked(
    request: TRequest,
    resolved: MeetingResolvedJoin<TTransport, TMode>,
    deadline?: number,
  ): Promise<MeetingSessionProbeJoinResult<TSession>> {
    remainingMeetingBrowserDeadlineMs(deadline);
    const activeSessions = this.list().filter(
      (session) =>
        session.state === "active" &&
        this.options.sameMeetingUrl(session.url, resolved.url) &&
        session.transport === resolved.transport,
    );
    const retained: Array<MeetingRetainedBrowserTab<TSession, TTab>> = [];
    if (this.options.isBrowserTransport(resolved.transport)) {
      // A reused browser tab has one lifecycle owner. End every incompatible record
      // before adoption so leaving an older session cannot tear down the new one.
      for (const session of activeSessions) {
        if (this.isReusableSession(session, resolved)) {
          continue;
        }
        const browser = this.options.getBrowser(session);
        const tab = this.options.reuseExistingBrowserTab ? browser?.tab : undefined;
        const keepBrowserParticipant = Boolean(tab) || browser?.launched === false;
        if (tab) {
          retained.push({ session, tab });
        }
        try {
          const left = await this.#leaveUnlocked(
            session.id,
            keepBrowserParticipant ? { keepBrowserTab: true } : undefined,
          );
          if (left.browserLeft === false) {
            throw new Error(this.options.messages.previousBrowserLeaveFailed);
          }
        } catch (error) {
          await this.#cleanUpFailedJoin(undefined, retained, deadline);
          throw error;
        }
        this.#noteSession(session, this.options.messages.reassignedSessionNote);
      }
    }
    const reusable = activeSessions.find((session) => this.isReusableSession(session, resolved));
    if (reusable) {
      const refreshResult = await withProbeDeadline(reusable, deadline, (session) =>
        this.options.refreshReusableSession(session, request, resolved),
      );
      if (reusable.state !== "active") {
        // The refresh hook runs inside the join lock, so it marks stale sessions
        // ended and lets this owner perform cleanup without recursive lock entry.
        await this.#leaveSessionAfterBrowserRefreshes(reusable, {
          keepBrowserTab: refreshResult?.keepBrowserTab ?? true,
        });
      }
    }
    const speechInstructions = this.options.resolveSpeechInstructions(request);
    if (reusable?.state === "active") {
      await waitForDeadline(() => this.#durableTranscripts.start(reusable), deadline);
      const refreshOutcome = await this.#refreshBrowserHealth(reusable, { deadline });
      remainingMeetingBrowserDeadlineMs(deadline);
      if (this.isReusableSession(reusable, resolved)) {
        this.#noteSession(reusable, this.options.messages.reusedSessionNote);
        reusable.updatedAt = nowIso();
        const spoken =
          this.options.isTalkBackMode(resolved.mode) && speechInstructions
            ? await this.speakWhenReady(reusable, speechInstructions)
            : false;
        return { ...refreshOutcome, session: reusable, spoken };
      }
      await this.#leaveSessionAfterBrowserRefreshes(reusable, { keepBrowserTab: true });
    }

    const session = this.options.createSession({ request, resolved, createdAt: nowIso() });
    try {
      const result = await withProbeDeadline(
        session,
        deadline,
        async (pendingSession) =>
          await this.options.joinTransport({
            request,
            session: pendingSession,
            context: {
              attachRuntimeHandles: (target, handles) =>
                this.#attachRuntimeHandles(target, handles),
              inheritedBrowserTab: (params) =>
                inheritMeetingBrowserTabOwnership({
                  getBrowser: (candidate) => this.options.getBrowser(candidate),
                  meetingUrl: params.meetingUrl,
                  nodeId: params.nodeId,
                  sameMeetingUrl: (left, right) => this.options.sameMeetingUrl(left, right),
                  sessions: this.#sessions.values(),
                  tab: params.tab,
                  transport: params.transport,
                }),
            },
          }),
        { onExpiredSettlement: () => this.#rollbackFailedJoinSession(session) },
      );
      const browser = this.options.getBrowser(session);
      if (
        !(await this.#settleRetainedBrowserTabs(
          retained,
          browser?.tab
            ? { transport: session.transport, nodeId: browser.nodeId, tab: browser.tab }
            : undefined,
          deadline,
        ))
      ) {
        throw new Error(this.options.messages.replacementBrowserLeaveFailed);
      }
      await withProbeDeadline(session, deadline, (s) => this.#durableTranscripts.start(s));
      remainingMeetingBrowserDeadlineMs(deadline);
      this.#sessions.set(session.id, session);
      const spoken =
        result.delegatedSpoken === true ||
        (this.options.isTalkBackMode(resolved.mode) && speechInstructions
          ? await this.speakWhenReady(session, speechInstructions)
          : false);
      remainingMeetingBrowserDeadlineMs(deadline);
      return {
        browserHealthChecked: true,
        manualActionIsAuthoritative: true,
        session,
        spoken,
      };
    } catch (error) {
      // Failed or expired joins lose publication before normal participant cleanup.
      await this.#cleanUpFailedJoin(session, retained, deadline);
      this.options.logger.warn(
        `${this.options.logScope} join failed: ${this.options.formatError(error)}`,
      );
      throw error;
    }
  }

  async #leaveUnlocked(
    sessionId: string,
    options?: { keepBrowserTab?: boolean },
  ): Promise<MeetingSessionLeaveResult<TSession>> {
    const inFlight = this.#sessionLeaves.get(sessionId);
    if (inFlight) {
      return await inFlight;
    }
    const session = this.#sessions.get(sessionId);
    if (!session) {
      return { found: false };
    }
    if (session.state === "ended" && !this.#sessionCleanup.isPending(sessionId)) {
      return {
        found: true,
        session,
        ...(session.browserLeft === undefined ? {} : { browserLeft: session.browserLeft }),
      };
    }
    const leave = this.#leaveSessionAfterBrowserRefreshes(session, options);
    this.#sessionLeaves.set(sessionId, leave);
    try {
      return await leave;
    } finally {
      if (this.#sessionLeaves.get(sessionId) === leave) {
        this.#sessionLeaves.delete(sessionId);
      }
    }
  }

  async #leaveSessionAfterBrowserRefreshes(
    session: TSession,
    options?: { keepBrowserTab?: boolean },
  ): Promise<MeetingSessionLeaveResult<TSession>> {
    return await this.#browserHealthRefreshLock.run(
      session.id,
      async () => await this.#leaveSession(session, options),
    );
  }

  async #leaveSession(
    session: TSession,
    options?: { keepBrowserTab?: boolean },
  ): Promise<MeetingSessionLeaveResult<TSession>> {
    const firstAttempt = this.#sessionCleanup.begin(session.id, session.browserLeft);
    const transcribe = this.options.isTranscribeMode(session.mode);
    let transcriptStopped = false;
    if (transcribe) {
      // Fence new live reads before final capture; the store's capture chain drains
      // reads already admitted before this terminal boundary.
      this.#transcriptStore.startFinalizing(session.id);
    }
    try {
      transcriptStopped = await this.#durableTranscripts.stop(session, {
        allowFallback: firstAttempt,
      });
      session.state = "ended";
      session.updatedAt = nowIso();
      this.#sessionSpeakers.delete(session.id);
      this.#sessionHealth.delete(session.id);
      const stop = this.#sessionStops.get(session.id);
      const cleanup = await this.#sessionCleanup.cleanup({
        sessionId: session.id,
        stop,
        hasBrowserTab: () => Boolean(this.options.getBrowser(session)?.tab),
        keepBrowserTab: options?.keepBrowserTab === true,
        releaseBrowser: async () => await this.options.releaseBrowserTab(session),
      });
      session.browserLeft = cleanup.browserLeft;
      const browser = this.options.getBrowser(session);
      if (cleanup.browserLeft === true && browser?.health) {
        this.options.setBrowserHealth(session, {
          ...browser.health,
          inCall: false,
          micMuted: undefined,
          manualAction: undefined,
          speechReady: false,
          speechBlockedReason: undefined,
          speechBlockedMessage: undefined,
        } as THealth);
      }
      if (cleanup.stopSettled && stop && this.#sessionStops.get(session.id) === stop) {
        this.#sessionStops.delete(session.id);
      }
      if (cleanup.complete) {
        this.#dropRuntimeHandles(session.id);
      }
      return {
        found: true,
        session,
        ...(cleanup.browserLeft === undefined ? {} : { browserLeft: cleanup.browserLeft }),
      };
    } finally {
      if (transcriptStopped) {
        this.#transcriptStore.retire(session.id);
      }
      if (transcribe) {
        this.#transcriptStore.finishFinalizing(session.id);
      }
    }
  }

  readonly #meetingKey = (transport: TTransport, url: string): string =>
    `${transport}:${this.options.normalizeMeetingUrlForReuse(url) ?? url}`;

  async #settleRetainedBrowserTabs(
    retained: Array<MeetingRetainedBrowserTab<TSession, TTab>>,
    adopted?: { transport: TTransport; nodeId?: string; tab: TTab },
    deadline?: number,
  ): Promise<boolean> {
    return await settleRetainedMeetingBrowserTabs({
      adopted,
      deadline,
      retained,
      checkContinuation: () => remainingMeetingBrowserDeadlineMs(deadline),
      getBrowser: (session) => this.options.getBrowser(session),
      releaseBrowserTab: async (session) => await this.options.releaseBrowserTab(session),
      setBrowserTab: (session, tab) => this.options.setBrowserTab(session, tab),
    });
  }

  async #rollbackFailedJoinSession(session: TSession): Promise<void> {
    this.#sessions.delete(session.id);
    await this.#sessionCleanup.rollbackFailedJoin({
      sessionId: session.id,
      browserLeft: session.browserLeft,
      leave: async () => await this.#leaveSession(session),
      hasBrowserTab: () => Boolean(this.options.getBrowser(session)?.tab),
      releaseBrowser: async () => await this.options.releaseBrowserTab(session),
      formatError: (error) => this.options.formatError(error),
      warn: (message) => this.options.logger.warn(`${this.options.logScope} ${message}`),
      onBrowserResult: (left) => (session.browserLeft = left),
      onComplete: () => this.#dropRuntimeHandles(session.id),
    });
  }

  async #settleRetainedBrowserTabsAfterFailure(
    retained: Array<MeetingRetainedBrowserTab<TSession, TTab>>,
  ): Promise<void> {
    await settleRetainedMeetingBrowserTabsAfterFailure({
      retained,
      settle: async () => await this.#settleRetainedBrowserTabs(retained),
      formatError: (error) => this.options.formatError(error),
      warn: (message) => this.options.logger.warn(`${this.options.logScope} ${message}`),
    });
  }

  async #cleanUpFailedJoin(
    session: TSession | undefined,
    retained: Array<MeetingRetainedBrowserTab<TSession, TTab>>,
    deadline?: number,
  ): Promise<void> {
    const cleanup = async () => {
      if (session) {
        await this.#rollbackFailedJoinSession(session);
      }
      await this.#settleRetainedBrowserTabsAfterFailure(retained);
    };
    const pending = cleanup();
    if (deadline === undefined) {
      await pending;
      return;
    }
    try {
      await waitForDeadline(() => pending, deadline);
    } catch (error) {
      if (Date.now() < deadline) {
        this.options.logger.warn(
          `${this.options.logScope} failed join cleanup failed: ${this.options.formatError(error)}`,
        );
        return;
      }
      // The probe caller and keyed join gate must settle at the deadline. Cleanup
      // continues under its normal unbounded failure owner so a late tab release can
      // still finish without retaining the same-meeting gate indefinitely. Preserve
      // the original join failure if cleanup itself rejects first.
      void pending.catch((cleanupError) =>
        this.options.logger.warn(
          `${this.options.logScope} failed join cleanup failed: ${this.options.formatError(cleanupError)}`,
        ),
      );
    }
  }

  #attachRuntimeHandles(session: TSession, handles: MeetingSessionRuntimeHandles<THealth>): void {
    if (handles.stop) {
      this.#sessionStops.set(session.id, handles.stop);
    }
    if (handles.speak) {
      this.#sessionSpeakers.set(session.id, handles.speak);
    }
    if (handles.getHealth) {
      this.#sessionHealth.set(session.id, handles.getHealth);
    }
  }

  #dropRuntimeHandles(sessionId: string): void {
    this.#sessionStops.delete(sessionId);
    this.#sessionSpeakers.delete(sessionId);
    this.#sessionHealth.delete(sessionId);
  }

  #evaluateSpeechReadiness(session: TSession): {
    ready: boolean;
    reason?: TSpeechBlockedReason;
    message?: string;
  } {
    const browser = this.options.getBrowser(session);
    const isBrowser = this.options.isBrowserTransport(session.transport);
    return evaluateMeetingSpeechReadiness({
      browser,
      managedBrowser: Boolean(isBrowser && browser?.launched),
      speech: this.options.messages.speech,
      talkBack: this.options.isTalkBackMode(session.mode),
    });
  }

  readonly #noteSession = (session: TSession, note: string): void =>
    void (session.notes = [...session.notes.filter((item) => item !== note), note]);
}
