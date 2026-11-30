import { expect, test } from "bun:test";
import { checkLogSource, logSourceOf } from "../server/log-source";

test("log sources are named paths per kind, read leniently and written strictly", () => {
  expect(logSourceOf({ kind: "example", paths: { notes: "/n", judge: "/j", bogus: "/b" } })).toEqual({ kind: "example", paths: { notes: "/n", judge: "/j" } });
  expect(logSourceOf({ kind: "omp", paths: { log: "/a.log" } })).toEqual({ kind: "omp", paths: { log: "/a.log" } });
  for (const bad of [null, {}, { kind: "none", paths: {} }, { kind: "omp", paths: ["/a.log"] }, { kind: "omp", paths: { usage: "/u" } }, { kind: "example", paths: { state: "/s" } }]) {
    expect(logSourceOf(bad)).toBeNull();
  }
  expect(checkLogSource({ kind: "omp", paths: { state: " /s ", usage: "", judge: null } })).toEqual({ ok: true, source: { kind: "omp", paths: { state: "/s" } } });
  expect(checkLogSource({ kind: "example", paths: { notes: "/n", log: "/l" } })).toMatchObject({ ok: false, error: expect.stringContaining("no log path") });
  expect(checkLogSource({ kind: "example", paths: { notes: "notes" } })).toMatchObject({ ok: false, error: expect.stringContaining("full path") });
  expect(checkLogSource({ kind: "omp", paths: { usage: "/u" } })).toMatchObject({ ok: false, error: expect.stringContaining("state folder or the agent log") });
  expect(checkLogSource({ kind: "example", paths: { notes: "C:\\\\agents\\\\notes" } }).ok).toBe(true);
});
