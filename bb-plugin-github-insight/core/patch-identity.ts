export const patchIdentity = function patchIdentity(patch: string): string {
  let hash = 0x81_1c_9d_c5;
  for (let index = 0; index < patch.length; index += 1) {
    hash ^= patch.charCodeAt(index);
    hash = Math.imul(hash, 0x01_00_01_93);
  }
  return `${patch.length}:${(hash >>> 0).toString(16).padStart(8, "0")}`;
};
