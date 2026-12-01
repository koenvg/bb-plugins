import { createContext, useContext } from "react";

export interface FilesJump {
  commentIds: readonly string[];
}

export interface FilesJumpRequest extends FilesJump {
  onHandled: () => void;
}

const ShowFilesContext = createContext<(jump: FilesJump) => void>(() => undefined);

export const ShowFilesProvider = ShowFilesContext.Provider;

export const useShowFiles = function useShowFiles(): (jump: FilesJump) => void {
  return useContext(ShowFilesContext);
};
