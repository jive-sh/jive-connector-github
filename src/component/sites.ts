import { connector } from "./connector";
export const { create, get, list, update, remove, setup, publishedFiles, stageFiles, publish, publication } = connector.resourceType("site");
