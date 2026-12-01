type TokenCountText = Readonly<{ readable: string; exact: string }>;

const readable = new Intl.NumberFormat("en-US", {
  compactDisplay: "long",
  maximumFractionDigits: 2,
  notation: "compact",
});
const exact = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/** Display text for an already validated nonnegative safe integer token count. */
export const tokenCountText = function tokenCountText(value: number): TokenCountText {
  return { exact: exact.format(value), readable: readable.format(value) };
};
