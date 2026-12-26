import { afterEach, describe, expect, it, vi } from "vitest";
import { allowAdmission } from "./rate-limiter";

afterEach(() => vi.useRealTimers());

describe.each(["join", "ws"] as const)("shared address %s", route => {
  const limit = route === "join" ? 20 : 10;
  const budget = route === "join" ? 240 : 180;
  const attempt = (ip: string, session?: string, code = "ROOM1234") =>
    allowAdmission(route, ip, code, session, 60);

  it("admits all 60 seats and a whole-class reconnect", () => {
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 60; i++) expect(attempt("school", "seat-" + i)).toBe(true);
    }
  });

  it("keeps a session's retry budget separate from classmates and other networks", () => {
    for (let i = 0; i < limit; i++) expect(attempt("retry", "a")).toBe(true);
    for (let i = 0; i < budget; i++) expect(attempt("retry", "a", "room"+i)).toBe(false);
    expect(attempt("retry", "b")).toBe(true);
    expect(attempt("retry", "c", "OTHER")).toBe(true);
    expect(attempt("other", "a")).toBe(true);
  });

  it("limits distinct room codes even when session IDs change", () => {
    for (let i = 0; i < limit; i++) expect(attempt("codes", "s"+i, "code"+i)).toBe(true);
    expect(attempt("codes", "another", "new")).toBe(false);
    expect(attempt("codes", "classmate", "code0")).toBe(true);
  });

  it("bounds aggregate traffic and resets all counters at the minute boundary", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    for (let i = 0; i < budget; i++) expect(attempt("budget", "client"+i)).toBe(true);
    vi.setSystemTime(60999);
    expect(attempt("budget", "fresh")).toBe(false);
    vi.setSystemTime(61000);
    expect(attempt("budget", "fresh")).toBe(true);
  });
});

it("keeps legacy sessionless checks bounded without grouping them as one student", () => {
  for (let i = 0; i < 240; i++) expect(allowAdmission("join","legacy","123456",undefined,60)).toBe(true);
  expect(allowAdmission("join","legacy","123456",undefined,60)).toBe(false);
});
