/**
 * Mandatory review contract for read-only reviewer leaves (J-5458).
 *
 * A read-only reviewer has no shell and no write tools, so the parent stages
 * its evidence. The worker that requests the review also writes the task text
 * and the shared run contract, and a review scoped to that worker's own
 * evidence files can only check its claims about the code, never the code
 * itself (J-5456: an Opus review accepted a bare-street false positive because
 * it never saw the shipped regex).
 *
 * USAP therefore assembles this section itself for every read-only reviewer
 * leaf, whatever the requesting worker wrote: the changed-code diff at the
 * pinned commit, and adversarial probes of every new or changed validator with
 * synthetic inputs in both directions.
 *
 * It adds text only. The reviewer stays read-only: no writes, no owned paths
 * and no shell.
 */

export const REVIEW_CONTRACT_HEADING = "## Review contract (read-only, required)";

export interface ReviewContractInput {
  role?: string;
  mayEdit?: boolean;
}

/** Read-only review: role reviewer and mayEdit not explicitly true (fail closed
 * on a missing or malformed mayEdit; role matching ignores case and spacing). */
export function isReadOnlyReviewLeaf(input: ReviewContractInput): boolean {
  const role = typeof input.role === "string" ? input.role.trim().toLowerCase() : "";
  return role === "reviewer" && input.mayEdit !== true;
}

/** The assembled review contract, or [] for any leaf that is not a read-only reviewer. */
export function reviewContractLines(input: ReviewContractInput): string[] {
  if (!isReadOnlyReviewLeaf(input)) return [];
  return [
    REVIEW_CONTRACT_HEADING,
    "The parent stages your evidence; you are read-only with no shell and no write tools. Review the code, not only the evidence bundle or the requesting worker's summary.",
    "1. Changed-code diff at the pinned commit. Read the actual diff of the changed code at the revision under review (`git show <pinned>^..<pinned>` or `git diff <base>..<head>`, or the same files from a clean read-only worktree at the pinned commit) that the parent staged in this leaf or under the run cwd. Name the commit or range you reviewed in your report. If the diff is missing, do not accept the work from the evidence bundle alone: stop and report `missing changed-code diff at the pinned commit`, naming the evidence you did receive.",
    "2. Adversarial probes. For every new or changed validator, parser, regex or guard, construct synthetic inputs in BOTH directions - inputs that must be flagged and inputs that must not be - and trace each one against the shipped code in the diff (execute them only if your tools already allow it; never request a shell). Report each probe as input, expected and actual. A validator without both-direction probes is unreviewed, not approved.",
    "Read-only stays read-only: never edit, write, commit or request a shell. Report missing evidence instead of filling the gap by inference.",
  ];
}
