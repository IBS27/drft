import { describe, expect, it, vi } from "vitest";
import { createTokenFetcher } from "./tokenFetcher";

type GetToken = (options: {
  template: string;
  skipCache: boolean;
}) => Promise<string | null>;

function setup(getToken: GetToken) {
  const live: { session: { getToken: GetToken } | null | undefined } = {
    session: { getToken },
  };
  const hooks = { onWait: () => {} };
  const fetcher = createTokenFetcher({
    session: () => live.session,
    wait: async () => {
      hooks.onWait();
    },
    log: () => {},
  });
  return { fetcher, live, hooks };
}

describe("createTokenFetcher", () => {
  it("keeps retrying across undefined session, null token, and thrown errors", async () => {
    const getToken = vi
      .fn<GetToken>()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce("jwt");
    const { fetcher, live, hooks } = setup(getToken);
    const session = live.session;
    live.session = undefined;
    hooks.onWait = () => {
      live.session = session;
    };

    await expect(fetcher({ forceRefreshToken: true })).resolves.toBe("jwt");
    expect(getToken).toHaveBeenCalledTimes(3);
  });

  it("stops retrying and returns null when a sign-out lands mid-flight", async () => {
    const { fetcher, live } = setup(async () => {
      live.session = null;
      return null;
    });

    await expect(fetcher({ forceRefreshToken: true })).resolves.toBeNull();
  });

  it("shares one flight between forced calls, and keeps cached calls out of it", async () => {
    let release: (token: string) => void = () => {};
    const getToken = vi.fn<GetToken>(({ skipCache }) =>
      skipCache
        ? new Promise<string>((resolve) => {
            release = resolve;
          })
        : Promise.resolve("cached"),
    );
    const { fetcher } = setup(getToken);

    const first = fetcher({ forceRefreshToken: true });
    const second = fetcher({ forceRefreshToken: true });
    const cached = fetcher({ forceRefreshToken: false });
    release("fresh");

    await expect(Promise.all([first, second, cached])).resolves.toEqual([
      "fresh",
      "fresh",
      "cached",
    ]);
    expect(getToken).toHaveBeenCalledTimes(2);

    const next = fetcher({ forceRefreshToken: true });
    release("fresher");
    await expect(next).resolves.toBe("fresher");
  });
});
