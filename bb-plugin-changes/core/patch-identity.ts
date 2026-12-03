export const patchIdentity = function patchIdentity(patch: string): string {
  let hash = 2_166_136_261;
  for (let index = 0; index < patch.length; index += 1) {
    // oxlint-disable-next-line no-bitwise -- FNV-1a requires XOR to preserve existing patch identities.
    hash ^= patch.at(index)?.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16_777_619);
  }
  const unsignedHash = hash < 0 ? hash + 2 ** 32 : hash;
  return `${patch.length}:${unsignedHash.toString(16).padStart(8, "0")}`;
};
