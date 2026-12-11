export interface CanonicalPullRequestRef {
  url: string;
  owner: string;
  repo: string;
  number: number;
}

const PR_PATH_PATTERN =
  /^\/(?<owner>[a-z\d_.-]+)\/(?<repo>[a-z\d_.-]+)\/pull\/(?<number>[1-9]\d*)\/?$/iu;

/** GitHub URL is the identity, not the PR number or an attachment. */
export const parseCanonicalPullRequestUrl = function parseCanonicalPullRequestUrl(
  urlValue: unknown,
): CanonicalPullRequestRef | null {
  if (typeof urlValue !== "string") {
    return null;
  }
  try {
    const url = new URL(urlValue.trim());
    const match = PR_PATH_PATTERN.exec(url.pathname);
    const [, owner, repository, rawNumber] = match ?? [];
    if (
      url.protocol !== "https:" ||
      !["github.com", "www.github.com"].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.port ||
      !match ||
      !owner ||
      !repository ||
      !rawNumber
    ) {
      return null;
    }
    const number = Number(rawNumber);
    if (!Number.isSafeInteger(number) || number < 1) {
      return null;
    }
    const normalizedOwner = owner.toLowerCase();
    const normalizedRepo = repository.toLowerCase();
    return {
      number,
      owner: normalizedOwner,
      repo: normalizedRepo,
      url: `https://github.com/${normalizedOwner}/${normalizedRepo}/pull/${number}`,
    };
  } catch {
    return null;
  }
};

/** GitHub URL is the identity, not the PR number or an attachment. */
export const canonicalPrIdentity = function canonicalPrIdentity(
  urlValue: unknown,
  number: unknown,
): string | null {
  if (!Number.isSafeInteger(number)) {
    return null;
  }
  const parsed = parseCanonicalPullRequestUrl(urlValue);
  if (!parsed || parsed.number !== number) {
    return null;
  }
  return parsed.url;
};
