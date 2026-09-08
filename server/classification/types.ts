import type { IssueClassification, NormalizedJiraIssue } from "../../shared/contracts.ts";

export interface ClassificationFallback {
  classify(input: string, signal?: AbortSignal): Promise<string>;
}

export interface ClassificationOptions {
  readonly fallback?: ClassificationFallback;
  readonly minimumConfidence?: number;
  readonly maximumInputBytes?: number;
  readonly maximumOutputBytes?: number;
  readonly signal?: AbortSignal;
}

export interface IssueClassifier {
  classify(
    issue: NormalizedJiraIssue,
    options?: ClassificationOptions,
  ): Promise<IssueClassification>;
}
