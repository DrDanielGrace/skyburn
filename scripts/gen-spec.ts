import { writeFileSync } from "node:fs";
import { skyLibrary } from "../src/lib/openui.js";

const spec = {
  ...skyLibrary.toSpec(),
  schema: skyLibrary.toJSONSchema(),
};
writeFileSync("src/lib/openui.spec.json", JSON.stringify(spec, null, 2));
console.log("wrote src/lib/openui.spec.json");
console.log(JSON.stringify(skyLibrary.toSpec().components, null, 2).slice(0, 4000));
