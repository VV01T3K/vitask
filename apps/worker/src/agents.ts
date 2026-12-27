// The agents a user has let into their workspace. Each is an OAuth client with the user's consent; without the consent
// its tokens are worth nothing (mcp.ts asks on every request).
import type { ConnectedAgent } from "@vitask/protocol";

import type { Auth } from "./auth.ts";

type Consent = {
  readonly id: string;
  readonly clientId: string;
  readonly userId: string;
  readonly createdAt: Date;
};
type Client = { readonly clientId: string; readonly name?: string | null };

const NAME_MAX = 60;
/** The name an agent's app gives itself; nobody checked it. */
const nameOf = (client: Client | null | undefined) =>
  client?.name?.trim().slice(0, NAME_MAX) || "An agent";

const where = (fields: Record<string, string>) =>
  Object.entries(fields).map(([field, value]) => ({ field, value }));

/** The agent behind a token and the workspace it may work in, or undefined once the user has disconnected it. */
export async function connectedAgent(auth: Auth, userId: string, clientId: string) {
  const { adapter, internalAdapter } = await auth.$context;
  const [consent, client, user] = await Promise.all([
    adapter.findOne<Consent>({ model: "oauthConsent", where: where({ userId, clientId }) }),
    adapter.findOne<Client>({ model: "oauthClient", where: where({ clientId }) }),
    internalAdapter.findUserById(userId) as Promise<{ workspaceId: string } | null>,
  ]);
  return consent && user ? { name: nameOf(client), workspaceId: user.workspaceId } : undefined;
}

/** Newest first. */
export async function listAgents(auth: Auth, userId: string): Promise<ConnectedAgent[]> {
  const { adapter } = await auth.$context;
  const consents = await adapter.findMany<Consent>({
    model: "oauthConsent",
    where: where({ userId }),
    sortBy: { field: "createdAt", direction: "desc" },
  });
  if (consents.length === 0) return [];
  const clients = await adapter.findMany<Client>({
    model: "oauthClient",
    where: [{ field: "clientId", operator: "in", value: consents.map((one) => one.clientId) }],
  });
  return consents.map(({ id, clientId, createdAt }) => ({
    id,
    name: nameOf(clients.find((client) => client.clientId === clientId)),
    connectedAt: new Date(createdAt).getTime(),
  }));
}

/** Takes effect at once. The refresh tokens go too, so connecting again does not bring old ones back to life. */
export async function disconnectAgent(auth: Auth, userId: string, id: string): Promise<boolean> {
  const { adapter } = await auth.$context;
  const consent = await adapter.findOne<Consent>({
    model: "oauthConsent",
    where: where({ id, userId }),
  });
  if (!consent) return false;
  await adapter.delete({ model: "oauthConsent", where: where({ id }) });
  await adapter.deleteMany({
    model: "oauthRefreshToken",
    where: where({ userId, clientId: consent.clientId }),
  });
  return true;
}
