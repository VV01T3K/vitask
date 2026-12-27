import { describe, expect, it } from "bun:test";

import { admission, admit, openSockets, socketTag } from "../src/sockets.ts";

const upgrade = (headers: Record<string, string> = {}) =>
  new Request("https://app.test/api/ws?protocol=3", {
    headers: { Upgrade: "websocket", ...headers },
  });
const session = { id: "s1", expiresAt: 1_000, workspaceId: "w1" };

describe("live connections", () => {
  it("remember the session that let them in", () => {
    const admitted = admit(upgrade(), session);
    expect(admitted.headers.get("Upgrade")).toBe("websocket");
    expect(admission(admitted)).toEqual({ tag: socketTag("s1"), expiresAt: 1_000 });
    expect(admission(admit(upgrade(), undefined))).toEqual({
      tag: socketTag(null),
      expiresAt: null,
    });
  });

  it("do not believe what the client says about it", () => {
    const forged = upgrade({ "X-Vitask-Session": "s2", "X-Vitask-Session-Expires": "9e15" });
    expect(admission(admit(forged, session))).toEqual({ tag: "s1", expiresAt: 1_000 });
    expect(admission(admit(forged, undefined)).expiresAt).toBeNull();
  });

  it("end with their session", () => {
    const socket = (expiresAt: number | null, readyState: number = WebSocket.OPEN) => {
      const closed: number[] = [];
      return {
        readyState,
        closed,
        deserializeAttachment: () => ({ expiresAt }),
        close: (code: number) => void closed.push(code),
      };
    };
    const [anonymous, current, expired, closing] = [
      socket(null),
      socket(2_000),
      socket(1_000),
      socket(1_000, WebSocket.CLOSING),
    ];
    const all = [anonymous, current, expired, closing] as unknown as WebSocket[];
    expect(openSockets(all, 1_500)).toEqual([anonymous, current] as unknown as WebSocket[]);
    expect([anonymous, current, expired, closing].map(({ closed }) => closed)).toEqual([
      [],
      [],
      [4001],
      [],
    ]);
  });
});
