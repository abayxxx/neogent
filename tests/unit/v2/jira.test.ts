import { describe, expect, it } from "vitest";
import {
  fetchJiraTasks,
  formatTaskHierarchy,
  JiraClientError,
  normalizeRawIssue,
  parseAdfOrText,
  type V2JiraTask,
} from "../../../server/v2/jira.ts";

describe("v2 Jira Client & Hierarchy", () => {
  it("parses ADF documents into clean plain text", () => {
    const plain = parseAdfOrText("Simple plain text description");
    expect(plain).toBe("Simple plain text description");

    const adfDoc = {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "First paragraph " },
            { type: "text", text: "with more text." },
          ],
        },
        {
          type: "heading",
          attrs: { level: 2 },
          content: [{ type: "text", text: "Requirements" }],
        },
        {
          type: "listItem",
          content: [{ type: "text", text: "Acceptance Criteria 1" }],
        },
      ],
    };

    const parsed = parseAdfOrText(adfDoc);
    expect(parsed).toContain("First paragraph with more text.");
    expect(parsed).toContain("Requirements");
    expect(parsed).toContain("Acceptance Criteria 1");
  });

  it("normalizes raw Jira issue with parent, subtasks, and comments", () => {
    const raw = {
      id: "10001",
      key: "PROJ-101",
      fields: {
        summary: "Implement auth token refresh",
        description: "Must handle 401 response and refresh token.",
        issuetype: { name: "Sub-task" },
        status: { name: "In Progress" },
        project: { key: "PROJ" },
        components: [{ name: "backend" }, { name: "api" }],
        labels: ["security", "auth"],
        parent: {
          key: "PROJ-100",
          fields: {
            summary: "Parent Feature Authentication",
            issuetype: { name: "Story" },
            description: "Parent story details",
          },
        },
        subtasks: [],
        comment: {
          comments: [
            {
              id: "501",
              author: { displayName: "Alice Dev" },
              body: "Use refresh token endpoint with httpOnly cookie.",
              created: "2026-09-10T10:00:00.000Z",
            },
          ],
        },
      },
    };

    const task = normalizeRawIssue(raw);
    expect(task.key).toBe("PROJ-101");
    expect(task.projectKey).toBe("PROJ");
    expect(task.summary).toBe("Implement auth token refresh");
    expect(task.parent?.key).toBe("PROJ-100");
    expect(task.parent?.summary).toBe("Parent Feature Authentication");
    expect(task.components).toEqual(["backend", "api"]);
    expect(task.labels).toEqual(["security", "auth"]);
    expect(task.comments).toHaveLength(1);
    expect(task.comments[0].author).toBe("Alice Dev");
  });

  it("fetches and filters Jira tasks using project binding and Basic auth", async () => {
    let requestedUrl = "";
    let authHeader = "";
    let requestedMethod = "";
    let requestedBody = "";

    const mockFetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requestedUrl = input.toString();
      requestedMethod = init?.method ?? "GET";
      authHeader = (init?.headers as Record<string, string>)?.Authorization ?? "";
      requestedBody = (init?.body as string) ?? "";

      return {
        ok: true,
        status: 200,
        json: async () => ({
          issues: [
            {
              id: "1",
              key: "PROJ-100",
              fields: {
                summary: "Parent Story",
                issuetype: { name: "Story" },
                status: { name: "In Progress" },
                project: { key: "PROJ" },
                components: [{ name: "core" }],
                labels: [],
                subtasks: [{ id: "2", key: "PROJ-101", fields: { summary: "Child Task" } }],
              },
            },
            {
              id: "2",
              key: "PROJ-101",
              fields: {
                summary: "Child Task",
                issuetype: { name: "Sub-task" },
                status: { name: "Open" },
                project: { key: "PROJ" },
                components: [{ name: "core" }],
                labels: [],
                parent: { key: "PROJ-100", fields: { summary: "Parent Story" } },
                subtasks: [],
              },
            },
            {
              id: "3",
              key: "UNBOUND-1",
              fields: {
                summary: "Different Project",
                issuetype: { name: "Bug" },
                status: { name: "Open" },
                project: { key: "UNBOUND" },
                components: [],
                labels: [],
              },
            },
          ],
        }),
      } as unknown as Response;
    }) as typeof fetch;

    const binding = { projectKeys: ["PROJ"] };
    const tasks = await fetchJiraTasks({
      baseUrl: "https://example.atlassian.net",
      email: "agent@neogent.dev",
      apiToken: "secret-token",
      binding,
      fetcher: mockFetcher,
    });

    expect(requestedUrl).toContain("https://example.atlassian.net/rest/api/3/search/jql");
    expect(requestedMethod).toBe("POST");
    expect(requestedBody).toContain('"project IN (\\"PROJ\\")');
    const expectedAuth = `Basic ${Buffer.from("agent@neogent.dev:secret-token").toString("base64")}`;
    expect(authHeader).toBe(expectedAuth);

    // Only PROJ issues returned; UNBOUND-1 is filtered out by binding validation
    expect(tasks).toHaveLength(2);
    expect(tasks[0].key).toBe("PROJ-100");
    expect(tasks[1].key).toBe("PROJ-101");

    // Test fallback when /search/jql returns 404
    let fallbackHit = false;
    const fallbackFetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = input.toString();
      if (urlStr.endsWith("/search/jql")) {
        return { ok: false, status: 404, statusText: "Not Found" } as Response;
      }
      fallbackHit = true;
      return mockFetcher(input, init);
    }) as typeof fetch;

    const fallbackTasks = await fetchJiraTasks({
      baseUrl: "https://example.atlassian.net",
      email: "agent@neogent.dev",
      apiToken: "secret-token",
      binding,
      fetcher: fallbackFetcher,
    });
    expect(fallbackHit).toBe(true);
    expect(fallbackTasks).toHaveLength(2);
  });

  it("fails closed on missing credentials or API error", async () => {
    const binding = { projectKeys: ["PROJ"] };

    await expect(
      fetchJiraTasks({
        baseUrl: "https://example.atlassian.net",
        email: "",
        apiToken: "",
        binding,
      }),
    ).rejects.toThrow(JiraClientError);

    const failingFetcher = (async () => {
      return {
        ok: false,
        status: 401,
        statusText: "Unauthorized",
      } as unknown as Response;
    }) as typeof fetch;

    await expect(
      fetchJiraTasks({
        baseUrl: "https://example.atlassian.net",
        email: "user@test.com",
        apiToken: "token",
        binding,
        fetcher: failingFetcher,
      }),
    ).rejects.toThrow(/Jira API request failed with status 401/);
  });

  it("formats parent/subtask hierarchy cleanly with sequential indices", () => {
    const tasks: V2JiraTask[] = [
      {
        id: "1",
        key: "PROJ-100",
        projectKey: "PROJ",
        summary: "Parent Feature",
        description: "Parent description",
        issueType: "Story",
        status: "In Progress",
        components: [],
        labels: [],
        subtasks: [
          { id: "2", key: "PROJ-101", summary: "Subtask Alpha", status: "Open" },
          { id: "3", key: "PROJ-102", summary: "Subtask Beta", status: "Done" },
        ],
        comments: [],
      },
      {
        id: "2",
        key: "PROJ-101",
        projectKey: "PROJ",
        summary: "Subtask Alpha",
        description: "Subtask 1 description",
        issueType: "Sub-task",
        status: "Open",
        components: [],
        labels: [],
        parent: { key: "PROJ-100", summary: "Parent Feature" },
        subtasks: [],
        comments: [],
      },
      {
        id: "3",
        key: "PROJ-102",
        projectKey: "PROJ",
        summary: "Subtask Beta",
        description: "Subtask 2 description",
        issueType: "Sub-task",
        status: "Done",
        components: [],
        labels: [],
        parent: { key: "PROJ-100", summary: "Parent Feature" },
        subtasks: [],
        comments: [],
      },
      {
        id: "4",
        key: "PROJ-200",
        projectKey: "PROJ",
        summary: "Standalone Bug",
        description: "Bug description",
        issueType: "Bug",
        status: "To Do",
        components: [],
        labels: [],
        subtasks: [],
        comments: [],
      },
    ];

    const hierarchy = formatTaskHierarchy(tasks);
    expect(hierarchy).toHaveLength(4);

    expect(hierarchy[0].displayLine).toBe("[1] PROJ-100: Parent Feature (In Progress)");
    expect(hierarchy[0].isSubtask).toBe(false);

    expect(hierarchy[1].displayLine).toBe("      └─ [2] PROJ-101: Subtask Alpha (Open)");
    expect(hierarchy[1].isSubtask).toBe(true);

    expect(hierarchy[2].displayLine).toBe("      └─ [3] PROJ-102: Subtask Beta (Done)");
    expect(hierarchy[2].isSubtask).toBe(true);

    expect(hierarchy[3].displayLine).toBe("[4] PROJ-200: Standalone Bug (To Do)");
    expect(hierarchy[3].isSubtask).toBe(false);

    expect(formatTaskHierarchy([])).toEqual([]);
  });

  it("handles ADF with hard breaks and non-object nodes", () => {
    const docWithBreaks = {
      type: "doc",
      content: [
        null,
        "string-child",
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Line 1" },
            { type: "hardBreak" },
            { type: "text", text: "Line 2" },
          ],
        },
      ],
    };
    const text = parseAdfOrText(docWithBreaks);
    expect(text).toContain("Line 1\nLine 2");
    expect(parseAdfOrText(null)).toBe("");
    expect(parseAdfOrText(12345)).toBe("");
  });

  it("fails closed when binding has no project keys or payload is invalid", async () => {
    await expect(
      fetchJiraTasks({
        baseUrl: "https://jira.com",
        email: "e",
        apiToken: "t",
        binding: { projectKeys: [] },
      }),
    ).rejects.toThrow(/Repository binding has no allowed Jira project keys/);

    const invalidPayloadFetcher = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ notAnIssueList: true }),
    })) as unknown as typeof fetch;

    await expect(
      fetchJiraTasks({
        baseUrl: "https://jira.com",
        email: "e",
        apiToken: "t",
        binding: { projectKeys: ["PROJ"] },
        fetcher: invalidPayloadFetcher,
      }),
    ).rejects.toThrow(/Invalid Jira response payload/);
  });
});
