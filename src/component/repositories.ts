import { connector } from "./connector";

export const { create, get, list, update, remove, archiveLink, checkRuns, defaultBranchHead, sourceWriteAccess, dispatchLockPreparation, commitSource } =
  connector.resourceType("repository");
