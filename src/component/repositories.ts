import { connector } from "./connector";

export const {
  create,
  get,
  list,
  update,
  remove,
  resolve,
  archiveLink,
  checkRuns,
  defaultBranchHead,
  sourceWriteAccess,
  dispatchLockPreparation,
  commitSource,
  pullRequestConversation,
  replyToPullRequest,
  editPullRequestComment,
  reactToPullRequestComment,
  accountPermission,
} = connector.resourceType("repository");
