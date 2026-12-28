import { defineSchema } from "convex/server";
import { connectionTables, deviceSignInTable } from "jive-abstract-connector";

// The component's own tables; an installing app cannot read them except through the component's functions.
export default defineSchema({
  ...connectionTables,
  deviceSignIns: deviceSignInTable,
});
