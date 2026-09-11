import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildContextSnapshot,
  ContextIntakeError,
  checkContextSufficiency,
  readLocalContextFile,
} from "../../../server/v2/context.ts";
import type { V2JiraTask } from "../../../server/v2/jira.ts";

describe("v2 Context Intake & Pre-run Checks", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "neogent-context-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("reads valid local markdown/text file within repo root", async () => {
    const docPath = path.join(tempDir, "docs");
    await mkdir(docPath, { recursive: true });
    await writeFile(path.join(docPath, "spec.md"), "# Feature Specification\nDetails here.");

    const result = await readLocalContextFile(tempDir, "docs/spec.md");
    expect(result.path).toBe("docs/spec.md");
    expect(result.content).toBe("# Feature Specification\nDetails here.");
  });

  it("fails closed when path escapes repository root", async () => {
    await expect(readLocalContextFile(tempDir, "../secret.txt")).rejects.toThrow(
      ContextIntakeError,
    );
  });

  it("fails closed on symlink", async () => {
    const realFile = path.join(tempDir, "target.txt");
    const linkFile = path.join(tempDir, "link.txt");
    await writeFile(realFile, "real content");
    await symlink(realFile, linkFile);

    await expect(readLocalContextFile(tempDir, "link.txt")).rejects.toThrow(
      /Symlinks are not allowed/,
    );
  });

  it("fails closed on binary content", async () => {
    const binFile = path.join(tempDir, "binary.dat");
    const buffer = Buffer.from([0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x00, 0x77, 0x6f, 0x72, 0x6c, 0x64]);
    await writeFile(binFile, buffer);

    await expect(readLocalContextFile(tempDir, "binary.dat")).rejects.toThrow(
      /Binary content is not supported/,
    );
  });

  it("fails closed on non-existent file or oversized file", async () => {
    await expect(readLocalContextFile(tempDir, "nonexistent.md")).rejects.toThrow(
      ContextIntakeError,
    );

    const largeFile = path.join(tempDir, "large.txt");
    await writeFile(largeFile, "A".repeat(70_000));
    await expect(readLocalContextFile(tempDir, "large.txt")).rejects.toThrow(/exceeds size limit/);
  });

  it("builds bounded context snapshot from Jira task, user notes, and attached files", () => {
    const task: V2JiraTask = {
      id: "100",
      key: "PROJ-10",
      projectKey: "PROJ",
      summary: "Add OAuth2 PKCE Support",
      description: "Must implement RFC 7636 PKCE flow with code challenge and verifier.",
      issueType: "Feature",
      status: "In Progress",
      components: ["auth"],
      labels: ["security"],
      parent: {
        key: "PROJ-1",
        summary: "Authentication Epic",
        description: "Parent epic details.",
      },
      subtasks: [],
      comments: [
        {
          id: "1",
          author: "Security Architect",
          body: "Ensure S256 is required; reject plain method.",
          createdAt: "2026-09-10T12:00:00.000Z",
        },
      ],
    };

    const userNotes = ["User confirmed we use SHA-256 exclusively."];
    const attachedFiles = [{ path: "docs/oauth.md", content: "# OAuth Config\ns256 only" }];

    const snapshot = buildContextSnapshot(task, userNotes, attachedFiles);

    expect(snapshot.issueKey).toBe("PROJ-10");
    expect(snapshot.title).toBe("Add OAuth2 PKCE Support");
    expect(snapshot.description).toContain("RFC 7636");
    expect(snapshot.parentContext).toContain("Authentication Epic");
    expect(snapshot.comments).toHaveLength(1);
    expect(snapshot.comments[0]).toContain("Security Architect");
    expect(snapshot.userNotes).toEqual(userNotes);
    expect(snapshot.attachedFiles).toEqual(attachedFiles);
    expect(snapshot.snapshotAt).toBeDefined();
  });

  it("evaluates pre-run context sufficiency", () => {
    // 1. Missing / minimal description and no user notes -> requires clarification
    const incompleteTask: V2JiraTask = {
      id: "1",
      key: "PROJ-1",
      projectKey: "PROJ",
      summary: "Fix bug",
      description: "Bug in app",
      issueType: "Bug",
      status: "Open",
      components: [],
      labels: [],
      subtasks: [],
      comments: [],
    };
    const incompleteSnapshot = buildContextSnapshot(incompleteTask, [], []);
    const check1 = checkContextSufficiency(incompleteSnapshot);
    expect(check1.sufficient).toBe(false);
    expect(check1.prompt).toContain("acceptance criteria");

    // 2. Task with explicit Acceptance Criteria -> sufficient
    const detailedTask: V2JiraTask = {
      id: "2",
      key: "PROJ-2",
      projectKey: "PROJ",
      summary: "Add rate limiting middleware",
      description:
        "Requirements:\n1. Rate limit requests to 100/min per IP.\n2. Return 429 Too Many Requests.\nAcceptance Criteria: unit tests cover limit breach.",
      issueType: "Feature",
      status: "Open",
      components: [],
      labels: [],
      subtasks: [],
      comments: [],
    };
    const detailedSnapshot = buildContextSnapshot(detailedTask, [], []);
    const check2 = checkContextSufficiency(detailedSnapshot);
    expect(check2.sufficient).toBe(true);

    // 3. Incomplete task clarified with user notes -> sufficient
    const clarifiedSnapshot = buildContextSnapshot(
      incompleteTask,
      ["Acceptance criteria: Login modal closes on ESC key."],
      [],
    );
    const check3 = checkContextSufficiency(clarifiedSnapshot);
    expect(check3.sufficient).toBe(true);

    // 4. Very short title
    const shortTitleTask: V2JiraTask = {
      ...incompleteTask,
      summary: "Fix",
    };
    const checkShort = checkContextSufficiency(buildContextSnapshot(shortTitleTask, [], []));
    expect(checkShort.sufficient).toBe(false);
    expect(checkShort.missingCriteria).toContain("Objective title is too short");
  });

  it("bounds total comment bytes when comments exceed maximum", () => {
    const taskWithLotsOfComments: V2JiraTask = {
      id: "99",
      key: "PROJ-99",
      projectKey: "PROJ",
      summary: "A task with many large comments",
      description: "Description",
      issueType: "Task",
      status: "Open",
      components: [],
      labels: [],
      subtasks: [],
      comments: Array.from({ length: 15 }, (_, i) => ({
        id: String(i),
        author: "Dev",
        body: "A".repeat(4_000),
        createdAt: "2026-09-10T12:00:00Z",
      })),
    };

    const snapshot = buildContextSnapshot(taskWithLotsOfComments, [], []);
    expect(snapshot.comments.length).toBeLessThan(15);
  });
});
