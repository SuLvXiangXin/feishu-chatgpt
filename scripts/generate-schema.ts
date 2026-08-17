import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { format } from "prettier";
import { z } from "zod";

import { bridgeConfigSchema } from "../src/config/schema.js";

const schema = z.toJSONSchema(bridgeConfigSchema, {
  target: "draft-2020-12",
  unrepresentable: "any",
});
await writeFile(
  resolve("config/schema.json"),
  await format(JSON.stringify(schema), { parser: "json" }),
  "utf8",
);
