import { connector } from "./connector";

export const { create, get, list, update, remove, resolve, files, comment, merge } = connector.resourceType("pullRequest");
