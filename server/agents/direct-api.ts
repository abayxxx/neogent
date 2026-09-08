import { z } from "zod";
import { capUtf8Output } from "../jobs/redaction.ts";
import { applyDirectApiPatch, type DirectApiFileOperation } from "./direct-api-patch.ts";
import { serializeCodingIssueManifest } from "./manifest.ts";
import { resolveExactWorktree } from "./process.ts";
import type {
  AgentProcessResult,
  AgentProgressEvent,
  CodingRunner,
  CodingRunRequest,
  DirectApiTransport,
} from "./types.ts";

const fileOperationSchema = z.discriminatedUnion("operation", [
  z
    .object({ operation: z.literal("write"), path: z.string().max(1_024), content: z.string() })
    .strict(),
  z.object({ operation: z.literal("delete"), path: z.string().max(1_024) }).strict(),
]);
const directEventSchema = z.discriminatedUnion("type", [
  z
    .object({ type: z.enum(["progress", "message", "error"]), message: z.string().max(4_096) })
    .strict(),
  z
    .object({
      type: z.literal("result"),
      message: z.string().max(4_096),
      operations: z.array(fileOperationSchema).max(64).default([]),
    })
    .strict(),
]);

function nextWithAbort(
  iterator: AsyncIterator<unknown>,
  signal: AbortSignal,
): Promise<IteratorResult<unknown>> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(signal.reason);
    };
    const cleanup = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    iterator.next().then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

export class DirectApiRunner implements CodingRunner {
  readonly #transport: DirectApiTransport;
  readonly #maximumOutputBytes: number;
  readonly #timeoutMs: number;

  constructor(
    transport: DirectApiTransport,
    maximumOutputBytes = 1024 * 1024,
    timeoutMs = 30 * 60_000,
  ) {
    if (!Number.isSafeInteger(maximumOutputBytes) || maximumOutputBytes < 1)
      throw new RangeError("Agent output cap must be positive.");
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
      throw new RangeError("Agent timeout must be positive.");
    this.#transport = transport;
    this.#maximumOutputBytes = maximumOutputBytes;
    this.#timeoutMs = timeoutMs;
  }

  async run(request: CodingRunRequest): Promise<AgentProcessResult> {
    await resolveExactWorktree(request.worktree);
    const events: AgentProgressEvent[] = [];
    const operations: DirectApiFileOperation[] = [];
    let output = "";
    let bytes = 0;
    const timeoutSignal = AbortSignal.timeout(this.#timeoutMs);
    const combinedSignal = request.signal
      ? AbortSignal.any([request.signal, timeoutSignal])
      : timeoutSignal;
    try {
      const iterator = this.#transport
        .run(serializeCodingIssueManifest(request.manifest), combinedSignal)
        [Symbol.asyncIterator]();
      while (true) {
        const next = await nextWithAbort(iterator, combinedSignal);
        if (next.done) break;
        const raw = next.value;
        const parsed = directEventSchema.safeParse(raw);
        if (!parsed.success)
          return this.#result(
            "failed",
            events,
            output,
            bytes,
            false,
            "Invalid structured API event.",
          );
        const line = `${JSON.stringify(parsed.data)}\n`;
        bytes += Buffer.byteLength(line, "utf8");
        if (bytes > this.#maximumOutputBytes)
          return this.#result("failed", events, output, bytes, true, "API output limit exceeded.");
        output += line;
        events.push(Object.freeze({ type: parsed.data.type, message: parsed.data.message }));
        if (parsed.data.type === "result") operations.push(...parsed.data.operations);
      }
      if (events.filter((event) => event.type === "result").length !== 1) {
        return this.#result(
          "failed",
          events,
          output,
          bytes,
          false,
          "The API returned an invalid result count.",
        );
      }
      if (events.some((event) => event.type === "error")) {
        return this.#result(
          "failed",
          events,
          output,
          bytes,
          false,
          "The API rejected the coding request.",
        );
      }
      await applyDirectApiPatch(request.worktree, operations);
      return this.#result(
        "succeeded",
        events,
        output,
        bytes,
        bytes > this.#maximumOutputBytes,
        events.length > 0 ? "" : "The API returned no structured events.",
      );
    } catch {
      if (request.signal?.aborted)
        return this.#result("cancelled", events, output, bytes, false, "");
      if (timeoutSignal.aborted) return this.#result("timed_out", events, output, bytes, false, "");
      return this.#result("failed", events, output, bytes, false, "Direct API execution failed.");
    }
  }

  #result(
    status: AgentProcessResult["status"],
    events: readonly AgentProgressEvent[],
    output: string,
    bytes: number,
    truncated: boolean,
    stderr: string,
  ): AgentProcessResult {
    const capped = capUtf8Output(output, this.#maximumOutputBytes);
    return {
      status,
      exitCode: status === "succeeded" ? 0 : null,
      signal: null,
      events: Object.freeze([...events]),
      stdout: capped.text,
      stderr,
      stdoutBytes: bytes,
      stderrBytes: Buffer.byteLength(stderr, "utf8"),
      outputTruncated: truncated || capped.truncated,
    };
  }
}
