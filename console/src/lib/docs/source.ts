import { docs } from "../../../.source/server";
import { loader } from "fumadocs-core/source";
import { DOCS_GROUPS, type DocsLink, type DocsSearchEntry } from "./navigation";

const source = loader({ baseUrl: "/docs", source: docs.toFumadocsSource() });
export const publicDocs = () =>
  source
    .getPages()
    .filter((page) => !page.data.draft)
    .sort(
      (a, b) =>
        DOCS_GROUPS.indexOf(a.data.group) - DOCS_GROUPS.indexOf(b.data.group) ||
        a.data.order - b.data.order,
    );
export function getDoc(slugs: string[] = []) {
  return publicDocs().find((page) => page.slugs.join("/") === slugs.join("/"));
}
export function docsNavigation(): DocsLink[] {
  return publicDocs().map(({ url, data }) => ({
    url,
    title: data.title,
    description: data.description,
    group: data.group,
    order: data.order,
  }));
}
export function docsSearchIndex(): DocsSearchEntry[] {
  return publicDocs().flatMap(({ url, data }) => {
    const { headings, contents } = data.structuredData;
    return [
      {
        title: data.title,
        url,
        content: data.description,
        aliases: data.aliases,
      },
      ...headings.map((heading) => ({
        title: data.title,
        url: `${url}#${heading.id}`,
        section: heading.content,
        aliases: data.aliases,
        content: contents
          .filter((content) => content.heading === heading.id)
          .map((content) => content.content)
          .join(" "),
      })),
    ];
  });
}
