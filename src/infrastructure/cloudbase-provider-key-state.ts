import type { CloudBaseDb, CloudBaseDocument } from "./cloudbase-db.js";
import { cloudBaseCollectionName } from "./cloudbase-db.js";
import type { ProviderKeyState, ProviderKeyStateStore } from "../provider/key-pool.js";

export class CloudBaseProviderKeyStateStore implements ProviderKeyStateStore {
  private readonly collection: string;

  constructor(private readonly db: CloudBaseDb, namespace: string) {
    this.collection = cloudBaseCollectionName(namespace, "provider_key_state");
  }

  async get(keyId: string): Promise<ProviderKeyState | null> {
    const row = await this.db.get(this.collection, stateId(keyId));
    if (row === null) return null;
    return deserialize(row);
  }

  async save(state: ProviderKeyState, observedUpdatedAt?: Date | null): Promise<boolean> {
    const id = stateId(state.key_id);
    const document: CloudBaseDocument = {
      _id: id,
      key_id: state.key_id,
      status: state.status === "disabled" ? "invalid" : state.status,
      cooldown_until: state.cooldown_until,
      network_errors: state.network_errors,
      last_error_code: state.last_error_code,
      ...(state.key_fingerprint !== undefined ? { key_fingerprint: state.key_fingerprint } : {}),
      updated_at: state.updated_at,
      schema_version: 1,
    };
    const write = async (db: CloudBaseDb): Promise<boolean> => {
      const existing = typeof db.getForUpdate === "function"
        ? await db.getForUpdate(this.collection, id)
        : await db.get(this.collection, id);
      if (!cloudbaseWriteAllowed(existing, state.updated_at, observedUpdatedAt)) return false;
      if (existing) await db.update(this.collection, id, document);
      else await db.add(this.collection, id, document);
      return true;
    };
    return this.db.transaction((tx) => write(tx));
  }

  async list(keyIds: readonly string[]): Promise<ProviderKeyState[]> {
    const rows = await Promise.all(keyIds.map((keyId) => this.get(keyId)));
    return rows.filter((row): row is ProviderKeyState => row !== null);
  }
}

function cloudbaseWriteAllowed(
  existing: CloudBaseDocument | null,
  nextUpdatedAt: Date,
  observedUpdatedAt: Date | null | undefined,
): boolean {
  if (existing === null) return true;
  const ceiling = observedUpdatedAt === undefined ? nextUpdatedAt : observedUpdatedAt;
  if (ceiling === null) return false;
  const stored = toDateOrNull(existing.updated_at);
  if (stored === null) return true;
  return stored.getTime() <= ceiling.getTime();
}

function stateId(keyId: string): string {
  return `provider_key_state_${keyId.replace(/[^a-zA-Z0-9]/g, "")}`;
}

function toDateOrNull(value: unknown): Date | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed : null;
  }
  return null;
}

function deserialize(row: CloudBaseDocument): ProviderKeyState {
  return {
    key_id: String(row.key_id),
    status: row.status === "invalid" || row.status === "cooldown" || row.status === "disabled" ? row.status : "healthy",
    cooldown_until: toDateOrNull(row.cooldown_until),
    network_errors: typeof row.network_errors === "number" ? row.network_errors : 0,
    last_error_code: typeof row.last_error_code === "string" ? row.last_error_code : null,
    ...(typeof row.key_fingerprint === "string" ? { key_fingerprint: row.key_fingerprint } : {}),
    updated_at: toDateOrNull(row.updated_at) ?? new Date(0),
  };
}
