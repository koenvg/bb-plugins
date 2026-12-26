import { BRIDGE_JSON_RPC_ERRORS } from "@get-bb/plugin-sdk-runtime/provider-bridge";

export class PiRpcTimeoutError extends Error {
  readonly code = BRIDGE_JSON_RPC_ERRORS.PROVIDER_TIMEOUT;

  constructor(message: string) {
    super(message);
    this.name = "PiRpcTimeoutError";
  }
}
