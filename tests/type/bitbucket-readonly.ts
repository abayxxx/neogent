import type { CreatePullRequestInput } from "../../server/integrations/bitbucket-actions.ts";
import type { BitbucketReadonlyClient } from "../../server/integrations/bitbucket-readonly.ts";

type Assert<T extends true> = T;
type Equal<Left, Right> =
  (<T>() => T extends Left ? 1 : 2) extends <T>() => T extends Right ? 1 : 2 ? true : false;

type ForbiddenReadonlyMethods = Extract<
  keyof BitbucketReadonlyClient,
  "approve" | "comment" | "decline" | "merge" | "update" | "delete"
>;

export type NoExistingPrMutationMethods = Assert<Equal<ForbiddenReadonlyMethods, never>>;
export type NoExistingPrIdentifierInCreate = Assert<
  Equal<Extract<keyof CreatePullRequestInput, "id" | "pullRequestId">, never>
>;
