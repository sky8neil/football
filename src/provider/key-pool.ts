import { createHash } from "node:crypto";
import { ProviderError } from "./http.js";
import type { ProviderSource, ProviderSourceKey } from "./sources.js";

export class ProviderStatePersistenceError extends ProviderError {
  readonly sourceId?: string;
  readonly keyId?: string;

  constructor(message: string, options: { sourceId?: string; keyId?: string; cause?: unknown } = {}) {
    super("PROVIDER_STATE_PERSIST_FAILED", message);
    this.name = "ProviderStatePersistenceError";
    if (options.sourceId !== undefined) this.sourceId = options.sourceId;
    if (options.keyId !== undefined) this.keyId = options.keyId;
    if (options.cause !== undefined) (this as Error & { cause?: unknown }).cause = options.cause;
  }
}

export interface ProviderKeyState {
  key_id: string;
  status: "healthy" | "cooldown" | "invalid" | "disabled";
  cooldown_until: Date | null;
  network_errors: number;
  last_error_code: string | null;
  key_fingerprint?: string | null;
  updated_at: Date;
}

/** 人工禁用：状态或错误码被运营标记后，成功回写不得清除。 */
export function isManualKeyDisabled(state: ProviderKeyState): boolean {
  if (state.status === "disabled") return true;
  const code = state.last_error_code?.trim().toLowerCase() ?? "";
  return code === "disabled" || code === "manual_disabled" || code === "operator_disabled";
}

export function keyFingerprint(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex").slice(0, 16);
}

const WAF_403_CODES = new Set(["1010", "waf_403"]);

function isWaf403Failure(statusCode: number, errorCode: string | null): boolean {
  if (statusCode !== 403) return false;
  if (errorCode !== null && WAF_403_CODES.has(errorCode)) return true;
  return errorCode !== null && /cloudflare|waf|html|1010|1020/i.test(errorCode);
}

export interface ProviderKeyStateStore {
  get(keyId: string): Promise<ProviderKeyState | null>;
  /**
   * 条件写入：库内 updated_at <= observedUpdatedAt 才覆盖。
   * observedUpdatedAt 为 null 表示派发时没有旧行，仅允许插入。
   * 省略时按 state.updated_at 做同样的比较（兼容直接 save 的调用）。
   * 没有旧行则允许插入。返回 false 表示未写入。
   */
  save(state: ProviderKeyState, observedUpdatedAt?: Date | null): Promise<boolean>;
  list(keyIds: readonly string[]): Promise<ProviderKeyState[]>;
}

export class InMemoryProviderKeyStateStore implements ProviderKeyStateStore {
  private readonly states = new Map<string, ProviderKeyState>();

  async get(keyId: string): Promise<ProviderKeyState | null> {
    const state = this.states.get(keyId);
    return state ? { ...state, cooldown_until: state.cooldown_until ? new Date(state.cooldown_until) : null, updated_at: new Date(state.updated_at) } : null;
  }

  async save(state: ProviderKeyState, observedUpdatedAt?: Date | null): Promise<boolean> {
    const current = this.states.get(state.key_id);
    if (!keyStateWriteAllowed(current, state.updated_at, observedUpdatedAt)) return false;
    this.states.set(state.key_id, {
      ...state,
      cooldown_until: state.cooldown_until ? new Date(state.cooldown_until) : null,
      updated_at: new Date(state.updated_at),
    });
    return true;
  }

  async list(keyIds: readonly string[]): Promise<ProviderKeyState[]> {
    return (await Promise.all(keyIds.map((keyId) => this.get(keyId)))).filter((state): state is ProviderKeyState => state !== null);
  }
}

function keyStateWriteAllowed(
  current: ProviderKeyState | undefined,
  nextUpdatedAt: Date,
  observedUpdatedAt: Date | null | undefined,
): boolean {
  if (current === undefined) return true;
  const ceiling = observedUpdatedAt === undefined ? nextUpdatedAt : observedUpdatedAt;
  if (ceiling === null) return false;
  return current.updated_at.getTime() <= ceiling.getTime();
}

function longerCooldown(current: Date | null | undefined, next: Date | null, now: Date): Date | null {
  if (current && current.getTime() > now.getTime() && (next === null || next.getTime() < current.getTime())) {
    return new Date(current);
  }
  return next === null ? null : new Date(next);
}

export interface KeyPoolOptions {
  retryDelayMs?: number;
}

export class KeyPool {
  /** 派发时观察到的 updated_at；兼容未传 handleId 的调用方。 */
  private readonly dispatchObservedAt = new Map<string, Date | null>();
  /** R4-14：每次尝试按 handleId 隔离观察到的 updated_at，互不覆盖。 */
  private readonly dispatchObservedByHandle = new Map<string, { keyId: string; observedUpdatedAt: Date | null }>();
  /** 持久化失败后的本地紧急暂停；重试落库成功前拒绝该 key 派发。 */
  private readonly persistencePausedKeys = new Map<string, {
    generation: number;
    timer: ReturnType<typeof setTimeout> | null;
    pendingState: ProviderKeyState | null;
    pendingObserved: Date | null;
    handleId?: string;
  }>();
  private persistenceSourcePaused = false;
  private persistenceSourceRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private persistenceGeneration = 0;
  private readonly retryDelayMs: number;

  constructor(
    private readonly source: ProviderSource,
    private readonly store: ProviderKeyStateStore,
    private readonly log?: (entry: Record<string, unknown>) => void,
    options: KeyPoolOptions = {},
  ) {
    this.retryDelayMs = Math.max(10, options.retryDelayMs ?? 5_000);
  }

  isPersistencePaused(keyId?: string): boolean {
    if (this.persistenceSourcePaused) return true;
    if (keyId !== undefined) return this.persistencePausedKeys.has(keyId);
    return this.persistencePausedKeys.size > 0;
  }

  /** 在外呼派发前记录库内 updated_at。关联 handleId 后只属于本次尝试，206 多页共用。 */
  async observeDispatch(keyId: string, handleId?: string): Promise<void> {
    if (handleId !== undefined) {
      if (this.dispatchObservedByHandle.has(handleId)) return;
      let state: ProviderKeyState | null;
      try {
        state = await this.store.get(keyId);
      } catch (error) {
        this.pauseKeyOnPersistenceFailure(keyId, null, null, error, handleId);
        throw new ProviderStatePersistenceError("failed to read provider key state", {
          sourceId: this.source.source_id,
          keyId,
          cause: error,
        });
      }
      this.dispatchObservedByHandle.set(handleId, {
        keyId,
        observedUpdatedAt: state ? new Date(state.updated_at) : null,
      });
      return;
    }
    if (this.dispatchObservedAt.has(keyId)) return;
    let state: ProviderKeyState | null;
    try {
      state = await this.store.get(keyId);
    } catch (error) {
      this.pauseKeyOnPersistenceFailure(keyId, null, null, error);
      throw new ProviderStatePersistenceError("failed to read provider key state", {
        sourceId: this.source.source_id,
        keyId,
        cause: error,
      });
    }
    this.dispatchObservedAt.set(keyId, state ? new Date(state.updated_at) : null);
  }

  /** 整个尝试（含 206 多页）结束后仅清理自身 handleId 的派发版本。 */
  endDispatch(keyId?: string, handleId?: string): void {
    if (handleId !== undefined) {
      this.dispatchObservedByHandle.delete(handleId);
      return;
    }
    if (keyId === undefined) {
      this.dispatchObservedAt.clear();
      return;
    }
    this.dispatchObservedAt.delete(keyId);
  }

  get keys(): readonly ProviderSourceKey[] {
    return this.source.api_keys;
  }

  private fingerprintForKey(keyId: string): string | null {
    const key = this.keys.find((entry) => entry.key_id === keyId);
    if (key === undefined) return null;
    if (this.source.remote && key.api_key.length === 0) {
      return key.approved_fingerprint ?? null;
    }
    return keyFingerprint(key.api_key);
  }

  private effectiveState(key: ProviderSourceKey, state: ProviderKeyState | undefined): ProviderKeyState | undefined {
    if (state === undefined) return undefined;
    const currentFp = this.source.remote && key.api_key.length === 0
      ? (key.approved_fingerprint ?? null)
      : keyFingerprint(key.api_key);
    if (currentFp !== null && state.key_fingerprint != null && state.key_fingerprint !== currentFp) {
      return undefined;
    }
    if (state.key_fingerprint == null && state.status === "invalid" && state.last_error_code === "1010") {
      return undefined;
    }
    return state;
  }

  async candidates(now: Date, preferred: readonly string[] = []): Promise<string[]> {
    if (this.persistenceSourcePaused) return [];
    let list: ProviderKeyState[];
    try {
      list = await this.store.list(this.keys.map((key) => key.key_id));
    } catch (error) {
      this.pauseSourceOnPersistenceFailure(error);
      throw new ProviderStatePersistenceError("failed to list provider key states", {
        sourceId: this.source.source_id,
        cause: error,
      });
    }
    const states = new Map(list.map((state) => [state.key_id, state]));
    const available = this.keys.filter((key) => {
      if ((key as ProviderSourceKey & { binding_active?: boolean }).binding_active === false) return false;
      if (this.persistencePausedKeys.has(key.key_id)) return false;
      const state = this.effectiveState(key, states.get(key.key_id));
      if (state?.status === "invalid" || state?.status === "disabled" || (state !== undefined && isManualKeyDisabled(state))) return false;
      return !(state?.status === "cooldown" && state.cooldown_until && now < state.cooldown_until);
    });
    const ordered = this.source.pool_strategy === "failover"
      ? [...available]
      : [...available].sort((left, right) => preferred.indexOf(left.key_id) - preferred.indexOf(right.key_id));
    return ordered.map((key) => key.key_id);
  }

  /**
   * R7-01：只读查询单个 Key 的当前可用性与冷却恢复时间。
   * 禁用/失效/绑定未激活/持久化暂停返回可用性 false；冷却中返回 cooldown_until。
   */
  async keyAvailability(keyId: string, now: Date): Promise<{ usable: boolean; cooldownUntil: Date | null }> {
    const key = this.keys.find((item) => item.key_id === keyId);
    if (key === undefined) return { usable: false, cooldownUntil: null };
    if ((key as ProviderSourceKey & { binding_active?: boolean }).binding_active === false) {
      return { usable: false, cooldownUntil: null };
    }
    if (this.persistenceSourcePaused || this.persistencePausedKeys.has(keyId)) {
      return { usable: false, cooldownUntil: null };
    }
    let state: ProviderKeyState | null;
    try {
      state = await this.store.get(keyId);
    } catch (error) {
      this.pauseKeyOnPersistenceFailure(keyId, null, null, error);
      return { usable: false, cooldownUntil: null };
    }
    const effective = this.effectiveState(key, state ?? undefined);
    if (
      effective?.status === "invalid"
      || effective?.status === "disabled"
      || (effective !== undefined && isManualKeyDisabled(effective))
    ) {
      return { usable: false, cooldownUntil: null };
    }
    if (
      effective?.status === "cooldown"
      && effective.cooldown_until !== null
      && now.getTime() < effective.cooldown_until.getTime()
    ) {
      return { usable: true, cooldownUntil: new Date(effective.cooldown_until) };
    }
    return { usable: true, cooldownUntil: null };
  }

  async isKeyUsable(keyId: string): Promise<boolean> {
    return (await this.keyAvailability(keyId, new Date(0))).usable;
  }

  async keyCooldownUntil(keyId: string, now: Date): Promise<Date | null> {
    const availability = await this.keyAvailability(keyId, now);
    return availability.usable ? availability.cooldownUntil : null;
  }

  async nextRecoveryAt(now: Date): Promise<Date | null> {
    let list: ProviderKeyState[];
    try {
      list = await this.store.list(this.keys.map((key) => key.key_id));
    } catch (error) {
      this.pauseSourceOnPersistenceFailure(error);
      return null;
    }
    const states = new Map(list.map((state) => [state.key_id, state]));
    let earliest: Date | null = null;
    for (const key of this.keys) {
      const state = this.effectiveState(key, states.get(key.key_id));
      if (state?.status !== "cooldown" || state.cooldown_until === null || now >= state.cooldown_until) {
        continue;
      }
      if (earliest === null || state.cooldown_until.getTime() < earliest.getTime()) {
        earliest = new Date(state.cooldown_until);
      }
    }
    return earliest;
  }

  private observedCeiling(keyId: string, raw: ProviderKeyState | null, handleId?: string): Date | null {
    if (handleId !== undefined && this.dispatchObservedByHandle.has(handleId)) {
      return this.dispatchObservedByHandle.get(handleId)?.observedUpdatedAt ?? null;
    }
    if (handleId === undefined && this.dispatchObservedAt.has(keyId)) {
      return this.dispatchObservedAt.get(keyId) ?? null;
    }
    return raw ? new Date(raw.updated_at) : null;
  }

  private pauseSourceOnPersistenceFailure(error: unknown, attempt = 0): void {
    this.persistenceSourcePaused = true;
    this.log?.({
      level: "error",
      event: "provider_key_state_persist_failed",
      diag_code: "DIAG_PROVIDER_KEY_STATE_PERSIST_FAILED",
      source_id: this.source.source_id,
      attempt,
      message: error instanceof Error ? error.message : String(error),
    });
    if (this.persistenceSourceRetryTimer !== null) return;
    const delay = Math.min(30_000, this.retryDelayMs * 2 ** Math.min(4, attempt));
    const timer = setTimeout(() => {
      this.persistenceSourceRetryTimer = null;
      void this.store.list(this.keys.map((k) => k.key_id)).then(() => {
        this.persistenceSourcePaused = false;
      }).catch((retryError) => {
        this.pauseSourceOnPersistenceFailure(retryError, attempt + 1);
      });
    }, delay);
    if (typeof timer.unref === "function") timer.unref();
    this.persistenceSourceRetryTimer = timer;
  }

  private pauseKeyOnPersistenceFailure(
    keyId: string,
    pendingState: ProviderKeyState | null,
    pendingObserved: Date | null,
    error: unknown,
    handleId?: string,
    attempt = 0,
  ): void {
    const existing = this.persistencePausedKeys.get(keyId);
    if (existing?.timer !== null && existing?.timer !== undefined) {
      clearTimeout(existing.timer);
    }
    this.persistenceGeneration += 1;
    const generation = this.persistenceGeneration;
    this.log?.({
      level: "error",
      event: "provider_key_state_persist_failed",
      diag_code: "DIAG_PROVIDER_KEY_STATE_PERSIST_FAILED",
      source_id: this.source.source_id,
      key_id: keyId,
      ...(pendingState === null ? {} : { status: pendingState.status }),
      attempt,
      message: error instanceof Error ? error.message : String(error),
    });
    const entry = {
      generation,
      timer: null as ReturnType<typeof setTimeout> | null,
      pendingState,
      pendingObserved,
      ...(handleId === undefined ? {} : { handleId }),
    };
    this.persistencePausedKeys.set(keyId, entry);
    const delay = Math.min(30_000, this.retryDelayMs * 2 ** Math.min(4, attempt));
    const timer = setTimeout(() => {
      const current = this.persistencePausedKeys.get(keyId);
      if (current === undefined || current.generation !== generation) return;
      current.timer = null;
      const runRetry = async () => {
        if (current.pendingState !== null) {
          const saved = await this.store.save(current.pendingState, current.pendingObserved);
          if (saved && current.handleId !== undefined && this.dispatchObservedByHandle.has(current.handleId)) {
            this.dispatchObservedByHandle.set(current.handleId, {
              keyId: current.pendingState.key_id,
              observedUpdatedAt: new Date(current.pendingState.updated_at),
            });
          } else if (saved && current.handleId === undefined && this.dispatchObservedAt.has(current.pendingState.key_id)) {
            this.dispatchObservedAt.set(current.pendingState.key_id, new Date(current.pendingState.updated_at));
          }
        } else {
          await this.store.get(keyId);
        }
      };
      void runRetry().then(() => {
        const latest = this.persistencePausedKeys.get(keyId);
        if (latest !== undefined && latest.generation === generation) {
          this.persistencePausedKeys.delete(keyId);
        }
      }).catch((retryError) => {
        const latest = this.persistencePausedKeys.get(keyId);
        if (latest !== undefined && latest.generation === generation) {
          this.pauseKeyOnPersistenceFailure(keyId, pendingState, pendingObserved, retryError, handleId, attempt + 1);
        }
      });
    }, delay);
    if (typeof timer.unref === "function") timer.unref();
    entry.timer = timer;
  }

  private async persist(state: ProviderKeyState, observedUpdatedAt: Date | null, handleId?: string): Promise<void> {
    let saved: boolean;
    try {
      saved = await this.store.save(state, observedUpdatedAt);
    } catch (error) {
      this.pauseKeyOnPersistenceFailure(state.key_id, state, observedUpdatedAt, error, handleId);
      throw new ProviderStatePersistenceError("failed to persist provider key state", {
        sourceId: this.source.source_id,
        keyId: state.key_id,
        cause: error,
      });
    }
    // 同一尝试内（如 206 第 2 页）本次写入成功后，仅推进自身 handleId 的派发版本，
    // 不影响并发中的其它请求；外部或先完结并发请求的更高版本仍由 CAS 拦截。
    if (saved) {
      if (handleId !== undefined) {
        if (this.dispatchObservedByHandle.has(handleId)) {
          this.dispatchObservedByHandle.set(handleId, {
            keyId: state.key_id,
            observedUpdatedAt: new Date(state.updated_at),
          });
        }
      } else if (this.dispatchObservedAt.has(state.key_id)) {
        this.dispatchObservedAt.set(state.key_id, new Date(state.updated_at));
      }
    }
  }

  async markSuccess(keyId: string, now: Date, handleId?: string): Promise<void> {
    const fp = this.fingerprintForKey(keyId);
    const key = this.keys.find((entry) => entry.key_id === keyId);
    let rawPrevious: ProviderKeyState | null;
    try {
      rawPrevious = await this.store.get(keyId);
    } catch (error) {
      this.pauseKeyOnPersistenceFailure(keyId, null, null, error, handleId);
      throw new ProviderStatePersistenceError("failed to read provider key state", {
        sourceId: this.source.source_id,
        keyId,
        cause: error,
      });
    }
    const previous = key && rawPrevious ? this.effectiveState(key, rawPrevious) : rawPrevious ?? undefined;
    const observed = this.observedCeiling(keyId, rawPrevious, handleId);
    if (previous !== undefined) {
      // 迟到的成功不得解除 invalid、人工 disabled，也不得清除仍在生效的冷却。
      if (previous.status === "invalid" || previous.status === "disabled" || isManualKeyDisabled(previous)) return;
      if (previous.cooldown_until !== null && now < previous.cooldown_until) return;
      if (previous.updated_at.getTime() > now.getTime()) return;
    }
    await this.persist({
      key_id: keyId,
      status: "healthy",
      cooldown_until: null,
      network_errors: 0,
      last_error_code: null,
      ...(fp === null ? {} : { key_fingerprint: fp }),
      updated_at: now,
    }, observed, handleId);
  }

  async markFailure(
    keyId: string,
    failureOrStatus: number | { kind: "rate_limit" | "unauthorized" | "server_error"; resetAt?: Date | null; handleId?: string },
    errorCodeOrNow: string | null | Date,
    nowOrUndefined?: Date | string,
    resetAtMaybe?: Date | null,
    handleIdMaybe?: string,
  ): Promise<void> {
    let statusCode: number;
    let errorCode: string | null;
    let now: Date;
    let resetAt: Date | null;
    let handleId: string | undefined;
    if (typeof failureOrStatus === "object") {
      now = errorCodeOrNow instanceof Date ? errorCodeOrNow : nowOrUndefined instanceof Date ? nowOrUndefined : new Date();
      resetAt = failureOrStatus.resetAt ?? null;
      handleId = failureOrStatus.handleId ?? (typeof nowOrUndefined === "string" ? nowOrUndefined : handleIdMaybe);
      if (failureOrStatus.kind === "rate_limit") {
        statusCode = 429;
        errorCode = "rate_limit";
      } else if (failureOrStatus.kind === "unauthorized") {
        statusCode = 401;
        errorCode = "unauthorized";
      } else {
        statusCode = 500;
        errorCode = "server_error";
      }
    } else {
      statusCode = failureOrStatus;
      errorCode = typeof errorCodeOrNow === "string" || errorCodeOrNow === null ? errorCodeOrNow : null;
      now = nowOrUndefined instanceof Date ? nowOrUndefined : (errorCodeOrNow instanceof Date ? errorCodeOrNow : new Date());
      resetAt = resetAtMaybe ?? null;
      handleId = handleIdMaybe;
    }
    const key = this.keys.find((entry) => entry.key_id === keyId);
    const fp = key === undefined
      ? null
      : this.source.remote && key.api_key.length === 0
        ? (key.approved_fingerprint ?? null)
        : keyFingerprint(key.api_key);
    const fingerprintField = fp === null ? {} : { key_fingerprint: fp };
    let rawPrevious: ProviderKeyState | null = null;
    try {
      rawPrevious = await this.store.get(keyId);
    } catch (error) {
      const fallbackState: ProviderKeyState = statusCode === 401 || (statusCode === 403 && !isWaf403Failure(statusCode, errorCode))
        ? {
            key_id: keyId,
            status: "invalid",
            cooldown_until: null,
            network_errors: 0,
            last_error_code: errorCode ?? String(statusCode),
            ...fingerprintField,
            updated_at: now,
          }
        : {
            key_id: keyId,
            status: "cooldown",
            cooldown_until: resetAt ?? new Date(now.getTime() + 60_000),
            network_errors: statusCode === 429 ? 0 : 1,
            last_error_code: errorCode ?? String(statusCode),
            ...fingerprintField,
            updated_at: now,
          };
      this.pauseKeyOnPersistenceFailure(keyId, fallbackState, this.observedCeiling(keyId, null, handleId), error, handleId);
      throw new ProviderStatePersistenceError("failed to read provider key state", {
        sourceId: this.source.source_id,
        keyId,
        cause: error,
      });
    }
    const previous = key && rawPrevious ? this.effectiveState(key, rawPrevious) : rawPrevious ?? undefined;
    const observed = this.observedCeiling(keyId, rawPrevious, handleId);
    const sticky = previous !== undefined && (previous.status === "invalid" || previous.status === "disabled" || isManualKeyDisabled(previous));
    // 只有 5xx/断网增加熔断计数；401 确认 invalid。不得用其它失败把 invalid/人工禁用打回可用。
    const networkErrors = !sticky && (statusCode === 0 || statusCode >= 500) ? (previous?.network_errors ?? 0) + 1 : (previous?.network_errors ?? 0);
    if (sticky && statusCode !== 401 && statusCode !== 403) return;

    if (isWaf403Failure(statusCode, errorCode)) {
      const wafErrors =
        previous && isWaf403Failure(403, previous.last_error_code)
          ? previous.network_errors + 1
          : 1;
      const waitMinutes = Math.min(60, 15 * 2 ** Math.min(2, wafErrors - 1));
      const cooldown = longerCooldown(previous?.cooldown_until, resetAt ?? new Date(now.getTime() + waitMinutes * 60_000), now);
      await this.persist({
        key_id: keyId,
        status: "cooldown",
        cooldown_until: cooldown,
        network_errors: wafErrors,
        last_error_code: errorCode ?? "waf_403",
        ...fingerprintField,
        updated_at: now,
      }, observed, handleId);
      this.log?.({
        event: "provider_key_waf_cooldown",
        source_id: this.source.source_id,
        key_id: keyId,
        error_code: errorCode ?? "waf_403",
        wait_minutes: waitMinutes,
      });
      return;
    }

    if (statusCode === 401 || statusCode === 403) {
      await this.persist({
        key_id: keyId,
        status: "invalid",
        cooldown_until: null,
        network_errors: networkErrors,
        last_error_code: errorCode ?? String(statusCode),
        ...fingerprintField,
        updated_at: now,
      }, observed, handleId);
      this.log?.({ diag_code: "DIAG_PROVIDER_KEY_INVALID", source_id: this.source.source_id, key_id: keyId });
      return;
    }
    if (statusCode === 429) {
      // rate_limit 为空时用 now+60s，但不得把已有 cooldown_until 写成 null 或更短。
      const requested = resetAt ?? new Date(now.getTime() + 60_000);
      const cooldown = longerCooldown(previous?.cooldown_until, requested, now);
      await this.persist({
        key_id: keyId,
        status: "cooldown",
        cooldown_until: cooldown,
        network_errors: 0,
        last_error_code: errorCode ?? "429",
        ...fingerprintField,
        updated_at: now,
      }, observed, handleId);
      return;
    }
    if (networkErrors >= 3) {
      const waitMinutes = Math.min(5, 2 ** Math.min(2, networkErrors - 3));
      const cooldown = longerCooldown(previous?.cooldown_until, new Date(now.getTime() + waitMinutes * 60_000), now);
      await this.persist({
        key_id: keyId,
        status: "cooldown",
        cooldown_until: cooldown,
        network_errors: networkErrors,
        last_error_code: errorCode ?? String(statusCode),
        ...fingerprintField,
        updated_at: now,
      }, observed, handleId);
      return;
    }
    const keptCooldown = longerCooldown(previous?.cooldown_until, null, now);
    await this.persist({
      key_id: keyId,
      status: keptCooldown !== null && keptCooldown.getTime() > now.getTime() ? "cooldown" : "healthy",
      cooldown_until: keptCooldown,
      network_errors: networkErrors,
      last_error_code: errorCode ?? String(statusCode),
      ...fingerprintField,
      updated_at: now,
    }, observed, handleId);
  }

  async snapshot(now: Date): Promise<Array<{ key_id: string; status: "healthy" | "cooldown" | "invalid"; cooldown_until: string | null; last_error_code: string | null }>> {
    const states = new Map((await this.store.list(this.keys.map((key) => key.key_id))).map((state) => [state.key_id, state]));
    return this.keys.map((key) => {
      const state = this.effectiveState(key, states.get(key.key_id));
      const inCooldown = state?.status === "cooldown" && state.cooldown_until !== null && now < state.cooldown_until;
      const disabled = state?.status === "disabled" || (state !== undefined && isManualKeyDisabled(state));
      return {
        key_id: key.key_id,
        status: state?.status === "invalid" || disabled ? "invalid" : inCooldown ? "cooldown" : "healthy",
        cooldown_until: state?.status === "invalid" || disabled || inCooldown ? state?.cooldown_until?.toISOString() ?? null : null,
        last_error_code: state?.last_error_code ?? null,
      };
    });
  }
}
