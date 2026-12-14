import { defineConfig, defineDocs } from "fumadocs-mdx/config";
import { pageSchema } from "fumadocs-core/source/schema";
import { z } from "zod";

export const docs = defineDocs({
  dir: "content/docs",
  docs: {
    schema: pageSchema.extend({
      description: z.string(),
      group: z.enum([
        "Start here",
        "Work with Puffle",
        "Plugins and channels",
        "Agents",
        "Workspace and account",
        "Help",
      ]),
      order: z.number(),
      aliases: z.array(z.string()).default([]),
      draft: z.boolean().default(false),
    }),
  },
});

export default defineConfig();
