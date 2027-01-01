import { expect, test } from "bun:test";
import { Effect, Option, Result } from "effect";
import { gitHubSystem } from "../src/component/github/system";
import { FakeGitHub, SOURCE_HEAD } from "./fake-github";

test("dispatches the pinned repository's caller by name or numeric ID and returns GitHub's run id", async () => {
  const github = new FakeGitHub();
  try {
    github.add({ owner: "acme", name: "site" });
    const dispatch = gitHubSystem(() => ({ api: github.address, web: github.address })).resources.repository.dispatchLockPreparation;
    const input = {
      id: "acme/site",
      branch: "main",
      expectedHead: SOURCE_HEAD,
      package: "jive-connector-task-board-jira",
      version: "0.2.1",
      token: { accessToken: "good-token", maybeRefreshToken: Option.none() },
      reach: ["acme"],
      repositoryImmutableId: "1000",
      ownerImmutableId: "84",
    };
    expect(await Effect.runPromise(dispatch({ ...input, ownerImmutableId: "85" }))).toEqual({ status: "missing" });
    expect(await Effect.runPromise(dispatch({ ...input, expectedHead: "c".repeat(40) }))).toEqual({ status: "conflict" });
    expect(github.requests("POST")).toEqual([]);
    expect(await Effect.runPromise(dispatch(input))).toEqual({ status: "dispatched", runId: "321" });
    expect(github.requests("POST")).toEqual(["/repos/acme/site/actions/workflows/pipeline.yml/dispatches"]);
    expect(github.bodies("POST")).toEqual([
      { ref: "main", return_run_details: true, inputs: { package: input.package, version: input.version, expected_head: SOURCE_HEAD } },
    ]);

    // Accepts opaque numeric repository ID and enforces reach on owner.
    github.seen = [];
    expect(await Effect.runPromise(dispatch({ ...input, id: "1000" }))).toEqual({ status: "dispatched", runId: "321" });
    expect(github.requests("GET")).toEqual(["/repositories/1000", "/repos/acme/site/git/ref/heads/main"]);
    const outOfReach = await Effect.runPromise(Effect.result(dispatch({ ...input, id: "1000", reach: ["other"] })));
    expect(Result.isFailure(outOfReach)).toBe(true);
  } finally {
    github.stop();
  }
});

test("checks actual write access on the pinned repository by name or numeric ID without writing", async () => {
  const github = new FakeGitHub();
  try {
    github.add({ owner: "acme", name: "site" });
    const probe = gitHubSystem(() => ({ api: github.address, web: github.address })).resources.repository.sourceWriteAccess;
    const input = {
      id: "acme/site",
      token: { accessToken: "good-token", maybeRefreshToken: Option.none() },
      reach: ["acme"],
      repositoryImmutableId: "1000",
      ownerImmutableId: "84",
    };
    expect(await Effect.runPromise(probe(input))).toEqual({ writable: true });
    expect(await Effect.runPromise(probe({ ...input, id: "1000" }))).toEqual({ writable: true });
    expect(await Effect.runPromise(probe({ ...input, ownerImmutableId: "85" }))).toEqual({ writable: false });
    const outOfReach = await Effect.runPromise(Effect.result(probe({ ...input, id: "1000", reach: ["other"] })));
    expect(Result.isFailure(outOfReach)).toBe(true);
    github.sourceWritable = false;
    expect(await Effect.runPromise(probe(input))).toEqual({ writable: false });
    expect(github.requests("POST")).toEqual([]);
  } finally {
    github.stop();
  }
});
