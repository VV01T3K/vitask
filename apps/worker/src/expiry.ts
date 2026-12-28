// A workspace that no account owns is deleted when nobody has used it for a long time: only the cookie in one browser
// leads to it, so when that is gone, nobody can get to the data or delete it.
const KEY = "expiresAt";

type Workspace = {
  readonly kv: Pick<SyncKvStorage, "get" | "put">;
  readonly db: D1Database;
  readonly id: string | undefined;
  /** How long it lasts after it was last used. */
  readonly lifetimeMs: number;
};

export class Expiry {
  constructor(private readonly workspace: Workspace) {}

  /** When the workspace has not been used for long enough, unless it is used until then. */
  at(now: number): number {
    return this.workspace.kv.get<number>(KEY) ?? this.#extend(now);
  }

  #extend(now: number): number {
    const at = now + this.workspace.lifetimeMs;
    this.workspace.kv.put(KEY, at);
    return at;
  }

  /** Records that the workspace is used, but not every time: a day more or less does not matter in 90. */
  used(now: number): void {
    if (now + this.workspace.lifetimeMs - this.at(now) > this.workspace.lifetimeMs / 90)
      this.#extend(now);
  }

  /** Whether the workspace may be deleted. One that is `open` somewhere or belongs to an account starts over. */
  async isOver(now: number, open: boolean): Promise<boolean> {
    if (now < this.at(now)) return false;
    if (open || (await this.#owned())) {
      this.#extend(now);
      return false;
    }
    // It may have been used while the database answered.
    return now >= this.at(now);
  }

  async #owned(): Promise<boolean> {
    const { db, id } = this.workspace;
    // Without its name there is no telling whose it is, so it must not go.
    if (id === undefined) throw new Error("The workspace object does not know its name");
    const owner = await db.prepare("SELECT 1 FROM user WHERE workspaceId = ?").bind(id).first();
    return owner !== null;
  }
}
