import { experimental_useRpcQuery } from "@get-bb/plugin-sdk/app";
import { rpcContract } from "./contract";
import type { ParentHiddenRollup } from "./contract";

const EMPTY_BY_PARENT: Readonly<Record<string, ParentHiddenRollup>> = {};
const EMPTY_INPUT = {};

export const useHiddenSubthreadsByParent = (): Readonly<Record<string, ParentHiddenRollup>> => {
  const { data } = experimental_useRpcQuery({
    contract: rpcContract,
    input: EMPTY_INPUT,
    method: "listHiddenSubthreads",
  });
  return data?.byParent ?? EMPTY_BY_PARENT;
};
