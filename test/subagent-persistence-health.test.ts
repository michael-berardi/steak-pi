import { describe, expect, it } from "vitest";
import { checkpointFailureCause, PersistenceHealth } from "../src/subagents/persistence-health.ts";

describe("bounded nonsecret checkpoint causes", () => {
  it.each(["ENOSPC", "EACCES", "EPERM", "UNKNOWN"])("retains %s without echoing error payloads", (code) => {
    const cause = checkpointFailureCause(Object.assign(new Error("secret=/private/transcript token=abc"), { code, syscall: "write" }), "lifecycle");
    expect(cause).toMatchObject({ code, syscall: "write", stage: "lifecycle", name: "Error" });
    expect(JSON.stringify(cause)).not.toMatch(/secret|private\/transcript|abc/);
  });
  it("never infers ENOSPC from a generic historical warning or untrusted fields", () => {
    expect(checkpointFailureCause(new Error("Checkpoint write failed; inspect disk space"), "initial").code).toBe("UNKNOWN");
    const cause = checkpointFailureCause({ code: "ENOSPC token=abc", syscall: "/secret", name: "payload", message: "ENOSPC" }, "retry");
    expect(cause).toMatchObject({ code: "UNKNOWN", syscall: null, name: "Error" });
  });
  it("validates each failed run independently and retains first and latest failure evidence", () => {
    const health = new PersistenceHealth();
    health.failed("a", { code: "ENOSPC" }, "lifecycle");
    health.failed("b", { code: "EPERM" }, "receipt");
    health.saved("a");
    expect(health.blocked).toBe(true);
    health.saved("other");
    expect(health.blocked).toBe(true);
    health.saved("b");
    expect(health.diagnose()).toMatchObject({ state: "validated-save", pendingRuns: 0,
      retainedFailure: { first: { code: "ENOSPC" }, latest: { code: "EPERM" }, count: 2 } });
  });

  it("classifies ELOOP/EISDIR/ENOTDIR and USAP_CHECKPOINT_OWNERSHIP cleanly without leaking payloads", () => {
    for (const code of ["ELOOP", "EISDIR", "ENOTDIR"]) {
      const cause = checkpointFailureCause(Object.assign(new Error(`/secret/${code}`), { code, syscall: "open" }), "open");
      expect(cause.code).toBe(code);
      expect(JSON.stringify(cause)).not.toContain("/secret");
    }
    const owned = checkpointFailureCause(
      Object.assign(new Error("USAP checkpoints already owned by /secret"), { code: "USAP_CHECKPOINT_OWNERSHIP", name: "CheckpointOwnershipError" }),
      "startup",
    );
    expect(owned).toMatchObject({
      code: "USAP_CHECKPOINT_OWNERSHIP",
      name: "CheckpointOwnershipError",
      message: "Checkpoint store is owned by another live host",
    });
    expect(JSON.stringify(owned)).not.toContain("/secret");
  });
});
