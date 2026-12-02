export const patchIdentity = function patchIdentity(patch: string): string {
  let hash = 0x81_1c_9d_c5;
  for (let index = 0; index < patch.length; index += 1) {
    // A patch identity hashes UTF-16 code units, including each half of a surrogate pair.
    // oxlint-disable-next-line no-bitwise -- FNV-1a requires XOR to preserve existing patch identities.
    hash ^= patch.slice(index, index + 1).codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01_00_01_93);
  }
  const unsigned = hash < 0 ? hash + 2 ** 32 : hash;
  return `${patch.length}:${unsigned.toString(16).padStart(8, "0")}`;
};
