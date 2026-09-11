import { randomUUID } from "node:crypto";

export type AgentEventType =
  | "progress"
  | "question"
  | "answer"
  | "completion"
  | "failure"
  | "cancellation";

export interface AgentProgressEvent {
  readonly type: "progress";
  readonly message: string;
  readonly timestamp: string;
}

export interface AgentQuestionEvent {
  readonly type: "question";
  readonly questionId: string;
  readonly prompt: string;
  readonly options?: readonly string[];
  readonly timestamp: string;
}

export interface AgentAnswerEvent {
  readonly type: "answer";
  readonly questionId: string;
  readonly answer: string;
  readonly timestamp: string;
}

export interface AgentCompletionEvent {
  readonly type: "completion";
  readonly summary: string;
  readonly patchPreview?: string;
  readonly patchDigest?: string;
  readonly timestamp: string;
}

export interface AgentFailureEvent {
  readonly type: "failure";
  readonly error: string;
  readonly fatal: boolean;
  readonly timestamp: string;
}

export interface AgentCancellationEvent {
  readonly type: "cancellation";
  readonly reason: string;
  readonly timestamp: string;
}

export type AgentEvent =
  | AgentProgressEvent
  | AgentQuestionEvent
  | AgentAnswerEvent
  | AgentCompletionEvent
  | AgentFailureEvent
  | AgentCancellationEvent;

export class AgentCancellationError extends Error {
  constructor(message: string = "Agent execution was cancelled.") {
    super(message);
    this.name = "AgentCancellationError";
  }
}

interface PendingQuestion {
  readonly event: AgentQuestionEvent;
  readonly resolve: (answer: string) => void;
  readonly reject: (error: Error) => void;
}

export class AgentEventHub {
  readonly #listeners = new Set<(event: AgentEvent) => void>();
  #pendingQuestion: PendingQuestion | null = null;
  #isCancelled = false;

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  emit(event: AgentEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // Listener error must not break event emission
      }
    }
  }

  progress(message: string): void {
    this.emit({
      type: "progress",
      message,
      timestamp: new Date().toISOString(),
    });
  }

  complete(summary: string, patchPreview?: string, patchDigest?: string): void {
    this.emit({
      type: "completion",
      summary,
      patchPreview,
      patchDigest,
      timestamp: new Date().toISOString(),
    });
  }

  fail(error: string, fatal = true): void {
    this.emit({
      type: "failure",
      error,
      fatal,
      timestamp: new Date().toISOString(),
    });
  }

  cancel(reason = "Execution cancelled by user."): void {
    this.#isCancelled = true;
    if (this.#pendingQuestion) {
      this.#pendingQuestion.reject(new AgentCancellationError(reason));
      this.#pendingQuestion = null;
    }
    this.emit({
      type: "cancellation",
      reason,
      timestamp: new Date().toISOString(),
    });
  }

  hasPendingQuestion(): boolean {
    return this.#pendingQuestion !== null;
  }

  getPendingQuestion(): AgentQuestionEvent | undefined {
    return this.#pendingQuestion?.event;
  }

  askQuestion(prompt: string, options?: readonly string[], signal?: AbortSignal): Promise<string> {
    if (this.#isCancelled || signal?.aborted) {
      return Promise.reject(
        new AgentCancellationError("Cannot ask question on cancelled agent session."),
      );
    }
    if (this.#pendingQuestion) {
      return Promise.reject(new Error("Another question is already pending user answer."));
    }

    const questionEvent: AgentQuestionEvent = {
      type: "question",
      questionId: randomUUID(),
      prompt: prompt.trim(),
      options: options ? [...options] : undefined,
      timestamp: new Date().toISOString(),
    };

    return new Promise<string>((resolve, reject) => {
      let abortHandler: (() => void) | undefined;

      if (signal) {
        abortHandler = () => {
          if (this.#pendingQuestion?.event.questionId === questionEvent.questionId) {
            this.#pendingQuestion = null;
          }
          reject(new AgentCancellationError("Question aborted."));
        };
        signal.addEventListener("abort", abortHandler, { once: true });
      }

      this.#pendingQuestion = {
        event: questionEvent,
        resolve: (answer: string) => {
          if (abortHandler && signal) {
            signal.removeEventListener("abort", abortHandler);
          }
          resolve(answer);
        },
        reject: (err: Error) => {
          if (abortHandler && signal) {
            signal.removeEventListener("abort", abortHandler);
          }
          reject(err);
        },
      };

      this.emit(questionEvent);
    });
  }

  answerQuestion(questionId: string, answer: string): void {
    if (!this.#pendingQuestion || this.#pendingQuestion.event.questionId !== questionId) {
      throw new Error(`No pending question with id '${questionId}'.`);
    }

    const current = this.#pendingQuestion;
    this.#pendingQuestion = null;

    const trimmedAnswer = answer.trim();
    this.emit({
      type: "answer",
      questionId,
      answer: trimmedAnswer,
      timestamp: new Date().toISOString(),
    });

    current.resolve(trimmedAnswer);
  }

  answerCurrentQuestion(answer: string): boolean {
    if (!this.#pendingQuestion) return false;
    this.answerQuestion(this.#pendingQuestion.event.questionId, answer);
    return true;
  }
}
