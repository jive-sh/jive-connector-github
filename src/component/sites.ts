import { connector } from "./connector";
export const { create, get, list, update, remove, provision, publish, publication } = connector.resourceType("site");
