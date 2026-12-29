import { connector } from "./connector";

export const { create, get, list, update, remove, files, comment, merge } = connector.resourceType("pullRequest");
