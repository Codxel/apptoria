import { z } from "zod";

/**
 * The neutral commit author of a product (milestone 8 item 25). The factory passes it as
 * `GIT_AUTHOR_*` and `GIT_COMMITTER_*` to every git process that commits in a product worktree;
 * it never writes git config in the product repo for it.
 */
export const CommitAuthorSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^<>\n\r]+$/, "a name without <, >, or line breaks"),
  email: z
    .string()
    .trim()
    .min(3)
    .max(200)
    .regex(/^[^\s<>@]+@[^\s<>@]+$/, "an email such as dev@example.com"),
});
export type CommitAuthor = z.infer<typeof CommitAuthorSchema>;

/** The author when nothing is configured and the product repo has no git identity. */
export const DEFAULT_COMMIT_AUTHOR: Readonly<CommitAuthor> = Object.freeze({
  name: "Developer",
  email: "dev@localhost",
});

/** Where the author in use comes from, for `apptoria doctor` and the docs. */
export type CommitAuthorSource = "product" | "config" | "repo" | "default";

/** An identity that names the factory, which never signs a product commit. */
export function isFactoryNamedIdentity(identity: CommitAuthor): boolean {
  return /@apptoria\.(local|invalid)$/i.test(identity.email) || /apptoria/i.test(identity.name);
}

/**
 * The author in use (milestone 8 item 25), first match wins: the product's `brain/factory.json`
 * `commitAuthor`, the factory config's `product.commitAuthor`, the product repo's own git
 * identity (when it does not name the factory), then `DEFAULT_COMMIT_AUTHOR`. Pure.
 */
export function resolveCommitAuthor(input: {
  product?: CommitAuthor | undefined;
  config?: CommitAuthor | undefined;
  repo?: CommitAuthor | undefined;
}): { author: CommitAuthor; source: CommitAuthorSource } {
  if (input.product) return { author: input.product, source: "product" };
  if (input.config) return { author: input.config, source: "config" };
  if (input.repo && !isFactoryNamedIdentity(input.repo)) {
    return { author: input.repo, source: "repo" };
  }
  return { author: { ...DEFAULT_COMMIT_AUTHOR }, source: "default" };
}

/** The four git environment variables that set an author and a committer. */
export function commitAuthorEnv(author: CommitAuthor): Record<string, string> {
  return {
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_NAME: author.name,
    GIT_COMMITTER_EMAIL: author.email,
  };
}
