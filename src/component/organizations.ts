import { connector } from "./connector";

export const { create, get, list, update, remove, resolve, sourceToken, revokeToken } = connector.resourceType("organization");
