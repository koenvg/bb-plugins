const personalProjectId = "proj_personal";

export const isRemoteProject = function isRemoteProject(
  projectId: string | null | undefined,
): projectId is string {
  return !!projectId && projectId !== personalProjectId;
};
