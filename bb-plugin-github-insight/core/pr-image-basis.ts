import { z } from "zod";
import { imageShaSchema } from "./image-content";

export const imageRepoSchema = z.object({
  owner: z.string().regex(/^[a-zA-Z0-9-]+$/u),
  repo: z
    .string()
    .regex(/^[a-zA-Z0-9_.-]+$/u)
    .refine((repo) => repo !== "." && repo !== ".."),
});
export const prImageRefsSchema = z.object({
  baseRepo: imageRepoSchema,
  baseSha: imageShaSchema,
  headRepo: imageRepoSchema,
  headSha: imageShaSchema,
});
export const prImageBasisSchema = prImageRefsSchema.extend({
  hostId: z.string().min(1),
  mergeBaseSha: imageShaSchema,
});
export type PrImageRefs = z.infer<typeof prImageRefsSchema>;
export type PrImageBasis = z.infer<typeof prImageBasisSchema>;
export const imageBasisKey = function imageBasisKey(basis: PrImageBasis): string {
  return JSON.stringify([
    basis.hostId,
    basis.baseRepo.owner,
    basis.baseRepo.repo,
    basis.headRepo.owner,
    basis.headRepo.repo,
    basis.baseSha,
    basis.headSha,
    basis.mergeBaseSha,
  ]);
};
export const parseImageRefs = function parseImageRefs(value: unknown): PrImageRefs | null {
  const repo = z.object({ name: z.string(), owner: z.object({ login: z.string() }) });
  const result = z
    .object({
      data: z.object({
        repository: z.object({
          pullRequest: z.object({
            baseRefOid: imageShaSchema,
            baseRepository: repo,
            headRefOid: imageShaSchema,
            headRepository: repo,
          }),
        }),
      }),
    })
    .safeParse(value);
  if (!result.success) {
    return null;
  }
  const pr = result.data.data.repository.pullRequest;
  const refs = prImageRefsSchema.safeParse({
    baseRepo: { owner: pr.baseRepository.owner.login, repo: pr.baseRepository.name },
    baseSha: pr.baseRefOid,
    headRepo: { owner: pr.headRepository.owner.login, repo: pr.headRepository.name },
    headSha: pr.headRefOid,
  });
  return refs.success ? refs.data : null;
};
