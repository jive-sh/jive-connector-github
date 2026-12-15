import { expect, test } from "bun:test";
import { Effect } from "effect";
import { gitHubSystem } from "../src/component/github/system";
import { FakeGitHub, SOURCE_HEAD } from "./fake-github";

test("dispatches the pinned organization's caller and returns GitHub's run id", async () => {
  const github = new FakeGitHub();
  try {
    github.add({ owner: "acme", name: "site" });
    const dispatch = gitHubSystem(() => ({ api: github.address, web: github.address })).resources.repository.dispatchLockPreparation;
    const input = { id: "acme/site", branch: "main", expectedHead: SOURCE_HEAD, package: "jive-connector-task-board-jira", version: "0.2.1",
      token: { accessToken: "good-token", refreshToken: null }, immutableIds: ["1000"], repositoryImmutableId: "1000", ownerImmutableId: "84" };
    expect(await Effect.runPromise(dispatch({ ...input, ownerImmutableId: "85" }))).toEqual({ status: "missing" });
    expect(await Effect.runPromise(dispatch({ ...input, expectedHead: "c".repeat(40) }))).toEqual({ status: "conflict" });
    expect(github.requests("POST")).toEqual([]);
    expect(await Effect.runPromise(dispatch(input))).toEqual({ status: "dispatched", runId: "321" });
    expect(github.requests("POST")).toEqual(["/repos/acme/site/actions/workflows/pipeline.yml/dispatches"]);
    expect(JSON.parse(github.seen.at(-1)!.body)).toEqual({ ref: "main", return_run_details: true,
      inputs: { package: input.package, version: input.version, expected_head: SOURCE_HEAD } });
  } finally {
    github.stop();
  }
});

test("checks actual write access on the pinned repository without writing", async () => {
  const github = new FakeGitHub();
  try {
    github.add({ owner: "acme", name: "site" });
    const probe = gitHubSystem(() => ({ api: github.address, web: github.address })).resources.repository.sourceWriteAccess;
    const input = { id: "acme/site", token: { accessToken: "good-token", refreshToken: null },
      immutableIds: ["1000"], repositoryImmutableId: "1000", ownerImmutableId: "84" };
    expect(await Effect.runPromise(probe(input))).toEqual({ writable: true });
    expect(await Effect.runPromise(probe({ ...input, ownerImmutableId: "85" }))).toEqual({ writable: false });
    const verify = { branch: "main", providerAccountId: "42" };
    github.accountRequest = () => Response.json({ id: 42 });
    const pinned = { ...input, verify, currentPins: async (request: { permission: string; immutableId: string; accountId: string }) =>
      request.permission === "write-source" && request.immutableId === "1000" && request.accountId === "42" };
    expect(await Effect.runPromise(probe({ ...input, verify }))).toEqual({ writable: false });
    expect(await Effect.runPromise(probe(pinned))).toEqual({ writable: true, head: SOURCE_HEAD });
    expect(await Effect.runPromise(probe({ ...pinned, verify: { ...verify, branch: "other" } }))).toEqual({ writable: false });
    let granted = true;
    github.accountRequest = () => { granted = false; return Response.json({ id: 42 }); };
    expect(await Effect.runPromise(probe({ ...pinned, currentPins: async () => granted }))).toEqual({ writable: false });
    github.accountRequest = () => Response.json({ id: 43 });
    expect(await Effect.runPromise(probe(pinned))).toEqual({ writable: false });
    github.sourceWritable = false;
    expect(await Effect.runPromise(probe(input))).toEqual({ writable: false });
    expect(github.requests("POST")).toEqual([]);
  } finally {
    github.stop();
  }
});
